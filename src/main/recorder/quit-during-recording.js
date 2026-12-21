'use strict';

/**
 * Quit while a recording runs: stop and save first, or carry on when the user cancels.
 */

function createQuitDuringRecording(context) {
  const {
    app,
    sendToRenderer,
    setIsQuitting,
    getAllowImmediateQuit,
    setAllowImmediateQuit,
    getQuitWorkflowPromise,
    setQuitWorkflowPromise,
    hasInFlightAiWork,
    drainAiWorkBeforeQuit,
    clearQuitCommitted,
    recorderState,
    clearRecordingRuntimeState,
    markQuitPersistedAudioPath,
    waitForRecordingStop,
    promptForForcedQuit,
    persistStoppedRecordingForQuit,
    forceKillRecordingOnShutdown,
  } = context;

  async function finishQuitAfterRecordingSaved(result) {
    if (result?.audioPath) {
      await persistStoppedRecordingForQuit(result);
      markQuitPersistedAudioPath(result.audioPath);
      sendToRenderer('recording-saved-during-quit', {
        audioPath: result.audioPath,
        duration: result.duration || 0,
        message: 'Recording saved during quit attempt. Open History to continue.',
      });
    }

    // Recording quit previously armed allowImmediateQuit and skipped AI drain.
    // Drain in-flight transcription/summary/GPU work before the final quit pass.
    if (hasInFlightAiWork()) {
      await drainAiWorkBeforeQuit();
    }

    setAllowImmediateQuit(true);
    setIsQuitting(true);
    app.quit();
  }

  async function recoverRecordingAfterQuitCanceled(outstandingStopPromise = null) {
    // Stop was already sent (or the recorder finished while the dialog was open).
    // Do not claim recording continues — await the outstanding stop and persist.
    sendToRenderer('recording-progress', {
      message: 'Quit cancelled. Finishing the recording that was already stopping…',
      code: 'QUIT_CANCELED_STOP_IN_PROGRESS',
    });

    const recoveryWork = (async () => {
      // Prefer a captured stop promise (may already be settled if the recorder
      // finished while the forced-quit dialog was open). Fall back to the live
      // promise, then to a fresh wait only if stop was never attached.
      let result;
      if (outstandingStopPromise) {
        result = await outstandingStopPromise;
      } else if (recorderState.recordingStopPromise) {
        result = await recorderState.recordingStopPromise;
      } else {
        result = await waitForRecordingStop({
          forceKillOnTimeout: false,
          timeoutMessage: 'Recorder stop is taking longer than expected after quit was cancelled.',
        });
      }

      if (result?.audioPath) {
        await persistStoppedRecordingForQuit(result);
        markQuitPersistedAudioPath(result.audioPath);
        sendToRenderer('recording-saved-during-quit', {
          audioPath: result.audioPath,
          duration: result.duration || 0,
          message: 'Recording finished and saved after quit was cancelled. Open History to continue.',
        });
        sendToRenderer('recording-progress', {
          message: 'Recording finished and saved. Open History to continue.',
          code: 'RECORDING_SAVED_AFTER_QUIT_CANCEL',
        });
        return;
      }

      sendToRenderer('recording-progress', {
        message: 'Recording stop finished but no audio file was found.',
        code: 'RECORDING_STOP_NO_AUDIO',
      });
    })();

    recorderState.quitStopRecoveryPromise = recoveryWork;
    try {
      await recoveryWork;
    } catch (recoverError) {
      console.warn('Post-quit-cancel recording recovery failed:', recoverError.message);
      sendToRenderer('recording-progress', {
        message: `Recording stop did not finish cleanly: ${recoverError.message}`,
        code: 'RECORDING_STOP_RECOVERY_FAILED',
      });
      sendToRenderer('recording-warning', {
        type: 'quit_cancel_stop_failed',
        code: 'QUIT_CANCEL_STOP_FAILED',
        message: 'Quit was cancelled, but the recorder had already been told to stop and did not finish saving. Check History after relaunch, or try Stop again if the recorder is still running.',
        level: 'warning',
      });
    } finally {
      if (recorderState.quitStopRecoveryPromise === recoveryWork) {
        recorderState.quitStopRecoveryPromise = null;
      }
    }
  }

  async function handleQuitDuringRecording(quitState) {
    if (getQuitWorkflowPromise()) {
      return getQuitWorkflowPromise();
    }

    setIsQuitting(false);

    setQuitWorkflowPromise((async () => {
      // Close renderer recording admission for the whole async recording-quit
      // path: this flow otherwise emits only recording-progress, never
      // app-quit-progress, leaving shortcuts/mouse Start admitted.
      sendToRenderer('app-quit-progress', {
        message: quitState.progressMessage || 'Stopping the recorder before quitting…',
        code: 'QUIT_RECORDING',
      });
      if (quitState.progressMessage) {
        sendToRenderer('recording-progress', quitState.progressMessage);
      }

      // Captured across the dialog so F7 still recovers if closeHandler clears
      // stopCommandSent / recordingStopPromise while the dialog is open.
      let stopWasAttempted = Boolean(recorderState.stopCommandSent || recorderState.recordingStopPromise);
      let outstandingStopPromise = recorderState.recordingStopPromise;

      try {
        const result = await waitForRecordingStop({
          forceKillOnTimeout: false,
          timeoutMessage: 'Recorder stop is taking longer than expected.',
        });

        await finishQuitAfterRecordingSaved(result);
        return;
      } catch (error) {
        // waitForRecordingStop always sends stop (or reuses an in-flight stop).
        stopWasAttempted = true;
        outstandingStopPromise = outstandingStopPromise || recorderState.recordingStopPromise;

        console.warn('Graceful quit stop failed:', error.message);
        const response = await promptForForcedQuit(quitState.state, error);

        if (response.response === 1) {
          if (hasInFlightAiWork()) {
            await drainAiWorkBeforeQuit();
          }
          // The armed before-quit pass re-checks recorder state. Retire the
          // process explicitly so a hung recorder cannot intercept forced quit
          // again and strand the app after the dialog closes.
          forceKillRecordingOnShutdown();
          clearRecordingRuntimeState('forced quit');
          setAllowImmediateQuit(true);
          setIsQuitting(true);
          app.quit();
          return;
        }

        setIsQuitting(false);

        // F1/F7: stop was already sent (or may have completed while the dialog
        // was open). Never claim "recording continues" in that case.
        if (stopWasAttempted) {
          await recoverRecordingAfterQuitCanceled(outstandingStopPromise);
          clearQuitCommitted();
          sendToRenderer('app-quit-progress', { code: 'QUIT_CANCELLED', message: '' });
          return;
        }

        clearQuitCommitted();
        sendToRenderer('app-quit-progress', { code: 'QUIT_CANCELLED', message: '' });
        const canceledMessage = quitState.state === 'stopping'
          ? 'Quit cancelled. Saving continues.'
          : 'Quit cancelled. Recording continues.';
        sendToRenderer('recording-progress', canceledMessage);
      }
    })());

    try {
      await getQuitWorkflowPromise();
    } finally {
      if (!getAllowImmediateQuit()) {
        setQuitWorkflowPromise(null);
      }
    }
  }

  return { handleQuitDuringRecording };
}

module.exports = { createQuitDuringRecording };
