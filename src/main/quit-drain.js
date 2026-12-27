'use strict';

/**
 * What local AI work, export, cache clean-up or change of the recordings is still running, the quit flags, and the drain before quit.
 */

const {
  getActiveWallClockComputeJob,
  shouldSkipQuitComputeDrain,
  terminateNonAbortableQuitComputeJobs,
} = require('../main-process-helpers');

function createQuitDrain(context) {
  const {
    appState,
    summaryProcessSlot,
    aiComputeActionQueue,
    gpuResourceActionQueue,
    sendToRenderer,
    audioImportService,
    storageExportService,
    libraryActions,
    libraryChanges = null,
    onQuitCancelled,
  } = context;

  function hasInFlightAiWork() {
    return (libraryActions && libraryActions.hasActive()) || (storageExportService && storageExportService.hasActiveWork()) || (audioImportService && audioImportService.hasActive()) || (appState.aiAddonIpc ? appState.aiAddonIpc.hasInFlightAiAddonSetup() : false)
      || (appState.summaryService ? appState.summaryService.hasActiveSummaryGeneration() : false)
      || (appState.historyQaService ? appState.historyQaService.hasLoadedOrActiveWork() : false)
      || summaryProcessSlot.hasOutstandingProcess()
      || aiComputeActionQueue.hasPendingWork()
      || gpuResourceActionQueue.hasPendingWork()
      || (appState.gpuRuntimeService ? appState.gpuRuntimeService.hasInFlightGpuRuntimeAction() : false);
  }

  /** Also a change that is being saved. It is so short that no question about running work is worth it. */
  function hasWorkBeforeQuit() {
    return hasInFlightAiWork() || Boolean(libraryChanges && libraryChanges.hasActive());
  }

  function consumeAllowImmediateQuit() {
    if (!appState.allowImmediateQuit) {
      return false;
    }
    appState.allowImmediateQuit = false;
    return true;
  }

  function isQuitCommitted() {
    return appState.quitCommitted;
  }

  function markQuitCommitted() {
    appState.quitCommitted = true;
  }

  function clearQuitCommitted() {
    const wasQuitting = appState.quitCommitted;
    appState.quitCommitted = false;
    appState.pendingUpdateInstall = false;
    if (appState.updaterService && typeof appState.updaterService.cancelPendingInstall === 'function') {
      appState.updaterService.cancelPendingInstall();
    }
    // Work that had its turn during the quit was passed over.
    if (wasQuitting) onQuitCancelled?.();
  }

  function abortInFlightAiSetup() {
    if (appState.aiAddonIpc) {
      appState.aiAddonIpc.abortInFlightAiSetup();
    }
  }

  function abortInFlightAiWork() {
    abortInFlightAiSetup();
    if (appState.summaryService) {
      appState.summaryService.abortActiveSummaryForQuit('Summary generation was cancelled because the app is quitting.');
    }
    if (appState.historyQaService) {
      appState.historyQaService.cancelActiveQuestion('Local Q&A was cancelled because the app is quitting.');
    }
  }

  function getProtectedQuitProcess() {
    if (!appState.summaryService || appState.summaryService.getActiveSummaryPhase() !== 'metadata') {
      return null;
    }
    return appState.summaryService.getActiveSummaryProcess();
  }

  async function drainAiWorkBeforeQuit() {
    markQuitCommitted();
    // The export and the import stop at once. They are waited for below, within the time limit.
    const storageStopped = storageExportService ? storageExportService.stopForQuit() : null;
    const importSaving = Boolean(audioImportService?.isSaving?.());
    const importStopped = audioImportService ? audioImportService.drain() : null;
    const busyTranscriptionCount = appState.transcriptionService
      && typeof appState.transcriptionService.getBusyTranscriptionJobCount === 'function'
      ? appState.transcriptionService.getBusyTranscriptionJobCount()
      : 0;
    const quitPendingDetail = busyTranscriptionCount > 0
      ? `${busyTranscriptionCount} recording${busyTranscriptionCount === 1 ? '' : 's'} will finish transcribing next time you open AvaNevis.`
      : null;

    sendToRenderer('app-quit-progress', {
      message: quitPendingDetail
        || 'Stopping work in progress before quit…',
      code: 'QUIT_DRAIN_AI',
      pendingTranscriptionCount: busyTranscriptionCount,
    });

    const metadataPhaseActive = appState.summaryService
      && appState.summaryService.getActiveSummaryPhase() === 'metadata';
    const gpuRuntimeBusy = appState.gpuRuntimeService
      && appState.gpuRuntimeService.hasInFlightGpuRuntimeAction();
    const activeComputeJob = getActiveWallClockComputeJob();
    const skipComputeDrain = shouldSkipQuitComputeDrain(activeComputeJob);

    abortInFlightAiSetup();
    if (appState.summaryService) {
      appState.summaryService.abortActiveSummaryForQuit('Summary generation was cancelled because the app is quitting.');
    }

    if (skipComputeDrain) {
      console.warn(
        `Quit drain terminating non-abortable compute job: ${activeComputeJob?.label || 'unknown'}`,
      );
      sendToRenderer('app-quit-progress', {
        message: quitPendingDetail
          || 'Stopping local transcription before quit. Unfinished recordings stay pending for next launch.',
        code: 'QUIT_DRAIN_SKIP_TRANSCRIPTION',
        pendingTranscriptionCount: busyTranscriptionCount,
      });
      // F4: actually kill — skipping the wait without terminate left hasPendingWork()
      // true and the armed pass re-drained forever.
      await terminateNonAbortableQuitComputeJobs();
    }

    // Metadata writes, an import that is being saved and GPU pip installs need longer than cancelable compute jobs.
    const drainTimeoutMs = metadataPhaseActive || importSaving || gpuRuntimeBusy ? 90000 : 30000;
    try {
      const drains = [];
      if (appState.historyQaService) {
        drains.push(appState.historyQaService.abortActiveAndUnloadForQuit());
      }
      if (!skipComputeDrain) {
        drains.push(aiComputeActionQueue.drain());
      }
      if (appState.aiAddonIpc) {
        drains.push(appState.aiAddonIpc.aiAddonActionQueue.drain());
      }
      if (appState.gpuRuntimeService) {
        drains.push(appState.gpuRuntimeService.waitForGpuRuntimeIdle());
      }
      if (storageStopped) {
        drains.push(storageStopped);
      }
      if (importStopped) {
        drains.push(importStopped);
      }
      if (libraryActions) {
        // A delete or a restore is not stopped half way. One that takes too long is settled by the next scan.
        drains.push(libraryActions.whenSettled());
      }
      if (libraryChanges) {
        drains.push(libraryChanges.whenSaved());
      }
      drains.push(gpuResourceActionQueue.drain());
      if (drains.length === 0) {
        return;
      }
      await Promise.race([
        Promise.all(drains).then(() => summaryProcessSlot.ensureExited()),
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('Timed out waiting for work in progress to finish.')), drainTimeoutMs);
        }),
      ]);
    } catch (error) {
      console.warn('Quit drain did not finish cleanly:', error.message);
      // Only mark repair when we are about to force-kill an in-flight GPU action.
      // (Armed pass falls through to force-quit, which also writes the marker.)
      if (gpuRuntimeBusy && appState.gpuRuntimeService && appState.gpuRuntimeService.hasInFlightGpuRuntimeAction()) {
        appState.gpuRuntimeService.markGpuRepairRecommendedAfterQuitKill(
          'GPU runtime setup was interrupted because the app quit.',
        );
      }
    }
  }

  return {
    hasInFlightAiWork,
    hasWorkBeforeQuit,
    consumeAllowImmediateQuit,
    isQuitCommitted,
    markQuitCommitted,
    clearQuitCommitted,
    abortInFlightAiWork,
    getProtectedQuitProcess,
    drainAiWorkBeforeQuit,
  };
}

module.exports = { createQuitDrain };
