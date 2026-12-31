'use strict';

// How a summary setup that does not finish leaves the disk and the saved record.

const { getSavedBytes } = require('../download-parts');
const { emitSafeProgress } = require('../progress-events');
const {
  getSummaryArtifactFilePaths,
  getSharedSummaryRuntimeDir,
  bindFsMethod,
  updateManifestFeature,
  createValidation,
  buildFeatureUpdates,
} = require('../manifest-store');
const {
  clearCanceledNewSummaryModelEntry,
  describeLegacySummaryRuntimeRepair,
  listSummaryDownloads,
  readSetupStatus,
} = require('./setup-helpers');
const { renameWithRetrySync } = require('../../main-process/rename-retry');

function createSummarySetupCleanup({
  request, summarySetupState, entryBeforeSetup, hadValidModelBeforeSetup, hadValidRuntimeBeforeSetup,
  installedRuntimeCache, repairingLegacyRuntime,
}) {
  const {
    userDataDir, selectedModelId, artifact, runtimeArtifact, profile, fsModule, catalog, now, emitProgress,
    runExclusiveMutation, isStore,
  } = request;
  const rmSync = bindFsMethod(fsModule, 'rmSync');
  const existsSync = (target) => fsModule.existsSync(target);
  const modelPaths = getSummaryArtifactFilePaths(userDataDir, artifact).map((file) => file.filePath).filter(Boolean);
  const modelPathsBeforeSetup = modelPaths.filter(existsSync);

  const removeBestEffort = (target) => {
    if (!rmSync || !existsSync(target)) return;
    try {
      rmSync(target, { recursive: true, force: true });
    } catch (_error) {
      // A file that is in use must not hide how the setup ended.
    }
  };
  const removePartialDownloads = (paths) => {
    for (const filePath of paths) {
      for (const suffix of ['', '.meta.json', '.hf-download']) removeBestEffort(`${filePath}.download${suffix}`);
    }
  };

  // The new runtime stays: it matched its pins, and the one it replaced did not. Also
  // for a backup that an interrupted run left.
  const keepNewRuntime = async () => {
    summarySetupState.promotedRuntimeState = null;
    const targetDir = isStore ? null : getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
    const backupDir = `${targetDir}.backup`;
    if (!targetDir || !rmSync || !existsSync(backupDir)) return;
    await runExclusiveMutation(async () => {
      if (existsSync(targetDir)) {
        removeBestEffort(backupDir);
      } else {
        renameWithRetrySync(backupDir, targetDir, fsModule);
      }
    });
  };
  const restorePreviousRuntime = async () => {
    if (!summarySetupState.promotedRuntimeState) return;
    const { targetDir, backupDir, hadBackup } = summarySetupState.promotedRuntimeState;
    summarySetupState.promotedRuntimeState = null;
    await runExclusiveMutation(async () => {
      rmSync(targetDir, { recursive: true, force: true });
      if (hadBackup && existsSync(backupDir)) renameWithRetrySync(backupDir, targetDir, fsModule);
    });
  };

  const saveRecord = (status, message, error) => updateManifestFeature({
    userDataDir,
    feature: 'summary',
    fsModule,
    catalog,
    updates: buildFeatureUpdates({
      status,
      modelId: selectedModelId,
      artifactId: artifact.artifactId,
      profile,
      validation: createValidation(error ? 'error' : status, message, now),
      error,
    }),
  });
  const show = (phase, status, message, extra = {}) => emitSafeProgress(emitProgress, {
    feature: 'summary', phase, status, message, modelId: selectedModelId, ...extra,
  });

  // `done` ends the setup. The status promise is handed on in `result`, not awaited.
  // A cancel gives back the files and the record that were there before.
  const endCancelled = async () => {
    removePartialDownloads(modelPaths);
    await restorePreviousRuntime();
    const newPaths = modelPaths.filter((filePath) => !modelPathsBeforeSetup.includes(filePath) && existsSync(filePath));
    if (newPaths.length) {
      await runExclusiveMutation(async () => newPaths.forEach((filePath) => rmSync(filePath, { force: true })));
    }
    const { legacyLabel } = describeLegacySummaryRuntimeRepair(installedRuntimeCache, runtimeArtifact);
    const savedBytes = getSavedBytes({ userDataDir, files: listSummaryDownloads(artifact, isStore ? null : runtimeArtifact), fsModule });
    let message = savedBytes > 0 ? 'Paused. Resume where you left off.' : 'Summaries & Chat setup was cancelled.';
    if (hadValidModelBeforeSetup && repairingLegacyRuntime) {
      message = `Repair was cancelled. The model keeps using ${legacyLabel} until Repair finishes.`;
    } else if (hadValidModelBeforeSetup && hadValidRuntimeBeforeSetup) {
      message = 'Summaries & Chat setup was cancelled. Existing local model and runtime were kept.';
    }
    const hasModelFiles = modelPaths.some(existsSync);
    let status = entryBeforeSetup?.status || 'notConfigured';
    if (!entryBeforeSetup && hasModelFiles) {
      saveRecord(status, message, null);
    } else if (entryBeforeSetup && modelPathsBeforeSetup.length && !hasModelFiles) {
      // Its only file was damaged, and the setup had removed it already.
      status = 'notConfigured';
      clearCanceledNewSummaryModelEntry({ userDataDir, selectedModelId, profile, message, now, fsModule, catalog });
    }
    show('cancelled', status, message, { percent: 0 });
    return { done: true, result: readSetupStatus(request) };
  };

  const endFailed = async (message) => {
    await keepNewRuntime();
    saveRecord('error', message, message);
    show('error', 'error', message);
    return { done: true, result: readSetupStatus(request) };
  };
  // `failedPath` is the model file whose download failed. Only that download goes,
  // no model file; `keepPartial` leaves one that can go on later.
  const endFailedDownload = async (message, { failedPath = null, keepPartial = false } = {}) => {
    if (failedPath && !keepPartial) removePartialDownloads([failedPath]);
    return endFailed(message);
  };
  // The model runs on its older runtime again, so it stays ready.
  const endFailedRepair = async (detail, statusOptions) => {
    const { legacyLabel, targetLabel } = describeLegacySummaryRuntimeRepair(installedRuntimeCache, runtimeArtifact);
    const message = `Repair failed: ${detail || `${targetLabel} could not be set up`}. The model keeps using ${legacyLabel}.`;
    await restorePreviousRuntime();
    saveRecord('ready', message, message);
    show('error', 'ready', message);
    return { done: true, result: readSetupStatus(request, statusOptions) };
  };
  return { keepNewRuntime, restorePreviousRuntime, endCancelled, endFailed, endFailedDownload, endFailedRepair };
}

module.exports = { createSummarySetupCleanup };
