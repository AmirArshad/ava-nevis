'use strict';

// Takes back what one summary setup put on disk, or keeps it for good.

const { emitSafeProgress } = require('../progress-events');
const {
  getSummaryArtifactPath,
  getSummaryArtifactFilePaths,
  getSummaryRuntimeDir,
  bindFsMethod,
  updateManifestFeature,
  createValidation,
  buildFeatureUpdates,
} = require('../manifest-store');
const { clearCanceledNewSummaryModelEntry, readSetupStatus } = require('./setup-helpers');

function createSummarySetupCleanup({
  request, keptShardPathsOnCancel, verifiedShardPaths, statusBeforeSetup, summarySetupState, hadValidModelBeforeSetup,
  hadValidRuntimeBeforeSetup, hadRuntimeFilesBeforeSetup,
}) {
  const {
    userDataDir, selectedModelId, artifact, profile, fsModule, catalog, now, emitProgress, runExclusiveMutation,
    isStore,
  } = request;
  // A cancel that keeps verified shards keeps the record the earlier run left,
  // as a failed run does, so the shards stay visible and removable.
  const clearCanceledNewModelEntry = (message) => {
    if (keptShardPathsOnCancel.size > 0 && statusBeforeSetup) return;
    clearCanceledNewSummaryModelEntry({ userDataDir, selectedModelId, profile, message, now, fsModule, catalog });
  };
  const commitPromotedRuntime = async () => {
    if (!summarySetupState.promotedRuntimeState) {
      return;
    }
    const { backupDir } = summarySetupState.promotedRuntimeState;
    summarySetupState.promotedRuntimeState = null;
    const rmSync = bindFsMethod(fsModule, 'rmSync');
    const existsSync = bindFsMethod(fsModule, 'existsSync');
    if (rmSync && backupDir && existsSync?.(backupDir)) {
      await runExclusiveMutation(async () => {
        rmSync(backupDir, { recursive: true, force: true });
      });
    }
  };
  const cleanupDownloadedSummaryArtifacts = async ({
    includeModel = !hadValidModelBeforeSetup,
    includeRuntime = !hadValidRuntimeBeforeSetup,
    includePartial = true,
    keepModelPaths = null,
  } = {}) => {
    const rmSync = bindFsMethod(fsModule, 'rmSync');
    const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');
    const renameSync = bindFsMethod(fsModule, 'renameSync');
    const existsSync = bindFsMethod(fsModule, 'existsSync');
    const artifactFiles = artifact ? getSummaryArtifactFilePaths(userDataDir, artifact) : [];
    const artifactPaths = artifactFiles.length > 0
      ? artifactFiles.map((file) => file.filePath).filter(Boolean)
      : (artifact ? [getSummaryArtifactPath(userDataDir, artifact)].filter(Boolean) : []);
    if (includePartial && artifactPaths.length > 0) {
      for (const filePath of artifactPaths) {
        if (unlinkSync) {
          try {
            unlinkSync(`${filePath}.download`);
          } catch (cleanupError) {
            // Best effort cleanup.
          }
          try {
            unlinkSync(`${filePath}.download.meta.json`);
          } catch (cleanupError) {
            // Best effort cleanup.
          }
        }
        const hfDownloadDir = `${filePath}.download.hf-download`;
        if (rmSync && existsSync?.(hfDownloadDir)) {
          try {
            rmSync(hfDownloadDir, { recursive: true, force: true });
          } catch (cleanupError) {
            // Best effort cleanup.
          }
        }
      }
    }
    if (!rmSync) {
      return;
    }
    await runExclusiveMutation(async () => {
      if (!isStore && includeRuntime) {
        if (summarySetupState.promotedRuntimeState) {
          const { targetDir, backupDir, hadBackup } = summarySetupState.promotedRuntimeState;
          summarySetupState.promotedRuntimeState = null;
          if (targetDir) {
            rmSync(targetDir, { recursive: true, force: true });
          }
          if (hadBackup && backupDir && existsSync?.(backupDir) && renameSync) {
            renameSync(backupDir, targetDir);
          } else if (backupDir && existsSync?.(backupDir)) {
            rmSync(backupDir, { recursive: true, force: true });
          }
        } else if (!hadRuntimeFilesBeforeSetup) {
          const cleanupRuntimeDir = getSummaryRuntimeDir(userDataDir, artifact, fsModule, catalog);
          if (cleanupRuntimeDir) {
            rmSync(cleanupRuntimeDir, { recursive: true, force: true });
          }
        }
      }
      if (includeModel) {
        // Remove only this download. The model can also own a legacy runtime.
        for (const filePath of artifactPaths) {
          if (keepModelPaths?.has(filePath)) continue;
          rmSync(filePath, { force: true });
        }
      }
    });
  };
  // The two ways in which the download of the model files ends the setup early. The
  // status promise is handed on in `result`, not awaited.
  const endCancelledDownload = async () => {
    const message = 'Summaries & Chat setup was cancelled. Partial downloads were removed.';
    clearCanceledNewModelEntry(message);
    await cleanupDownloadedSummaryArtifacts({ includeModel: true, keepModelPaths: keptShardPathsOnCancel });
    emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: 'notConfigured', message, modelId: selectedModelId, percent: 0 });
    return { done: true, result: readSetupStatus(request) };
  };
  // `cleanup` is null when nothing on disk changes.
  const endFailedDownload = async (message, cleanup = {}) => {
    updateManifestFeature({
      userDataDir,
      feature: 'summary',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status: 'error',
        modelId: selectedModelId,
        artifactId: artifact.artifactId,
        profile,
        validation: createValidation('error', message, now),
        error: message,
      }),
    });
    if (cleanup) {
      const { includeModel = true, includeRuntime = true, includePartial = true } = cleanup;
      await cleanupDownloadedSummaryArtifacts({
        includeModel,
        includeRuntime: includeRuntime && !hadValidRuntimeBeforeSetup,
        includePartial,
        keepModelPaths: verifiedShardPaths,
      });
    }
    emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'error', message, modelId: selectedModelId });
    return { done: true, result: readSetupStatus(request) };
  };
  return {
    clearCanceledNewModelEntry, commitPromotedRuntime, cleanupDownloadedSummaryArtifacts, endCancelledDownload,
    endFailedDownload,
  };
}

module.exports = { createSummarySetupCleanup };
