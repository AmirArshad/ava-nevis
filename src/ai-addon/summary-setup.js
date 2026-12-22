'use strict';

const fs = require('fs');
const path = require('path');
const { getSummaryModelFit } = require('./summary-device-fit');
const {
  AI_MODEL_CATALOG,
  getCompatibleLegacySummaryRuntimes,
  getKnownSummaryModelById,
  getSummaryArtifactForPlatform,
  getSummaryRuntimeArtifactForPlatform,
  resolveModelId,
} = require('../ai-addon-state');

const {
  emitSafeProgress,
  throwIfAiAddonCanceled,
  isAiAddonCancelError,
} = require('./progress-events');

const {
  downloadFile,
  downloadHuggingFaceSummaryArtifact,
} = require('./download-helpers');

const {
  checkAiAddonSetupStatus,
  checkSummaryRuntimeCache,
  getSummaryModelCacheDir,
  getSharedSummaryRuntimeDir,
  hasOtherActiveSummaryRuntimeReference,
  updateManifestFeature,
  loadManifest,
  saveAiAddonManifest,
  getSummaryRuntimeRequiredFiles,
  createValidation,
  buildFeatureUpdates,
} = require('./manifest-store');

const { extractRuntimeArchive } = require('./archive-install');

const { isStoreSummaryDistribution, installSummaryRuntime } = require('./summary-runtime-install');
const {
  describeLegacySummaryRuntimeRepair,
  cleanupAdoptedLegacySummaryRuntimes,
  getSummaryStatusTargetModelId,
} = require('./summary-setup/setup-helpers');
const { validateSummaryModel } = require('./summary-setup/validate-model');
const {
  resolveSummarySetupTarget,
  refuseUnpinnedSummarySetup,
} = require('./summary-setup/resolve-target');
const { inspectInstalledSummary, describeSetupStart } = require('./summary-setup/installed-state');
const { createSummarySetupCleanup } = require('./summary-setup/cleanup');
const { installPinnedRuntime } = require('./summary-setup/runtime-step');
const { downloadModelFiles } = require('./summary-setup/model-download');

