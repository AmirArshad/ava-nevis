'use strict';

/**
 * The three clean-ups that run once after start-up, in the GPU resource queue and only
 * while no local AI work and no recording is active.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

function createStartupCleanup(context) {
  const {
    app,
    appState,
    summaryProcessSlot,
    aiComputeActionQueue,
    gpuResourceActionQueue,
    isQuitCommitted,
    audioImportService,
  } = context;

  function isLocalAiActivityBlockingCleanup() {
    const transcriptionBusy = Boolean(appState.transcriptionService && (
      (typeof appState.transcriptionService.getBusyTranscriptionJobCount === 'function'
        && appState.transcriptionService.getBusyTranscriptionJobCount() > 0)
      || (typeof appState.transcriptionService.hasActiveDownloadsOrSetup === 'function'
        && appState.transcriptionService.hasActiveDownloadsOrSetup())
    ));
    return transcriptionBusy
      || (audioImportService && audioImportService.hasActive())
      || (appState.aiAddonIpc ? appState.aiAddonIpc.hasInFlightAiAddonSetup() : false)
      || (appState.summaryService ? appState.summaryService.hasActiveSummaryGeneration() : false)
      || (appState.historyQaService ? appState.historyQaService.hasLoadedOrActiveWork() : false)
      || summaryProcessSlot.hasOutstandingProcess()
      || aiComputeActionQueue.hasPendingWork()
      || (appState.gpuRuntimeService ? appState.gpuRuntimeService.hasInFlightGpuRuntimeAction() : false);
  }

  function isRecorderActiveForCleanup() {
    const recorderState = appState.recorderService && typeof appState.recorderService.getQuitInterceptInputs === 'function'
      ? appState.recorderService.getQuitInterceptInputs()
      : null;
    return Boolean(recorderState && (
      recorderState.hasRecordingProcess || recorderState.stopInProgress || recorderState.cancelInProgress
    ));
  }

  // H-4: remove the orphaned managed Whisper CUDA 12 runtime (userData) and the
  // macOS MLX Whisper cache. Runs once per start inside the GPU resource queue,
  // so no model process, GPU runtime action or setup can run at the same time,
  // and the quit drain waits for it. Faster-whisper folders in the shared
  // Hugging Face cache are only listed in Settings > Storage.
  function scheduleRetiredWhisperCleanup() {
    if (isQuitCommitted()) return;
    const canContinueCleanup = () => !isQuitCommitted()
      && !isLocalAiActivityBlockingCleanup()
      && !isRecorderActiveForCleanup();
    void gpuResourceActionQueue.enqueue(async () => {
      if (!canContinueCleanup()) {
        console.log('Retired Whisper cleanup skipped: local AI work or recording is active or the app is quitting. It runs again next start.');
        return;
      }
      const { cleanupRetiredWhisperArtifacts } = require('../main-process/retired-whisper-cleanup');
      const report = await cleanupRetiredWhisperArtifacts({
        userDataDir: app.getPath('userData'),
        homeDir: os.homedir(),
        platform: process.platform,
        shouldContinue: canContinueCleanup,
      });
      if (report.removed.length || report.refused.length || report.errors.length || report.stopped) {
        console.log('Retired Whisper cleanup:', JSON.stringify(report));
      }
    }).catch((error) => {
      console.warn('Retired Whisper cleanup failed:', error?.message || error);
    });
  }

  // H-7: remove leftovers of the retired Linux managed CUDA 12 runtime
  // (userData/ai-addons/cuda). The tree itself stays while a legacy CUDA 12
  // Summaries & Chat runtime still needs it (until Repair). Same queue and
  // guards as the Whisper cleanup above.
  function scheduleRetiredLinuxCudaCleanup() {
    if (process.platform !== 'linux' || isQuitCommitted()) return;
    const canContinueCleanup = () => !isQuitCommitted()
      && !isLocalAiActivityBlockingCleanup()
      && !isRecorderActiveForCleanup();
    void gpuResourceActionQueue.enqueue(async () => {
      if (!canContinueCleanup()) {
        console.log('Retired Linux CUDA cleanup skipped: local AI work or recording is active or the app is quitting. It runs again next start.');
        return;
      }
      const { cleanupRetiredLinuxCudaArtifacts } = require('../main-process/retired-linux-cuda-cleanup');
      const report = await cleanupRetiredLinuxCudaArtifacts({
        userDataDir: app.getPath('userData'),
        platform: process.platform,
        shouldContinue: canContinueCleanup,
      });
      if (report.removed.length || report.refused.length || report.errors.length || report.stopped) {
        appState.gpuRuntimeService?.invalidateCachedCudaStatus();
        console.log('Retired Linux CUDA cleanup:', JSON.stringify(report));
      }
    }).catch((error) => {
      console.warn('Retired Linux CUDA cleanup failed:', error?.message || error);
    });
  }

  // Put back a Parakeet, Qwen3-ASR or TinyASR folder that a setup the app quit out of left
  // under its backup name, and remove stale backups and staging trees. Same queue,
  // guards and path jail as the two cleanups above; what a setup that is still in
  // flight in this process owns is kept.
  function scheduleStaleParakeetStagingCleanup() {
    if (isQuitCommitted()) return;
    const canContinueCleanup = () => !isQuitCommitted()
      && !isLocalAiActivityBlockingCleanup()
      && !isRecorderActiveForCleanup();
    void gpuResourceActionQueue.enqueue(async () => {
      if (!canContinueCleanup()) {
        console.log('Speech engine setup cleanup skipped: local AI work or recording is active or the app is quitting. It runs again next start.');
        return;
      }
      const { cleanupEngineSetupLeftovers } = require('./transcription/engine-setup-leftovers');
      const report = await cleanupEngineSetupLeftovers({
        userDataDir: app.getPath('userData'),
        activeOperationIds: () => (appState.transcriptionService
          && typeof appState.transcriptionService.getActiveDownloadsSnapshot === 'function'
          ? appState.transcriptionService.getActiveDownloadsSnapshot()
          : []),
        platform: process.platform,
        shouldContinue: canContinueCleanup,
      });
      if (report.restored.length) {
        require('./parakeet-setup').invalidateStatusCache();
      }
      if (report.restored.length || report.removed.length || report.refused.length || report.errors.length || report.stopped) {
        console.log('Speech engine setup cleanup:', JSON.stringify(report));
      }
      await require('./parakeet/start-copy').cleanStartCopyLeftovers({ userDataDir: app.getPath('userData') });
      const { cleanUpDownloadParts } = require('../main-process/download-parts-cleanup');
      const parts = await cleanUpDownloadParts({ userDataDir: app.getPath('userData'), shouldContinue: canContinueCleanup });
      if (parts.length) console.log(`Removed ${parts.length} unfinished downloads that are no longer needed.`);
      // Up to v0.5.4, a forced quit could write this file. Nothing reads it any more.
      const oldNote = path.join(app.getPath('userData'), 'gpu-runtime-repair-recommended.json');
      await fs.promises.rm(oldNote, { force: true }).catch((error) => {
        console.warn('Could not remove the old GPU repair note:', error?.message || error);
      });
    }).catch((error) => {
      console.warn('Speech engine setup cleanup failed:', error?.message || error);
    });
  }

  return {
    scheduleRetiredWhisperCleanup,
    scheduleRetiredLinuxCudaCleanup,
    scheduleStaleParakeetStagingCleanup,
    isRecorderActiveForCleanup,
  };
}

module.exports = { createStartupCleanup };
