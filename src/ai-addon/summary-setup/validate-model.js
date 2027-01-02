'use strict';

// The full check of an installed summary model: files, runtime and smoke test.

const fs = require('fs');
const { getSummaryModelFit } = require('../summary-device-fit');
const {
  SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE,
} = require('../../main-process/ai-progress-helpers');
const {
  AI_MODEL_CATALOG,
  getKnownSummaryModelById,
  getSummaryArtifactForPlatform,
  getSummaryAvailability,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeCudaMajor,
  resolveModelId,
} = require('../../ai-addon-state');
const {
  emitSafeProgress,
  throwIfAiAddonCanceled,
  isAiAddonCancelError,
} = require('../progress-events');
const {
  checkAiAddonSetupStatus,
  checkSummaryModelCache,
  checkSummaryRuntimeCache,
  getSummaryArtifactPath,
  getSharedSummaryRuntimeDir,
  bindFsMethod,
  updateManifestFeature,
  loadManifest,
  createValidation,
  buildFeatureUpdates,
} = require('../manifest-store');
const { isStoreSummaryDistribution } = require('../summary-runtime-install');
const {
  cleanupAdoptedLegacySummaryRuntimes,
  getSummaryStatusTargetModelId,
} = require('./setup-helpers');

// True for an active model on an older runtime, shared or in its own folder, when
// Repair can install the pinned one on this device (the repairFit the library uses).
function isRuntimeRepairReachable({
  runtimeCache, model, artifact, platform, arch, catalog, cudaStatus, summaryCudaStatus, deviceMemory, distributionMode,
}) {
  if (runtimeCache?.runtimeOutdated !== true || !model || model.retired) {
    return false;
  }
  const primaryRuntimeArtifact = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, model.id);
  const replacementAvailability = getSummaryAvailability(platform, arch, {
    cudaStatus,
    summaryCudaStatus,
    runtimeCudaMajor: getSummaryRuntimeCudaMajor(primaryRuntimeArtifact) || 13,
    distributionMode,
  });
  const repairFit = getSummaryModelFit({
    model,
    artifact: artifact || getSummaryArtifactForPlatform(model.id, platform, arch, catalog),
    availability: replacementAvailability,
    runtimeArtifact: primaryRuntimeArtifact,
    deviceMemory,
    platform,
  });
  return repairFit?.blocked !== true;
}