async function setupSummaryModel({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  modelId,
  profile,
  safeStorage,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  now = () => new Date().toISOString(),
  emitProgress,
  downloader = downloadFile,
  huggingFaceDownloader = downloadHuggingFaceSummaryArtifact,
  extractor = extractRuntimeArchive,
  runtimeValidator,
  pythonExe,
  backendPath,
  cancelSignal,
  cudaStatus,
  summaryCudaStatus,
  deviceMemory,
  getDeviceMemory = null,
  runExclusiveMutation = async (operation) => operation(),
  validationPercent = 95,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
  runtimeOnlyRepair = false,
} = {}) {
  const {
    isStore, setupManifest, retiredModel, selectedModelId, runtimeArtifact, artifact, availability, artifactError, model,
  } = resolveSummarySetupTarget({
    userDataDir, platform, arch, modelId, fsModule, catalog, cancelSignal, cudaStatus, summaryCudaStatus,
    distributionMode, runtimeOnlyRepair,
  });
  const initialDeviceMemory = deviceMemory !== undefined
    ? deviceMemory
    : (typeof getDeviceMemory === 'function' ? await getDeviceMemory() : undefined);
  const readLatestDeviceMemory = async () => (
    typeof getDeviceMemory === 'function' ? await getDeviceMemory() : initialDeviceMemory
  );
  // What every step below gets; none of it changes during a setup.
  const request = {
    userDataDir, platform, arch, selectedModelId, artifact, runtimeArtifact, profile, safeStorage, fsModule,
    catalog, now, emitProgress, downloader, huggingFaceDownloader, extractor, runtimeValidator, pythonExe,
    backendPath, cancelSignal, cudaStatus, summaryCudaStatus, initialDeviceMemory, getDeviceMemory,
    readLatestDeviceMemory, runExclusiveMutation, distributionMode, resourcesPath, isStore,
  };
  const fit = getSummaryModelFit({ model, artifact, availability, runtimeArtifact, deviceMemory: initialDeviceMemory, platform });
  if (fit.blocked) throw new Error(fit.reason || 'This device cannot safely run the selected summary model.');

  emitSafeProgress(emitProgress, {
    feature: 'summary',
    phase: 'downloading',
    message: 'Checking Summaries & Chat files…',
    modelId: selectedModelId,
    percent: 0,
  });

  if (artifactError) {
    return refuseUnpinnedSummarySetup({ request, availability, artifactError });
  }

  // Adopt a private runtime from a legacy installation without fetching it again,
  // only when every extracted file matches the current runtime's pins.
  const sharedRuntimeDir = isStore ? null : getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
  if (!isStore && sharedRuntimeDir && !fsModule.existsSync(sharedRuntimeDir) && typeof fsModule.renameSync === 'function'
    && getSummaryRuntimeRequiredFiles(runtimeArtifact).length > 0) {
    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    for (const installedModelId of Object.keys(manifest.summaryLibrary.models)) {
      const candidate = await checkSummaryRuntimeCache({ userDataDir, platform, arch, modelId: installedModelId, fsModule, catalog, verifyChecksum: true });
      if (candidate.valid && candidate.runtimeArtifact?.id === runtimeArtifact?.id && candidate.runtimeDir !== sharedRuntimeDir) {
        try {
          await runExclusiveMutation(async () => {
            throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
            if (!fsModule.existsSync(sharedRuntimeDir)) {
              fsModule.mkdirSync(path.dirname(sharedRuntimeDir), { recursive: true });
              fsModule.renameSync(candidate.runtimeDir, sharedRuntimeDir);
            }
          });
        } catch (error) {
          if (error.code !== 'EXDEV') throw error;
          // A private runtime on a separate volume stays available to its owner.
        }
        break;
      }
    }
  }
  if (!isStore && sharedRuntimeDir && fsModule.existsSync(sharedRuntimeDir)) {
    const sharedCheck = await checkSummaryRuntimeCache({
      userDataDir,
      platform,
      arch,
      modelId: selectedModelId,
      fsModule,
      catalog,
      verifyChecksum: true,
      runtimeDirOverride: sharedRuntimeDir,
    });
    if (sharedCheck.valid) {
      await cleanupAdoptedLegacySummaryRuntimes({
        userDataDir,
        artifact,
        runtimeArtifact,
        sharedRuntimeDir,
        platform,
        arch,
        fsModule,
        catalog,
        runExclusiveMutation,
      });
    }
  }
  const { cache, installedRuntimeCache, repairingLegacyRuntime, runtimeCache } = await inspectInstalledSummary({
    request, retiredModel, runtimeOnlyRepair,
  });
  const {
    statusBeforeSetup, hadValidModelBeforeSetup, hadValidRuntimeBeforeSetup, hadRuntimeFilesBeforeSetup,
    canceledValidModelStatus, canceledValidModelError,
  } = describeSetupStart({
    request, retiredModel, setupManifest, cache, runtimeCache,
  });
  const summarySetupState = { promotedRuntimeState: null, completedModelBytes: 0 };
  // Shards that were on disk before this run and matched their full pinned
  // SHA-256 again in it. A cancel removes only what this run downloaded.
  const keptShardPathsOnCancel = new Set();
  const { clearCanceledNewModelEntry, commitPromotedRuntime, cleanupDownloadedSummaryArtifacts } = createSummarySetupCleanup({
    request, keptShardPathsOnCancel, statusBeforeSetup, summarySetupState, hadValidModelBeforeSetup,
    hadValidRuntimeBeforeSetup, hadRuntimeFilesBeforeSetup,
  });
  if (cache.valid && runtimeCache.valid) {
    try {
      return await validateSummaryModel({
        userDataDir,
        platform,
        arch,
        modelId: selectedModelId,
        profile,
        safeStorage,
        fsModule,
        catalog,
        now,
        emitProgress,
        runtimeValidator,
        cancelSignal,
        cudaStatus,
        summaryCudaStatus,
        deviceMemory: initialDeviceMemory,
        getDeviceMemory,
        runExclusiveMutation,
        distributionMode,
        resourcesPath,
      });
    } catch (validationError) {
      if (isAiAddonCancelError(validationError)) {
        const message = 'Summaries & Chat setup was cancelled. Existing local model and runtime were kept.';
        await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: false });
        updateManifestFeature({
          userDataDir,
          feature: 'summary',
          fsModule,
          catalog,
          updates: buildFeatureUpdates({
            status: 'ready',
            modelId: selectedModelId,
            artifactId: artifact && artifact.artifactId,
            profile,
            validation: createValidation('ready', message, now),
            error: null,
          }),
        });
        emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: 'ready', message, modelId: selectedModelId, percent: 100 });
        return checkAiAddonSetupStatus({
          userDataDir,
          platform,
          arch,
          safeStorage,
          fsModule,
          catalog,
          cudaStatus,
          summaryCudaStatus,
          deviceMemory: await readLatestDeviceMemory(),
          summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
          distributionMode,
          resourcesPath,
        });
      }
      throw validationError;
    }
  }

  const totalRuntimeBytes = (runtimeArtifact?.artifacts || []).reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0);
  const expectedModelBytes = Math.max(0, Number(artifact?.estimatedSizeBytes || artifact?.source?.sizeBytes) || 0);
  const runtimeEndPercent = cache.valid
    ? 95
    : ((totalRuntimeBytes > 0 && expectedModelBytes > 0)
      ? Math.min(45, Math.max(5, Math.round((totalRuntimeBytes / (totalRuntimeBytes + expectedModelBytes)) * 95)))
      : 15);

  if (!runtimeCache.valid) {
    const runtimeStep = await installPinnedRuntime({
      request, runtimeEndPercent, summarySetupState, repairingLegacyRuntime, hadValidModelBeforeSetup,
      installedRuntimeCache, cleanupDownloadedSummaryArtifacts, canceledValidModelStatus, clearCanceledNewModelEntry,
      canceledValidModelError, hadValidRuntimeBeforeSetup,
    });
    if (runtimeStep.done) return runtimeStep.result;
  }

  if (!cache.valid) {
    const modelStep = await downloadModelFiles({
      request, runtimeOnlyRepair, cleanupDownloadedSummaryArtifacts, hadValidRuntimeBeforeSetup, runtimeCache,
      runtimeEndPercent, summarySetupState, keptShardPathsOnCancel, hadValidModelBeforeSetup,
      clearCanceledNewModelEntry,
    });
    if (modelStep.done) return modelStep.result;
  }

  try {
    const validated = await validateSummaryModel({
      userDataDir,
      platform,
      arch,
      modelId: selectedModelId,
      profile,
      safeStorage,
      fsModule,
      catalog,
      now,
      emitProgress,
      runtimeValidator,
      cancelSignal,
      cudaStatus,
      summaryCudaStatus,
      deviceMemory: initialDeviceMemory,
      getDeviceMemory,
      runExclusiveMutation,
      validationPercent: cache.valid ? 95 : 100,
      distributionMode,
      resourcesPath,
    });
    const persistedSelectedEntry = loadManifest({ userDataDir, fsModule, catalog }).summaryLibrary.models[selectedModelId];
    const validatedSelectedEntry = validated?.summaryLibrary?.models?.find((item) => item.modelId === selectedModelId)
      || (validated?.features?.summary?.modelId === selectedModelId ? validated.features.summary : null);
    const selectedValidationStatus = persistedSelectedEntry?.status
      || validatedSelectedEntry?.status
      || validated?.features?.summary?.status;
    const selectedValidationError = persistedSelectedEntry?.error
      || validatedSelectedEntry?.error
      || (validated?.features?.summary?.modelId === selectedModelId ? validated.features.summary.error : null);
    if (!isStore && repairingLegacyRuntime && hadValidModelBeforeSetup && selectedValidationStatus !== 'ready') {
      const { legacyLabel, targetLabel } = describeLegacySummaryRuntimeRepair(installedRuntimeCache, runtimeArtifact);
      const detail = selectedValidationError || `${targetLabel} failed validation`;
      const message = `Repair failed: ${detail}. The model keeps using ${legacyLabel}.`;
      await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: true });
      updateManifestFeature({
        userDataDir,
        feature: 'summary',
        fsModule,
        catalog,
        updates: buildFeatureUpdates({
          status: 'ready',
          modelId: selectedModelId,
          artifactId: artifact && artifact.artifactId,
          profile,
          validation: createValidation('error', message, now),
          error: message,
        }),
      });
      emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'ready', message, modelId: selectedModelId });
      return checkAiAddonSetupStatus({
        userDataDir,
        platform,
        arch,
        safeStorage,
        fsModule,
        catalog,
        verifyChecksums: true,
        verifySelectedSummaryOnly: true,
        cudaStatus,
        summaryCudaStatus,
        deviceMemory: await readLatestDeviceMemory(),
        summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
        distributionMode,
        resourcesPath,
      });
    }
    await commitPromotedRuntime();
    return validated;
  } catch (validationError) {
    if (isAiAddonCancelError(validationError)) {
      const keepLegacy = repairingLegacyRuntime && hadValidModelBeforeSetup;
      const status = (hadValidModelBeforeSetup && hadValidRuntimeBeforeSetup) || keepLegacy
        ? 'ready'
        : (hadValidModelBeforeSetup ? canceledValidModelStatus : 'notConfigured');
      const percent = status === 'ready' ? 100 : 0;
      const { legacyLabel } = describeLegacySummaryRuntimeRepair(installedRuntimeCache, runtimeArtifact);
      const message = keepLegacy
        ? `Repair was cancelled. The model keeps using ${legacyLabel} until Repair finishes.`
        : hadValidModelBeforeSetup && hadValidRuntimeBeforeSetup
          ? 'Summaries & Chat setup was cancelled. Existing local model and runtime were kept.'
          : 'Summaries & Chat setup was cancelled. Partial downloads were removed.';
      await cleanupDownloadedSummaryArtifacts({
        includeModel: !hadValidModelBeforeSetup,
        includeRuntime: !hadValidRuntimeBeforeSetup,
        keepModelPaths: keptShardPathsOnCancel,
      });
      if (!hadValidModelBeforeSetup) {
        clearCanceledNewModelEntry(message);
      } else {
        updateManifestFeature({
          userDataDir,
          feature: 'summary',
          fsModule,
          catalog,
          updates: buildFeatureUpdates({
            status,
            modelId: selectedModelId,
            artifactId: artifact && artifact.artifactId,
            profile,
            validation: createValidation(status, message, now),
            error: status === 'error' ? canceledValidModelError : null,
          }),
        });
      }
      emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status, message, modelId: selectedModelId, percent });
      return checkAiAddonSetupStatus({
        userDataDir,
        platform,
        arch,
        safeStorage,
        fsModule,
        catalog,
        cudaStatus,
        summaryCudaStatus,
        deviceMemory: await readLatestDeviceMemory(),
        summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
        distributionMode,
        resourcesPath,
      });
    }
    if (!isStore && repairingLegacyRuntime && hadValidModelBeforeSetup && summarySetupState.promotedRuntimeState) {
      await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: true });
    }
    throw validationError;
  }
}

