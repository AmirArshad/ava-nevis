'use strict';

// Installs the pinned llama.cpp runtime next to the one in use, then swaps them.

const {
  emitSafeProgress,
  throwIfAiAddonCanceled,
  isAiAddonCancelError,
} = require('../progress-events');
const {
  checkAiAddonSetupStatus,
  getSharedSummaryRuntimeDir,
  updateManifestFeature,
  createValidation,
  buildFeatureUpdates,
} = require('../manifest-store');
const { installSummaryRuntime } = require('../summary-runtime-install');
const {
  describeLegacySummaryRuntimeRepair,
  getSummaryStatusTargetModelId,
} = require('./setup-helpers');

// `done` means that the setup ends here. The status promise is handed on in
// `result`, not awaited.
async function installPinnedRuntime({
  request, runtimeEndPercent, summarySetupState, repairingLegacyRuntime, hadValidModelBeforeSetup,
  installedRuntimeCache, cleanupDownloadedSummaryArtifacts, canceledValidModelStatus,
  clearCanceledNewModelEntry, canceledValidModelError, hadValidRuntimeBeforeSetup,
}) {
  const {
    userDataDir, platform, arch, selectedModelId, artifact, runtimeArtifact, profile, safeStorage, fsModule,
    catalog, now, emitProgress, downloader, extractor, cancelSignal, cudaStatus, summaryCudaStatus,
    readLatestDeviceMemory, runExclusiveMutation, distributionMode, resourcesPath,
  } = request;
  try {
    throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
    const target = getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
    const staging = `${target}.staging`;
    const backup = `${target}.backup`;
    fsModule.rmSync(staging, { recursive: true, force: true });
    try {
      await installSummaryRuntime({ userDataDir, platform, arch, modelId: selectedModelId, fsModule, catalog,
        emitProgress, downloader, extractor, cancelSignal, runtimeDirOverride: staging,
        percentStart: 0, percentEnd: runtimeEndPercent, distributionMode, resourcesPath });
      await runExclusiveMutation(async () => {
        throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
        if (!fsModule.existsSync(target) && fsModule.existsSync(backup)) fsModule.renameSync(backup, target);
        fsModule.rmSync(backup, { recursive: true, force: true });
        const hadTarget = fsModule.existsSync(target);
        if (hadTarget) fsModule.renameSync(target, backup);
        try {
          fsModule.renameSync(staging, target);
        } catch (error) {
          if (hadTarget && fsModule.existsSync(backup)) fsModule.renameSync(backup, target);
          throw error;
        }
        summarySetupState.promotedRuntimeState = { targetDir: target, backupDir: backup, hadBackup: hadTarget };
      });
      // Older runtimes are removed by validateSummaryModel, only after this one passes.
    } finally {
      fsModule.rmSync(staging, { recursive: true, force: true });
    }
  } catch (runtimeError) {
    if (isAiAddonCancelError(runtimeError) && repairingLegacyRuntime && hadValidModelBeforeSetup) {
      const { legacyLabel } = describeLegacySummaryRuntimeRepair(installedRuntimeCache, runtimeArtifact);
      const message = `Repair was cancelled. The model keeps using ${legacyLabel} until Repair finishes.`;
      await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: true });
      emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: 'ready', message, modelId: selectedModelId, percent: 0 });
      return { done: true, result: checkAiAddonSetupStatus({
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
      }) };
    }
    if (isAiAddonCancelError(runtimeError)) {
      const message = 'Summaries & Chat setup was cancelled. Partial downloads were removed.';
      const canceledStatus = hadValidModelBeforeSetup ? canceledValidModelStatus : 'notConfigured';
      if (!hadValidModelBeforeSetup) {
        clearCanceledNewModelEntry(message);
      } else {
        updateManifestFeature({
          userDataDir,
          feature: 'summary',
          fsModule,
          catalog,
          updates: buildFeatureUpdates({
            status: canceledStatus,
            modelId: selectedModelId,
            artifactId: artifact && artifact.artifactId,
            profile,
            validation: createValidation(canceledStatus, message, now),
            error: canceledStatus === 'error' ? canceledValidModelError : null,
          }),
        });
      }
      await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: !hadValidRuntimeBeforeSetup });
      emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: canceledStatus, message, modelId: selectedModelId, percent: 0 });
      return { done: true, result: checkAiAddonSetupStatus({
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
      }) };
    }

    const keepLegacy = repairingLegacyRuntime && hadValidModelBeforeSetup;
    const { legacyLabel, targetLabel } = describeLegacySummaryRuntimeRepair(installedRuntimeCache, runtimeArtifact);
    const message = keepLegacy
      ? `Repair failed: ${runtimeError.message || `${targetLabel} could not be set up`}. The model keeps using ${legacyLabel}.`
      : (runtimeError.message || 'Local summary runtime setup failed.');
    updateManifestFeature({
      userDataDir,
      feature: 'summary',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status: keepLegacy ? 'ready' : 'error',
        modelId: selectedModelId,
        artifactId: artifact && artifact.artifactId,
        profile,
        validation: createValidation('error', message, now),
        error: message,
      }),
    });
    emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: keepLegacy ? 'ready' : 'error', message, modelId: selectedModelId });
    return { done: true, result: checkAiAddonSetupStatus({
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
    }) };
  }
  return { done: false };
}

module.exports = { installPinnedRuntime };
