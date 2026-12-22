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
  } = context;

  /** The close and error handlers of one start attempt. */
  function createExitHandlers({
    startAttempt, sessionId, settleStartupFailure, sendStructuredWarning, failActiveRecording,
  }) {
    const handleProcessClosed = (code) => {
      clearTimeout(startAttempt.timeoutHandle);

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
        // Fire-and-forget: unref the timeout so a hung list cannot pin quit.
        void discoverInterruptedCaptures({ unrefTimeout: true }).catch((error) => {
          console.warn(
            'Post-exit capture discovery failed:',
            error?.message || error,
          );
        });
      }

      if (closeAction.type === 'unexpected_exit_recovered' && closeAction.recoveredStopResult?.audioPath) {
        const recovered = closeAction.recoveredStopResult;
        // Do not mark quitPersistedAudioPaths here — no stop IPC is waiting
        // to consume the flag (that Set is only for quit-cancel ↔ stop races).
        Promise.resolve()
          .then(() => persistRecoveredRecordingAfterUnexpectedExit(recovered))
          .then(() => {
            sendToRenderer('recording-saved-during-quit', {
              audioPath: recovered.audioPath,
              duration: recovered.duration || 0,
              message: 'Recorder exited unexpectedly, but the recording file was recovered. Open History to continue.',
            });
            if (closeAction.warning) {
              sendStructuredWarning(closeAction.warning, closeAction.warning.level || 'warning');
            }
          })
          .catch((persistError) => {
            console.warn('Failed to persist recovered recording after unexpected exit:', persistError.message);
            failActiveRecording({
              type: 'recorder_exited',
              code: 'RECORDER_EXITED',
              level: 'error',
              message: recovered.message
                || 'Recorder exited unexpectedly after startup.',
              help: 'A recording file may still exist on disk. Open History or scan recordings after relaunch.',
            });
          });
        startAttempt.startupSettled = true;
        return;
      }

      if (closeAction.warning) {
        failActiveRecording(closeAction.warning);
        startAttempt.startupSettled = true;
        return;
      }

      if (closeAction.errorMessage) {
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

      clearTimeout(startAttempt.timeoutHandle);

      if (recorderState.recordingStopPromise) {
        return;
      }

      const wasRecording = startAttempt.recordingStarted;
      startAttempt.recordingStarted = false;
      clearRecordingRuntimeState(spawnError?.message || 'recorder process error', {
        expectedProcess: startAttempt.proc,
        expectedSessionId: sessionId,
      });

      if (wasRecording) {
        failActiveRecording({
          type: 'recorder_error',
          code: 'RECORDER_PROCESS_ERROR',
          message: spawnError?.message || 'Recorder process failed.',
        });
        return;
      }

      settleStartupFailure(spawnError?.message || 'Recorder process failed to start.');
    };

    return { handleProcessClosed, handleProcessError };
  }

  return { createExitHandlers };
}

module.exports = { createStartExit };
