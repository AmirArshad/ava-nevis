'use strict';

// What a summary setup finds on disk before it changes anything.

const { emitSafeProgress } = require('../progress-events');
const {
  checkSummaryModelCache,
  checkSummaryRuntimeCache,
  getSummaryRuntimeDir,
  getSummaryStorageFit,
  updateManifestFeature,
  createValidation,
  buildFeatureUpdates,
} = require('../manifest-store');
const { createStoreBundledRuntimeMissingError } = require('../../main/distribution-mode');

// Throws when the setup cannot go on: weights that a Repair may not download, a
// broken bundled runtime, or too little disk space.
async function inspectInstalledSummary({ request, retiredModel, runtimeOnlyRepair }) {
  const {
    userDataDir, platform, arch, selectedModelId, artifact, runtimeArtifact, profile, fsModule, catalog, now,
    emitProgress, distributionMode, resourcesPath, isStore,
  } = request;
  const cache = await checkSummaryModelCache({ userDataDir, platform, arch, modelId: selectedModelId, fsModule, catalog, verifyChecksum: true });
  if (runtimeOnlyRepair && !cache.valid) {
    const detail = String(cache.reason || 'Local summary model files are missing or failed checksum verification.').trim().replace(/\.+$/, '');
    const message = retiredModel
      ? `${detail}. ${retiredModel.label} has been replaced by ${retiredModel.replacedByLabel || 'a newer model'}, so its model files cannot be downloaded again. Remove it and download ${retiredModel.replacedByLabel || 'the replacement model'} instead.`
      : `${detail}. Confirm Repair again to download replacement model weights.`;
    updateManifestFeature({
      userDataDir,
      feature: 'summary',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status: 'error',
        modelId: selectedModelId,
        artifactId: artifact && artifact.artifactId,
        profile,
        validation: createValidation('error', message, now),
        error: message,
      }),
    });
    emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'error', message, modelId: selectedModelId });
    const consentError = new Error(message);
    if (!retiredModel) consentError.code = 'SUMMARY_MODEL_DOWNLOAD_CONSENT_REQUIRED';
    throw consentError;
  }
  const installedRuntimeCache = await checkSummaryRuntimeCache({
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
  // Repair of a legacy CUDA 12 install: the old build still works, but setup
  // installs the pinned CUDA 13.5 build. The old files are removed only after
  // the new runtime passes validation (validateSummaryModel cleanup).
  const repairingLegacyRuntime = installedRuntimeCache.runtimeOutdated === true;
  const runtimeCache = repairingLegacyRuntime
    ? { ...installedRuntimeCache, installed: false, valid: false }
    : installedRuntimeCache;
  if (isStore && !runtimeCache.valid) {
    const message = runtimeCache.reason || 'The bundled Store llama.cpp runtime is missing or invalid. Reinstall AvaNevis from the store.';
    updateManifestFeature({
      userDataDir,
      feature: 'summary',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status: 'error',
        modelId: selectedModelId,
        artifactId: artifact && artifact.artifactId,
        profile,
        validation: createValidation('error', message, now),
        error: message,
      }),
    });
    emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'error', message, modelId: selectedModelId });
    throw createStoreBundledRuntimeMissingError(message);
  }
  const storageFit = getSummaryStorageFit({
    userDataDir,
    artifact,
    runtimeArtifact,
    cache,
    runtimeCache,
    fsModule,
    catalog,
    distributionMode,
  });
  if (storageFit?.blocked) {
    const shortfall = storageFit.requiredBytes - storageFit.availableBytes;
    throw new Error(`Not enough free disk space for the summary model download and setup. Free ${(shortfall / 1e9).toFixed(2)} GB and retry.`);
  }
  return { cache, installedRuntimeCache, repairingLegacyRuntime, runtimeCache };
}

// What was there before, which decides what a failure or a cancel keeps.
function describeSetupStart({ request, retiredModel, setupManifest, cache, runtimeCache }) {
  const { userDataDir, selectedModelId, artifact, fsModule, catalog, isStore } = request;
  const hadValidModelBeforeSetup = cache.valid;
  const hadValidRuntimeBeforeSetup = runtimeCache.valid;
  // A retired model leaves the library at notConfigured and is never downloaded
  // again, so a cancelled Repair keeps the status it had and stays the default.
  const statusBeforeSetup = setupManifest.summaryLibrary.models[selectedModelId]?.status;
  const canceledValidModelStatus = retiredModel && statusBeforeSetup && statusBeforeSetup !== 'notConfigured'
    ? statusBeforeSetup
    : 'notConfigured';
  // A kept error status keeps its message, so the row never shows an empty error.
  const canceledValidModelError = canceledValidModelStatus === 'error'
    ? (setupManifest.summaryLibrary.models[selectedModelId]?.error || null)
    : null;
  const initialRuntimeDir = isStore ? runtimeCache.runtimeDir : getSummaryRuntimeDir(userDataDir, artifact, fsModule, catalog);
  const hadRuntimeFilesBeforeSetup = Boolean(initialRuntimeDir && fsModule.existsSync(initialRuntimeDir));
  return {
    statusBeforeSetup, hadValidModelBeforeSetup, hadValidRuntimeBeforeSetup, hadRuntimeFilesBeforeSetup,
    canceledValidModelStatus, canceledValidModelError,
  };
}

module.exports = { inspectInstalledSummary, describeSetupStart };
