'use strict';

// The last step of a summary setup: the full check of what is installed, and what is
// saved when that check fails or is cancelled.

const { emitSafeProgress, isAiAddonCancelError } = require('../progress-events');
const {
  checkAiAddonSetupStatus,
  updateManifestFeature,
  loadManifest,
  createValidation,
  buildFeatureUpdates,
} = require('../manifest-store');
const {
  describeLegacySummaryRuntimeRepair,
  getSummaryStatusTargetModelId,
} = require('./setup-helpers');
const { validateSummaryModel } = require('./validate-model');

// Everything was there already, so a setup is only a check. A cancel keeps the model
// and the runtime.
async function validateInstalledSummary({ request, cleanupDownloadedSummaryArtifacts }) {
  const {
    userDataDir, platform, arch, selectedModelId, artifact, profile, safeStorage, fsModule, catalog, now,
    emitProgress, runtimeValidator, cancelSignal, cudaStatus, summaryCudaStatus, initialDeviceMemory,
    getDeviceMemory, readLatestDeviceMemory, runExclusiveMutation, distributionMode, resourcesPath,
  } = request;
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

// Checks a new install. The runtime it replaced goes once that check is over, but a
// Repair that fails or is cancelled gives the model its older runtime back.
async function recordSummarySetupResult({
  request, cache, repairingLegacyRuntime, hadValidModelBeforeSetup, installedRuntimeCache,
  cleanupDownloadedSummaryArtifacts, commitPromotedRuntime, hadValidRuntimeBeforeSetup,
  canceledValidModelStatus, keptShardPathsOnCancel, clearCanceledNewModelEntry, canceledValidModelError,
  summarySetupState,
}) {
  const {
    userDataDir, platform, arch, selectedModelId, artifact, runtimeArtifact, profile, safeStorage, fsModule,
    catalog, now, emitProgress, runtimeValidator, cancelSignal, cudaStatus, summaryCudaStatus,
    initialDeviceMemory, getDeviceMemory, readLatestDeviceMemory, runExclusiveMutation, distributionMode,
    resourcesPath, isStore,
  } = request;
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

module.exports = { validateInstalledSummary, recordSummarySetupResult };