function validateSummaryModelRemovalRequest({
  userDataDir,
  modelId,
  replacementModelId,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
} = {}) {
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  const selectedModelId = modelId || manifest.summaryLibrary.defaultModelId || resolveModelId('summary', null, catalog);
  if (!getKnownSummaryModelById(selectedModelId, catalog)) {
    throw new Error('Unknown summary model.');
  }
  const pending = manifest.summaryLibrary.models[selectedModelId];
  const alternatives = Object.entries(manifest.summaryLibrary.models)
    .filter(([id, entry]) => id !== selectedModelId && entry.status === 'ready')
    .map(([id]) => id);
  const savedReplacementId = pending?.replacementModelId;
  const resolvedReplacementId = replacementModelId || (alternatives.includes(savedReplacementId) ? savedReplacementId : undefined);
  if (manifest.summaryLibrary.defaultModelId === selectedModelId && alternatives.length > 1 && !resolvedReplacementId) {
    throw new Error('Choose a replacement default before removing this model.');
  }
  if (resolvedReplacementId && !alternatives.includes(resolvedReplacementId)) {
    throw new Error('Replacement summary model is not ready.');
  }
  return {
    manifest,
    selectedModelId,
    replacementModelId: resolvedReplacementId,
    alternatives,
  };
}

async function removeSummaryModel({
  userDataDir, platform = process.platform, arch = process.arch, modelId,
  replacementModelId, safeStorage, fsModule = fs, catalog = AI_MODEL_CATALOG,
  now = () => new Date().toISOString(), emitProgress, cudaStatus = null, summaryCudaStatus = null, deviceMemory,
  runExclusiveMutation = async (operation) => operation(),
  distributionMode = null,
  resourcesPath = process.resourcesPath,
} = {}) {
  const isStore = isStoreSummaryDistribution(distributionMode);
  const validated = validateSummaryModelRemovalRequest({
    userDataDir,
    modelId,
    replacementModelId,
    fsModule,
    catalog,
  });
  const { manifest, selectedModelId, alternatives } = validated;
  const resolvedReplacementId = validated.replacementModelId;
  const entry = manifest.summaryLibrary.models[selectedModelId] || { modelId: selectedModelId, status: 'error' };
  entry.status = 'error';
  entry.error = 'Removal is incomplete. Retry removal.';
  entry.removalPending = true;
  entry.replacementModelId = resolvedReplacementId || alternatives[0] || null;
  manifest.summaryLibrary.models[selectedModelId] = entry;
  if (manifest.summaryLibrary.defaultModelId === selectedModelId) {
    manifest.summaryLibrary.defaultModelId = entry.replacementModelId;
    manifest.features.summary = manifest.summaryLibrary.models[entry.replacementModelId] || {
      status: 'notConfigured', modelId: selectedModelId, artifactId: null,
      lastValidation: createValidation('notConfigured', 'No default summary model is installed.', now), error: null,
    };
  }
  saveAiAddonManifest({ userDataDir, manifest, fsModule, catalog });
  emitSafeProgress(emitProgress, { feature: 'summary', phase: 'removing', message: 'Removing the Summaries & Chat model…', modelId: selectedModelId });
  try {
    await runExclusiveMutation(async () => {
      fsModule.rmSync(getSummaryModelCacheDir(userDataDir, selectedModelId), { recursive: true, force: true });
      if (isStore) {
        return;
      }
      const artifact = getSummaryArtifactForPlatform(selectedModelId, platform, arch, catalog);
      const primaryRuntime = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, selectedModelId);
      const candidateRuntimes = [
        primaryRuntime,
        ...getCompatibleLegacySummaryRuntimes(platform, arch, catalog, selectedModelId),
      ].filter((runtime) => runtime && runtime.id);
      const seenRuntimeIds = new Set();
      for (const candidateRuntime of candidateRuntimes) {
        if (seenRuntimeIds.has(candidateRuntime.id)) {
          continue;
        }
        seenRuntimeIds.add(candidateRuntime.id);
        const otherReference = hasOtherActiveSummaryRuntimeReference({
          userDataDir,
          manifest,
          excludeModelId: selectedModelId,
          runtimeId: candidateRuntime.id,
          platform,
          arch,
          fsModule,
          catalog,
        });
        if (!otherReference) {
          const shared = getSharedSummaryRuntimeDir(
            userDataDir,
            artifact ? { ...artifact, runtimeArtifactId: candidateRuntime.id } : null,
            catalog,
          );
          if (shared) {
            for (const dir of [shared, `${shared}.staging`, `${shared}.backup`, `${shared}.adopting`]) {
              fsModule.rmSync(dir, { recursive: true, force: true });
            }
          }
        }
      }
    });
  } catch (error) {
    throw new Error('Could not remove the local summary model. Retry removal in Settings.', { cause: error });
  }
  delete manifest.summaryLibrary.models[selectedModelId];
  manifest.features.summary = manifest.summaryLibrary.models[manifest.summaryLibrary.defaultModelId] || {
    status: 'notConfigured', modelId: selectedModelId, artifactId: null,
    lastValidation: createValidation('notConfigured', 'Local summary model was removed.', now), error: null,
  };
  saveAiAddonManifest({ userDataDir, manifest, fsModule, catalog });
  return checkAiAddonSetupStatus({
    userDataDir,
    platform,
    arch,
    safeStorage,
    fsModule,
    catalog,
    cudaStatus,
    summaryCudaStatus,
    deviceMemory,
    distributionMode,
    resourcesPath,
  });
}

module.exports = {
  installSummaryRuntime,
  setupSummaryModel,
  validateSummaryModel,
  removeSummaryModel,
  validateSummaryModelRemovalRequest,
};
