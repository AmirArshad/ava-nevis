'use strict';

/**
 * Handles the end of a recorder that start-recording spawned: its exit and its process errors,
 * before and after it became ready.
 */

const { getRecorderCloseAction } = require('../../main-process-helpers');

function createStartExit(context) {
  const {
    sendToRenderer,
    recorderState,
    discoverInterruptedCaptures,
    clearRecordingRuntimeState,
    persistRecoveredRecordingAfterUnexpectedExit,
    notifyWhenAway,
    findStorageShortage,
  } = context;

  /** The recorder has closed and freed its session lock, so audio that it did not save can be offered now. */
  function lookForUnsavedAudio() {
    // Fire-and-forget: unref the timeout so a hung list cannot pin quit.
    void discoverInterruptedCaptures({ unrefTimeout: true }).catch((error) => {
      console.warn('Post-exit capture discovery failed:', error?.message || error);
    });
  }

  /** The close and error handlers of one start attempt. */
  function createExitHandlers({
    startAttempt, sessionId, settleStartupFailure, settleStartupStopped, sendStructuredWarning, failActiveRecording,
  }) {
    const handleProcessClosed = (code) => {
      clearTimeout(startAttempt.timeoutHandle);
      clearTimeout(startAttempt.countdownHandle);

      // Stale close from an older child must not clear a newer session.
      if (recorderState.pythonProcess && recorderState.pythonProcess !== startAttempt.proc) {
        return;
      }
      if (recorderState.activeRecordingSessionId != null && recorderState.activeRecordingSessionId !== sessionId) {
        return;
      }

      const recoveredStopResult = recorderState.lastLiveRecorderResult;
      const closeAction = getRecorderCloseAction({
        recordingStarted: startAttempt.recordingStarted,
        stopInProgress: Boolean(recorderState.recordingStopPromise || recorderState.recordingCancelPromise),
        startupSettled: startAttempt.startupSettled,
        startupFailureMessage: startAttempt.startupFailureMessage,
        progressStage: startAttempt.progressStage,
        exitCode: code,
        suppressUnexpectedExitWarning: recorderState.suppressUnexpectedExitAfterStopTimeout,
        recoveredStopResult,
      });

      if (closeAction.type === 'stop_in_progress') {
        // A cancel answers a start that was not ready yet. A stop leaves that to this handler.
        if (recorderState.recordingStopPromise) {
          settleStartupStopped();
          if (startAttempt.recordingStarted && !(recoveredStopResult?.success && recoveredStopResult.audioPath)) {
            lookForUnsavedAudio();
          }
        }
        return;
      }

      const clearOpts = {
        expectedProcess: startAttempt.proc,
        expectedSessionId: sessionId,
      };

      if (closeAction.type === 'startup_already_settled') {
        clearRecordingRuntimeState('recording startup already settled', clearOpts);
        return;
      }

      if (closeAction.type === 'unexpected_exit_suppressed') {
        clearRecordingRuntimeState('recorder stop timeout force-kill', clearOpts);
        startAttempt.recordingStarted = false;
        startAttempt.startupSettled = true;
        return;
      }

      clearRecordingRuntimeState(
        closeAction.type === 'unexpected_exit'
          || closeAction.type === 'unexpected_exit_recovered'
          ? 'recorder exited unexpectedly'
          : 'recording failed',
        clearOpts,
      );
      startAttempt.recordingStarted = false;

      if (
        closeAction.type === 'unexpected_exit'
        || closeAction.type === 'unexpected_exit_recovered'
      ) {
        // A crash mid-session may leave a recoverable .capture — rediscover.
        lookForUnsavedAudio();
      }

      if (closeAction.type === 'unexpected_exit_recovered' && closeAction.recoveredStopResult?.audioPath) {
        const recovered = closeAction.recoveredStopResult;
        const endedEarly = Boolean(recovered.endReason);
        const message = endedEarly
          ? 'Desktop audio was lost, so the recording ended early. It was saved to History.'
          : 'Recorder exited unexpectedly, but the recording file was recovered. Open History to continue.';
        // Do not mark quitPersistedAudioPaths here — no stop IPC is waiting
        // to consume the flag (that Set is only for quit-cancel ↔ stop races).
        // A stop that comes from now on has no recorder to ask. It gets the result of this, until the next recording starts.
        const save = Promise.resolve()
          .then(() => persistRecoveredRecordingAfterUnexpectedExit(recovered))
          .then(() => {
            sendToRenderer('recording-saved-during-quit', {
              sessionId,
              audioPath: recovered.audioPath,
              duration: recovered.duration || 0,
              message,
              alert: true,
            });
            notifyWhenAway({ title: endedEarly ? 'Recording ended early' : 'AvaNevis stopped recording', body: message });
            if (closeAction.warning && !endedEarly) {
              sendStructuredWarning(closeAction.warning, closeAction.warning.level || 'warning');
            }
            return { success: true, alreadyPersistedForQuit: true };
          })
          .catch((persistError) => {
            console.warn('Failed to persist recovered recording after unexpected exit:', persistError.message);
            const code = 'RECORDING_HISTORY_SAVE_FAILED';
            const ending = endedEarly ? 'Desktop audio was lost and the recording ended early.' : 'The recording has ended.';
            const refusal = `${ending} Its audio is kept, but it could not be added to History.`;
            // The recorder's own reason, when it had one, goes in the log.
            const reason = recovered.success === false && recovered.message ? `${recovered.message} ` : '';
            failActiveRecording({ code, message: refusal, help: `${reason}AvaNevis looks for it again when History loads.` });
            return { success: false, code, message: refusal };
          });
        recorderState.endedRecordingSave = save;
        // A quit waits for this one, but not for what comes after it.
        recorderState.pendingEndedSave = save;
        void save.then(() => {
          if (recorderState.pendingEndedSave === save) recorderState.pendingEndedSave = null;
        });
        startAttempt.startupSettled = true;
        return;
      }

      if (closeAction.warning) {
        const { code: failureCode, message } = closeAction.warning;
        // The page ignores a failure that arrives after Stop was pressed. That stop gets the failure
        // from here instead, until the next recording starts.
        recorderState.endedRecordingSave = findStorageShortage(startAttempt.captureDir).then((shortage) => {
          failActiveRecording(closeAction.warning, shortage);
          return { success: false, code: failureCode, message, ...shortage };
        });
        startAttempt.startupSettled = true;
        return;
      }

      if (closeAction.errorMessage) {
        if (!startAttempt.startupFailureMessage) startAttempt.startupFailureReason = 'RECORDER_EXITED';
        settleStartupFailure(closeAction.errorMessage);
      }
    };

    const handleProcessError = (spawnError) => {
      if (startAttempt.proc !== recorderState.pythonProcess) {
        return;
      }
      if (recorderState.activeRecordingSessionId != null && recorderState.activeRecordingSessionId !== sessionId) {
        return;
      }

      // Node also reports a signal that failed. That recorder may still run, so only its close ends it.
      if (startAttempt.proc.pid) {
        console.warn('The recorder process reported an error:', spawnError?.message || spawnError);
        return;
      }

      startAttempt.startupFailureReason = 'RECORDER_NOT_STARTED';
      settleStartupFailure(spawnError?.message || 'Recorder process failed to start.');
    };

    return { handleProcessClosed, handleProcessError };
  }

  return { createExitHandlers };
}

module.exports = { createStartExit };
