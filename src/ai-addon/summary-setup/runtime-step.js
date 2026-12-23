'use strict';

// Installs the pinned llama.cpp runtime next to the one in use, then swaps them.

const { throwIfAiAddonCanceled, isAiAddonCancelError } = require('../progress-events');
const { getSharedSummaryRuntimeDir } = require('../manifest-store');
const { installSummaryRuntime } = require('../summary-runtime-install');
const { renameWithRetrySync } = require('../../main-process/rename-retry');

// `done` means that the setup ends here. The status promise is handed on in
// `result`, not awaited.
async function installPinnedRuntime({
  request, runtimeEndPercent, summarySetupState, repairingLegacyRuntime, hadValidModelBeforeSetup, endCancelled,
  endFailed, endFailedRepair,
}) {
  const {
    userDataDir, platform, arch, selectedModelId, artifact, fsModule, catalog, emitProgress, downloader, extractor,
    cancelSignal, runExclusiveMutation, distributionMode, resourcesPath,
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
        if (!fsModule.existsSync(target) && fsModule.existsSync(backup)) renameWithRetrySync(backup, target, fsModule);
        fsModule.rmSync(backup, { recursive: true, force: true });
        const hadTarget = fsModule.existsSync(target);
        if (hadTarget) renameWithRetrySync(target, backup, fsModule);
        try {
          renameWithRetrySync(staging, target, fsModule);
        } catch (error) {
          if (hadTarget && fsModule.existsSync(backup)) renameWithRetrySync(backup, target, fsModule);
          throw error;
        }
        summarySetupState.promotedRuntimeState = { targetDir: target, backupDir: backup, hadBackup: hadTarget };
      });
      // Older runtimes are removed by validateSummaryModel, only after this one passes.
    } finally {
      fsModule.rmSync(staging, { recursive: true, force: true });
    }
  } catch (runtimeError) {
    if (isAiAddonCancelError(runtimeError)) return endCancelled();
    if (repairingLegacyRuntime && hadValidModelBeforeSetup) return endFailedRepair(runtimeError.message);
    return endFailed(runtimeError.message || 'Local summary runtime setup failed.');
  }
  return { done: false };
}

module.exports = { installPinnedRuntime };
