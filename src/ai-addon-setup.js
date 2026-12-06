'use strict';

const {
  AI_ADDON_PROGRESS_CHANNEL,
  AI_ADDON_CANCEL_CODE,
  createAiAddonProgressEvent,
  isAiAddonCancelError,
} = require('./ai-addon/progress-events');

const {
  downloadFile,
  downloadHuggingFaceSummaryArtifact,
  isAllowedDownloadUrl,
} = require('./ai-addon/download-helpers');

const {
  saveAiAddonManifest,
  checkAiAddonSetupStatus,
  checkSummaryModelCache,
  checkSummaryRuntimeCache,
  getDiarizationModelCacheDir,
  getSummaryArtifactPath,
  getSummaryModelCacheDir,
  getSummaryRuntimeArchivePath,
  getSummaryRuntimeDir,
  getSummaryRuntimeExecutablePath,
} = require('./ai-addon/manifest-store');

const {
  extractZipArchive,
  extractRuntimeArchive,
  extractTarGzArchive,
  validateTarListing,
} = require('./ai-addon/archive-install');

const {
  cleanupLegacyDiarizationArtifacts,
  setupDiarizationAddon,
  validateDiarizationSetup,
  removeDiarizationSetup,
} = require('./ai-addon/diarization-setup');

const {
  setupSummaryModel,
  validateSummaryModel,
  removeSummaryModel,
} = require('./ai-addon/summary-setup');

module.exports = {
  AI_ADDON_PROGRESS_CHANNEL,
  AI_ADDON_CANCEL_CODE,
  checkAiAddonSetupStatus,
  checkSummaryModelCache,
  checkSummaryRuntimeCache,
  cleanupLegacyDiarizationArtifacts,
  createAiAddonProgressEvent,
  downloadFile,
  downloadHuggingFaceSummaryArtifact,
  extractZipArchive,
  extractRuntimeArchive,
  extractTarGzArchive,
  validateTarListing,
  getDiarizationModelCacheDir,
  getSummaryArtifactPath,
  getSummaryModelCacheDir,
  getSummaryRuntimeArchivePath,
  getSummaryRuntimeDir,
  getSummaryRuntimeExecutablePath,
  isAllowedDownloadUrl,
  isAiAddonCancelError,
  removeDiarizationSetup,
  removeSummaryModel,
  saveAiAddonManifest,
  setupDiarizationAddon,
  setupSummaryModel,
  validateDiarizationSetup,
  validateSummaryModel,
};