async function validateSummaryModel({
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
  runtimeValidator,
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
  onRecordSaved = () => {},
} = {}) {
  const isStore = isStoreSummaryDistribution(distributionMode);
  const requestedId = modelId || loadManifest({ userDataDir, fsModule, catalog }).summaryLibrary.defaultModelId;
  const knownModel = requestedId ? getKnownSummaryModelById(requestedId, catalog) : null;
  if (modelId && !knownModel) throw new Error('Unknown summary model.');
  const selectedModelId = knownModel ? knownModel.id : resolveModelId('summary', requestedId, catalog);
  const selectedModel = getKnownSummaryModelById(selectedModelId, catalog);
  if (selectedModel?.retired) {
    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    const retiredArtifact = getSummaryArtifactForPlatform(selectedModelId, platform, arch, catalog);
    const retiredPath = retiredArtifact ? getSummaryArtifactPath(userDataDir, retiredArtifact) : null;
    const existsSync = bindFsMethod(fsModule, 'existsSync');
    if (!manifest.summaryLibrary.models[selectedModelId] && !(retiredPath && existsSync?.(retiredPath))) {
      throw new Error('Unknown summary model.');
    }
  }
  throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was canceled.');
  emitSafeProgress(emitProgress, {
    feature: 'summary',
    phase: 'validating',
    message: 'Checking the Summaries & Chat model…',
    modelId: selectedModelId,
    percent: validationPercent,
  });

  const cache = await checkSummaryModelCache({
    userDataDir,
    platform,
    arch,
    modelId: selectedModelId,
    fsModule,
    catalog,
    verifyChecksum: true,
    cancelSignal,
  });
  const runtimeCache = await checkSummaryRuntimeCache({
    userDataDir,
    platform,
    arch,
    modelId: selectedModelId,
    fsModule,
    catalog,
    verifyChecksum: true,
    distributionMode,
    resourcesPath,
  });
  // A legacy CUDA 12 install keeps the admission it had; everything else is CUDA 13.
  const availability = getSummaryAvailability(platform, arch, {
    cudaStatus,
    summaryCudaStatus,
    runtimeCudaMajor: getSummaryRuntimeCudaMajor(runtimeCache.runtimeArtifact),
    distributionMode,
  });
  let status = cache.valid ? 'ready' : 'error';
  let message = cache.valid ? 'Local summary model is ready.' : cache.reason;
  let gpuNotRead = Boolean(availability.gpuNotRead);

  if (!availability.supported) {
    status = availability.gpuNotRead ? 'error' : 'unsupported';
    message = availability.reason;
  } else if (cache.valid && !runtimeCache.valid) {
    status = 'error';
    message = runtimeCache.reason;
  } else if (!cache.installed) {
    status = 'notConfigured';
  } else if (cache.valid && runtimeCache.valid && isRuntimeRepairReachable({
    runtimeCache, model: selectedModel, artifact: cache.artifact, platform, arch, catalog,
    cudaStatus, summaryCudaStatus, deviceMemory, distributionMode,
  })) {
    // An active model whose Repair is reachable does not run on an older runtime,
    // not even for the setup smoke test.
    status = 'error';
    message = SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE;
  } else if (cache.valid && runtimeCache.valid && typeof runtimeValidator === 'function') {
    try {
      await runtimeValidator({
        modelId: selectedModelId,
        cache,
        runtimeCache,
        runtimeArtifact: runtimeCache.runtimeArtifact,
        runtimeDir: runtimeCache.runtimeDir,
        cancelSignal,
        cudaStatus,
        summaryCudaStatus,
      });
    } catch (runtimeError) {
      if (isAiAddonCancelError(runtimeError)) {
        throw runtimeError;
      }
      if (runtimeError?.gpuNotRead === true) {
        gpuNotRead = true;
      }
      status = 'error';
      message = runtimeError.message || 'Local summary runtime validation failed.';
    }
  }

  throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was canceled.');
  // Without a reading of the GPU nothing was checked, so the saved state stays.
  if (!gpuNotRead) {
    updateManifestFeature({
      userDataDir,
      feature: 'summary',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status,
        modelId: selectedModelId,
        artifactId: cache.artifactId || null,
        profile,
        validation: createValidation(status, message, now),
        error: status === 'ready' ? null : message,
      }),
    });
    onRecordSaved(status);
  }

  if (!isStore && status === 'ready' && cache.artifact && runtimeCache.runtimeArtifact) {
    const sharedRuntimeDir = getSharedSummaryRuntimeDir(userDataDir, cache.artifact, catalog);
    if (sharedRuntimeDir && runtimeCache.runtimeDir === sharedRuntimeDir) {
      try {
        await cleanupAdoptedLegacySummaryRuntimes({
          userDataDir,
          artifact: cache.artifact,
          runtimeArtifact: runtimeCache.runtimeArtifact,
          sharedRuntimeDir,
          platform,
          arch,
          fsModule,
          catalog,
          runExclusiveMutation,
        });
      } catch (cleanupError) {
        // The model is ready. The next setup or check removes what is left.
        console.warn('An older summary runtime could not be removed:', cleanupError.message);
      }
    }
  }

  emitSafeProgress(emitProgress, {
    feature: 'summary',
    phase: status,
    status,
    message,
    modelId: selectedModelId,
    percent: status === 'ready' ? 100 : undefined,
  });

  const finalDeviceMemory = typeof getDeviceMemory === 'function'
    ? await getDeviceMemory()
    : deviceMemory;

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
    summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
    deviceMemory: finalDeviceMemory,
    distributionMode,
    resourcesPath,
  });
}

module.exports = {
  validateSummaryModel,
};
