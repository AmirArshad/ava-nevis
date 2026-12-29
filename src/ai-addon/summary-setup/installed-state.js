'use strict';

// What a summary setup finds on disk before it changes anything.

const { emitSafeProgress } = require('../progress-events');
const { formatBytesRoundedUp } = require('../../renderer/formatters');
const {
  checkSummaryModelCache,
  checkSummaryRuntimeCache,
  getSummaryStorageFit,
  updateManifestFeature,
  createValidation,
  buildFeatureUpdates,
} = require('../manifest-store');
const { createStoreBundledRuntimeMissingError } = require('../../main/distribution-mode');
const { MICROSOFT_STORE_ADVICE } = require('../../renderer/app-repair-helpers');

// Throws when the setup cannot go on: weights that a Repair may not download, a
// broken bundled runtime, or too little disk space.
async function inspectInstalledSummary({ request, retiredModel, runtimeOnlyRepair }) {
  const {
    userDataDir, platform, arch, selectedModelId, artifact, runtimeArtifact, profile, fsModule, catalog, now,
    emitProgress, distributionMode, resourcesPath, isStore, cancelSignal,
  } = request;
  const cache = await checkSummaryModelCache({ userDataDir, platform, arch, modelId: selectedModelId, fsModule, catalog, verifyChecksum: true, cancelSignal });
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
    const message = runtimeCache.reason || `The Summaries & Chat files that come with AvaNevis are missing or damaged. ${MICROSOFT_STORE_ADVICE}`;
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
    throw new Error(`Not enough free disk space for the summary model download and setup. Free ${formatBytesRoundedUp(shortfall)} and retry.`);
  }
  return { cache, installedRuntimeCache, repairingLegacyRuntime, runtimeCache };
}

module.exports = { inspectInstalledSummary };
