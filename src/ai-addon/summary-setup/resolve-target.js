'use strict';

// Which model, files and runtime a summary setup is for, and the refusal when a
// download has no pinned checksum for this device.

const {
  getKnownSummaryModelById,
  getRetiredSummaryModelById,
  getSummaryArtifactForPlatform,
  getSummaryAvailability,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeCudaMajor,
  resolveModelId,
} = require('../../ai-addon-state');
const { emitSafeProgress, throwIfAiAddonCanceled } = require('../progress-events');
const {
  checkAiAddonSetupStatus,
  checkSummaryModelCache,
  checkSummaryRuntimeCache,
  getSummaryArtifactPath,
  bindFsMethod,
  updateManifestFeature,
  loadManifest,
  validatePinnedSummarySetup,
  createValidation,
  buildFeatureUpdates,
} = require('../manifest-store');
const { isStoreSummaryDistribution } = require('../summary-runtime-install');
const {
  describeLegacySummaryRuntimeRepair,
  getSummaryStatusTargetModelId,
} = require('./setup-helpers');

function resolveSummarySetupTarget({
  userDataDir, platform, arch, modelId, fsModule, catalog, cancelSignal, cudaStatus, summaryCudaStatus,
  distributionMode, runtimeOnlyRepair,
}) {
  const isStore = isStoreSummaryDistribution(distributionMode);
  const requestedRetired = modelId ? getRetiredSummaryModelById(modelId, catalog) : null;
  if (modelId && !requestedRetired && !catalog.summary.models.some((model) => model.id === modelId)) throw new Error('Unknown summary model.');
  const setupManifest = loadManifest({ userDataDir, fsModule, catalog });
  const defaultModelId = setupManifest.summaryLibrary.defaultModelId;
  const retiredModel = requestedRetired || (!modelId && defaultModelId ? getRetiredSummaryModelById(defaultModelId, catalog) : null);
  if (retiredModel) {
    // A retired model never downloads again. Its owner may only Repair the
    // runtime of an install that is still on disk (runtimeOnlyRepair).
    const retiredArtifact = getSummaryArtifactForPlatform(retiredModel.id, platform, arch, catalog);
    const retiredPath = retiredArtifact ? getSummaryArtifactPath(userDataDir, retiredArtifact) : null;
    const retiredInstalled = Boolean(setupManifest.summaryLibrary.models[retiredModel.id]
      || (retiredPath && bindFsMethod(fsModule, 'existsSync')?.(retiredPath)));
    if (!runtimeOnlyRepair || !retiredInstalled) {
      throw new Error(`${retiredModel.label} has been replaced by ${retiredModel.replacedByLabel || 'a newer model'}. Download ${retiredModel.replacedByLabel || 'the replacement model'} in Settings instead.`);
    }
  }
  const selectedModelId = retiredModel ? retiredModel.id : resolveModelId('summary', modelId || defaultModelId, catalog);
  throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
  const sourceArtifact = getSummaryArtifactForPlatform(selectedModelId, platform, arch, catalog);
  const runtimeArtifact = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, selectedModelId);
  const artifact = sourceArtifact && { ...sourceArtifact, runtimeArtifactId: runtimeArtifact?.id };
  const availability = getSummaryAvailability(platform, arch, {
    cudaStatus,
    summaryCudaStatus,
    runtimeCudaMajor: getSummaryRuntimeCudaMajor(runtimeArtifact),
    distributionMode,
  });
  const artifactError = availability.supported ? validatePinnedSummarySetup({ artifact, runtimeArtifact }) : availability.reason;
  const model = getKnownSummaryModelById(selectedModelId, catalog);
  return {
    isStore, setupManifest, retiredModel, selectedModelId, runtimeArtifact, artifact, availability, artifactError, model,
  };
}

// Without valid pins nothing is downloaded. An install that still works on an older
// runtime stays ready and shows why its Repair failed.
async function refuseUnpinnedSummarySetup({ request, availability, artifactError }) {
  const {
    userDataDir, platform, arch, selectedModelId, artifact, runtimeArtifact, profile, safeStorage, fsModule,
    catalog, now, emitProgress, cudaStatus, summaryCudaStatus, initialDeviceMemory, distributionMode,
    resourcesPath, isStore, cancelSignal,
  } = request;
  if (!isStore) {
    const existingModel = await checkSummaryModelCache({
      userDataDir,
      platform,
      arch,
      modelId: selectedModelId,
      fsModule,
      catalog,
      verifyChecksum: true,
      cancelSignal,
    });
    const existingRuntime = existingModel.valid
      ? await checkSummaryRuntimeCache({
        userDataDir,
        platform,
        arch,
        modelId: selectedModelId,
        fsModule,
        catalog,
        verifyChecksum: true,
        distributionMode,
        resourcesPath,
      })
      : null;
    if (existingModel.valid && existingRuntime?.valid && existingRuntime.runtimeOutdated === true) {
      const detail = String(artifactError).trim().replace(/\.+$/, '');
      const { legacyLabel } = describeLegacySummaryRuntimeRepair(existingRuntime, runtimeArtifact);
      const repairMessage = `Repair failed: ${detail}. The model keeps using ${legacyLabel}.`;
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
          validation: createValidation('error', repairMessage, now),
          error: repairMessage,
        }),
      });
      emitSafeProgress(emitProgress, {
        feature: 'summary',
        phase: 'error',
        status: 'ready',
        message: repairMessage,
        modelId: selectedModelId,
      });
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
        deviceMemory: initialDeviceMemory,
        summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
        distributionMode,
        resourcesPath,
      });
    }
  }
  const status = availability.supported ? 'error' : 'unsupported';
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
      validation: createValidation(status, artifactError, now),
      error: artifactError,
    }),
  });
  emitSafeProgress(emitProgress, { feature: 'summary', phase: status, status, message: artifactError, modelId: selectedModelId });
  return checkAiAddonSetupStatus({
    userDataDir,
    platform,
    arch,
    safeStorage,
    fsModule,
    catalog,
    cudaStatus,
    summaryCudaStatus,
    deviceMemory: initialDeviceMemory,
    summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
    distributionMode,
    resourcesPath,
  });
}

module.exports = { resolveSummarySetupTarget, refuseUnpinnedSummarySetup };
