'use strict';

// The last step of a summary setup: the full check of what is installed, and what is
// saved when that check fails or is cancelled.

const { forgetParts } = require('../download-parts');
const { isAiAddonCancelError } = require('../progress-events');
const { listSummaryDownloads } = require('./setup-helpers');
const { loadManifest } = require('../manifest-store');
const { validateSummaryModel } = require('./validate-model');

// Everything was there already, so a setup is only a check. A cancel keeps the model
// and the runtime.
async function validateInstalledSummary({ request, endCancelled }) {
  const {
    userDataDir, platform, arch, selectedModelId, profile, safeStorage, fsModule, catalog, now,
    emitProgress, runtimeValidator, cancelSignal, cudaStatus, summaryCudaStatus, initialDeviceMemory,
    getDeviceMemory, runExclusiveMutation, distributionMode, resourcesPath,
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
    if (isAiAddonCancelError(validationError)) return (await endCancelled()).result;
    throw validationError;
  }
}

// Checks a new install. The runtime it replaced goes once that check is over, but a
// Repair that fails or is cancelled gives the model its older runtime back.
async function recordSummarySetupResult({
  request, cache, repairingLegacyRuntime, hadValidModelBeforeSetup, keepNewRuntime, restorePreviousRuntime,
  endCancelled, endFailedRepair,
}) {
  const {
    userDataDir, platform, arch, selectedModelId, profile, safeStorage, fsModule,
    catalog, now, emitProgress, runtimeValidator, cancelSignal, cudaStatus, summaryCudaStatus,
    initialDeviceMemory, getDeviceMemory, runExclusiveMutation, distributionMode,
    resourcesPath, isStore,
  } = request;
  const isRepair = !isStore && repairingLegacyRuntime && hadValidModelBeforeSetup;
  let savedStatus = null;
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
      onRecordSaved: (status) => { savedStatus = status; },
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
    if (isRepair && selectedValidationStatus !== 'ready') {
      const detail = selectedValidationError || 'the new runtime failed validation';
      return (await endFailedRepair(detail, { verifyChecksums: true, verifySelectedSummaryOnly: true })).result;
    }
    await keepNewRuntime();
    forgetParts({ userDataDir, files: listSummaryDownloads(request.artifact, request.runtimeArtifact), fsModule });
    return validated;
  } catch (validationError) {
    if (isAiAddonCancelError(validationError)) return (await endCancelled()).result;
    // Once "ready" is saved, the record is about the new runtime.
    if (isRepair && savedStatus !== 'ready') {
      await restorePreviousRuntime();
    } else {
      await keepNewRuntime();
    }
    throw validationError;
  }
}

module.exports = { validateInstalledSummary, recordSummarySetupResult };
