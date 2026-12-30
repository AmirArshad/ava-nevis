'use strict';

/**
 * Quit while a recording runs: stop and save first, or carry on when the user cancels.
 */

const { describeStorageFailure } = require('../../renderer/recording-storage-notice-helpers');
const { describeFailureNotice } = require('../../renderer/recording-outcome-helpers');
const { getStorageShortage } = require('./storage-shortage');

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
    getChosenTag,
    notifyWhenAway,
    waitForRecordingStop,
    withinStopLimit,
    promptForForcedQuit,
    persistStoppedRecordingForQuit,
    forceKillRecordingOnShutdown,
    terminateProcessBestEffort,
    settleActiveStartupAsCancelled,
  } = context;

  /** Adds the stopped recording to History once. `stopped` remembers it, so that a failed save can be tried again. */
  async function saveStoppedRecording(stopped, message) {
    const { result } = stopped;
    if (!result?.audioPath || stopped.saved) {
      return;
    }
    // After a time limit the first save can still run. Then this waits for that one.
    if (!stopped.save) {
      stopped.savedTag = getChosenTag(stopped.sessionId);
      stopped.save = persistStoppedRecordingForQuit({ ...result, tag: stopped.savedTag }).finally(() => { stopped.save = null; });
    }
    const meeting = await stopped.save;
    if (stopped.saved) {
      return;
    }
    stopped.saved = true;
    // History can give the file another name. The page finds the recording by that one.
    const audioPath = meeting?.audioPath || result.audioPath;
    markQuitPersistedAudioPath(result.audioPath, { savedTag: stopped.savedTag, audioPath });
    sendToRenderer('recording-saved-during-quit', {
      sessionId: stopped.sessionId,
      audioPath,
      duration: result.duration || 0,
      message,
      ...(stopped.savedTag && { savedTag: stopped.savedTag }),
    });
  }

  async function saveAllBeforeQuit(stopped) {
    await saveStoppedRecording(stopped, 'Recording saved during quit attempt. Open Library to continue.');
    stopped.waitsForOlderSaves = true;
    await Promise.all(recorderState.pendingHistorySaves);
  }

  async function finishQuitAfterRecordingSaved(stopped) {
    await withinStopLimit(saveAllBeforeQuit(stopped), 'Adding a recording to Library is taking longer than expected.');

    // Recording quit previously armed allowImmediateQuit and skipped AI drain.
    // Drain in-flight transcription/summary/GPU work before the final quit pass.
    if (hasInFlightAiWork()) {
      await drainAiWorkBeforeQuit();
    }

    setAllowImmediateQuit(true);
    setIsQuitting(true);
    app.quit();
  }

  /** Tells the renderer that a recording it still shows has ended. A start or stop call that waits has its own answer. */
  function reportEndedRecording({ sessionId, code, message, help, shortage = {} }) {
    if (sessionId === null || recorderState.pythonProcess) {
      return;
    }
    const failure = { sessionId, code, message, ...(help && { help }), ...shortage };
    sendToRenderer('recording-failed', failure);
    notifyWhenAway({ title: 'AvaNevis stopped recording', body: describeStorageFailure(failure) || describeFailureNotice(failure) });
  }

  function reportFailedQuitRecovery(error, stopped, sessionId) {
    console.warn('Post-quit-cancel recording recovery failed:', error.message);
    if (stopped.result?.audioPath) {
      const message = 'The recording has stopped and its audio is kept, but it could not be added to Library. '
        + 'AvaNevis looks for it again when Library loads.';
      sendToRenderer('recording-progress', { message, code: 'RECORDING_HISTORY_SAVE_FAILED' });
      // The page logs `help`, so the reason is not lost.
      reportEndedRecording({ sessionId, code: 'RECORDING_HISTORY_SAVE_FAILED', message, help: error.message });
      return;
    }
    sendToRenderer('recording-progress', {
      message: 'Recording stop did not finish cleanly.',
      code: 'RECORDING_STOP_RECOVERY_FAILED',
    });
    sendToRenderer('recording-warning', {
      type: 'quit_cancel_stop_failed',
      code: 'QUIT_CANCEL_STOP_FAILED',
      message: 'Quit was cancelled, but the recorder had already been told to stop and did not finish saving. Check Library after relaunch, or try Stop again if the recorder is still running.',
      level: 'warning',
    });
    reportEndedRecording({ sessionId, code: 'QUIT_CANCEL_STOP_FAILED', message: error.message, shortage: getStorageShortage(error.result) });
  }

  /** What the question before a forced quit is about. A recorder that is gone neither records nor saves any more. */
  function describeFailedQuit(quitState, { result, saved, waitsForOlderSaves }) {
    if (waitsForOlderSaves || (result?.audioPath && !saved)) return 'unsaved';
    if (result?.code === 'RECORDING_HISTORY_SAVE_FAILED') return 'unsaved';
    const isEndedSaveOpen = recorderState.endedRecordingSave && recorderState.pendingHistorySaves.size > 0;
    if (recorderState.pythonProcess || isEndedSaveOpen) {
      // `quitState` is from before this quit told the recorder to stop.
      const hasStopped = recorderState.stopCommandSent || !recorderState.pythonProcess;
      return quitState === 'recording' && hasStopped ? 'stopping' : quitState;
    }
    return quitState === 'cancelling' ? 'notDiscarded' : 'notSaved';
  }

  async function recoverRecordingAfterQuitCanceled({ outstandingStopPromise, stopped, sessionId, isDiscard }) {
    // Stop was already sent (or the recorder finished while the dialog was open).
    // Do not claim recording continues — await the outstanding stop and persist.
    const work = isDiscard ? 'Still discarding the recording…' : 'Finishing the recording that was already stopping…';
    sendToRenderer('recording-progress', {
      message: stopped.result && !stopped.result.audioPath ? 'Quit cancelled.' : `Quit cancelled. ${work}`,
      code: 'QUIT_CANCELED_STOP_IN_PROGRESS',
    });

    const recoveryWork = (async () => {
      if (stopped.waitsForOlderSaves) {
        // This recording is done. Each older save tells its own end.
        await Promise.allSettled(recorderState.pendingHistorySaves);
        return;
      }
      // It did not stop in time and has not recorded anything, so there is nothing to wait for. The
      // start limit leaves a recorder that is stopping alone, so nothing else would ever end it.
      if (!stopped.result && recorderState.pythonProcess && !recorderState.recordingStartTime) {
        const proc = recorderState.pythonProcess;
        try {
          await terminateProcessBestEffort(proc);
        } catch (error) {
          console.warn('Failed to end a recorder that hung before it recorded:', error?.message || error);
        }
        if (recorderState.pythonProcess === proc) {
          // It cannot be ended. The start still needs its answer, and the app must stay usable.
          settleActiveStartupAsCancelled();
          clearRecordingRuntimeState('recorder that hung before it recorded', { expectedProcess: proc });
          stopped.result = { success: true, cancelled: true };
        }
      }
      // A result that is already here must not be asked for again: the recorder is gone, and only
      // the save to History is left. Else prefer the captured stop promise (it may have settled
      // while the dialog was open), then the live one, then a fresh wait.
      if (!stopped.result) {
        if (outstandingStopPromise) {
          stopped.result = await outstandingStopPromise;
        } else if (recorderState.recordingStopPromise) {
          stopped.result = await recorderState.recordingStopPromise;
        } else if (!recorderState.pythonProcess && recorderState.endedRecordingSave) {
          // It ended by itself while the dialog was open, and that is told with its result.
          await recorderState.endedRecordingSave;
          return;
        } else {
          stopped.result = await waitForRecordingStop({
            forceKillOnTimeout: false,
            timeoutMessage: 'Recorder stop is taking longer than expected after quit was cancelled.',
          });
        }
      }

      if (stopped.result?.audioPath) {
        await saveStoppedRecording(
          stopped,
          'Recording finished and saved after quit was cancelled. Open Library to continue.',
        );
        sendToRenderer('recording-progress', {
          message: 'Recording finished and saved. Open Library to continue.',
          code: 'RECORDING_SAVED_AFTER_QUIT_CANCEL',
        });
        return;
      }

      if (stopped.result?.cancelled) {
        sendToRenderer('recording-progress', {
          message: 'Quit cancelled. No recording was saved.',
          code: 'RECORDING_STOPPED_WITHOUT_AUDIO',
        });
        return;
      }

      // Told already: by the discard itself, or when History refused a recording that had ended by itself.
      if (isDiscard || stopped.result?.code === 'RECORDING_HISTORY_SAVE_FAILED') return;

      const message = 'Recording stop finished but no audio file was found.';
      sendToRenderer('recording-progress', { message, code: 'RECORDING_STOP_NO_AUDIO' });
      reportEndedRecording({
        sessionId,
        code: 'RECORDING_STOP_NO_AUDIO',
        message: stopped.result?.message || message,
        shortage: getStorageShortage(stopped.result),
      });
    })();

    recorderState.quitStopRecoveryPromise = recoveryWork;
    try {
      await recoveryWork;
    } catch (recoverError) {
      // The call of the discard reports its own failure.
      if (!quitForced && !isDiscard) reportFailedQuitRecovery(recoverError, stopped, sessionId);
    } finally {
      if (recorderState.quitStopRecoveryPromise === recoveryWork) {
        recorderState.quitStopRecoveryPromise = null;
      }
    }
  }

  /** Set by "Quit Anyway" in a repeated question: the quit that still waits must not call that off any more. */
  let quitForced = false;
  /** The question of a repeated quit while it is open, so that there is one at a time. */
  let repeatedQuestion = null;

  async function quitWithoutRecorder() {
    quitForced = true;
    if (hasInFlightAiWork()) {
      await drainAiWorkBeforeQuit();
    }
    // The armed before-quit pass re-checks recorder state. Retire the
    // process explicitly so a hung recorder cannot intercept forced quit
    // again and strand the app after the dialog closes.
    forceKillRecordingOnShutdown();
    clearRecordingRuntimeState('forced quit');
    recorderState.pendingHistorySaves.clear();
    setAllowImmediateQuit(true);
    setIsQuitting(true);
    app.quit();
  }

  /** A quit while a kept-open app still waits for a recorder that was told to stop, which can take for ever. */
  async function askAgainWhileStopping(quitState) {
    const recovery = recorderState.quitStopRecoveryPromise;
    setIsQuitting(false);
    const { response } = await promptForForcedQuit(quitState.state === 'cancelling' ? 'cancelling' : 'stopping');
    if (response !== 1) {
      return;
    }
    if (recorderState.quitStopRecoveryPromise === recovery) {
      await quitWithoutRecorder();
      return;
    }
    // The recorder finished while the question was open, and a new recording may run. This is a quit like any other.
    setIsQuitting(true);
    app.quit();
  }

  async function handleQuitDuringRecording(quitState) {
    if (getQuitWorkflowPromise()) {
      if (!recorderState.quitStopRecoveryPromise) {
        return getQuitWorkflowPromise();
      }
      repeatedQuestion ||= askAgainWhileStopping(quitState).finally(() => { repeatedQuestion = null; });
      return repeatedQuestion;
    }

    quitForced = false;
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
      let outstandingStopPromise = recorderState.recordingStopPromise || recorderState.settlingStopPromise
        || recorderState.recordingCancelPromise;
      const stopped = { sessionId: recorderState.activeRecordingSessionId, result: null, saved: false };
      // Only a recording that the renderer shows, and that no stop call of its own is waiting for.
      const sessionId = recorderState.recordingStartTime && !outstandingStopPromise
        ? recorderState.activeRecordingSessionId
        : null;

      try {
        stopped.result = await waitForRecordingStop({
          forceKillOnTimeout: false,
          timeoutMessage: 'Recorder stop is taking longer than expected.',
        });
        // A recorder that answers that it saved nothing is a failed stop too. Without this the app would close without a word.
        if (stopped.result?.success === false && !stopped.result.audioPath) {
          throw Object.assign(new Error(stopped.result.message || 'The recording was not saved.'), { result: stopped.result });
        }

        await finishQuitAfterRecordingSaved(stopped);
        return;
      } catch (error) {
        // waitForRecordingStop always sends stop (or reuses an in-flight stop).
        stopWasAttempted = true;
        outstandingStopPromise = outstandingStopPromise || recorderState.recordingStopPromise;
        // A recorder that ended by itself said why. It cannot be asked again.
        stopped.result ||= error.result || null;

        console.warn('Graceful quit stop failed:', error.message);
        const response = await promptForForcedQuit(
          describeFailedQuit(quitState.state, stopped),
          error,
          stopped.result,
        );

        if (response.response === 1) {
          await quitWithoutRecorder();
          return;
        }

        setIsQuitting(false);

        // F1/F7: stop was already sent (or may have completed while the dialog
        // was open). Never claim "recording continues" in that case.
        if (stopWasAttempted) {
          await recoverRecordingAfterQuitCanceled({
            outstandingStopPromise, stopped, sessionId, isDiscard: quitState.state === 'cancelling',
          });
          if (quitForced) {
            return;
          }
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
