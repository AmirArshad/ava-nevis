'use strict';

/**
 * Sends stop or cancel to the recorder, first command wins, and waits for its result
 * with a limit.
 */

const {
  getRecorderResultAudioPath,
  resolveStopTimeoutAction,
  appendCappedSpawnLogBuffer,
  SPAWN_JSON_RESULT_BUFFER_MAX_CHARS,
} = require('../../main-process-helpers');

function createStopCancel(context) {
  const {
    getRecordingStopTimeoutMs,
    monotonicNow,
    recordingCancelSettleGraceMs,
    terminateProcessBestEffort,
    recorderState,
    publishCaptureState,
    getCaptureState,
    clearRecordingRuntimeState,
    resetStopWorkflowState,
    settleActiveStartupAsCancelled,
    parseRecordingStopResultFromStdout,
    rememberCapturedChoice,
    addStorageShortage,
  } = context;

  /** The recorder is gone, but the look at the disk can take 2 seconds: until then a quit and a second Stop wait for it. */
  function keepUntilSettled(stopPromise) {
    recorderState.settlingStopPromise = stopPromise;
    const forget = () => {
      if (recorderState.settlingStopPromise === stopPromise) recorderState.settlingStopPromise = null;
    };
    stopPromise.then(forget, forget);
  }

  function stopRecordingProcess() {
    if (recorderState.recordingCancelPromise || recorderState.cancelCommandSent) {
      return recorderState.recordingCancelPromise || Promise.resolve({ success: true, cancelled: true });
    }

    if (!recorderState.pythonProcess) {
      return recorderState.settlingStopPromise || recorderState.endedRecordingSave || Promise.resolve({ success: true });
    }

    if (recorderState.recordingStopPromise) {
      return recorderState.recordingStopPromise;
    }

    const currentProcess = recorderState.pythonProcess;
    let selectionSnapshot = recorderState.activeCaptureTranscriptionRequest;
    const audioOnlySnapshot = recorderState.activeCaptureAudioOnly;
    const captureDir = recorderState.activeCaptureDir;
    // Before the recording has started nothing was kept, so nothing can fail to save.
    const nothingRecorded = !recorderState.recordingStartTime;

    let sendFailed = false;
    const stopPromise = new Promise((resolve, reject) => {
      let stdoutData = '';
      let stderrData = '';
      let settled = false;

      const stdoutHandler = (data) => {
        stdoutData = appendCappedSpawnLogBuffer(stdoutData, data, SPAWN_JSON_RESULT_BUFFER_MAX_CHARS);
      };

      const stderrHandler = (data) => {
        const output = data.toString();
        stderrData = appendCappedSpawnLogBuffer(stderrData, output);
        console.log(`Python status: ${output}`);
      };

      const cleanupListeners = () => {
        currentProcess.stdout.removeListener('data', stdoutHandler);
        currentProcess.stderr.removeListener('data', stderrHandler);
        currentProcess.removeListener('close', closeHandler);
      };

      const finalizeState = () => {
        selectionSnapshot = recorderState.activeCaptureTranscriptionRequest || selectionSnapshot;
        if (recorderState.pythonProcess === currentProcess) {
          clearRecordingRuntimeState('recording completed', {
            expectedProcess: currentProcess,
          });
          return;
        }
        // Stale stop close after a newer session replaced pythonProcess — do not
        // wipe the new session's stop/cancel flags.
      };

      const closeHandler = (code) => {
        if (settled) {
          return;
        }

        settled = true;
        cleanupListeners();
        const liveResult = recorderState.pythonProcess === currentProcess ? recorderState.lastLiveRecorderResult : null;
        finalizeState();
        keepUntilSettled(stopPromise);

        /** A recorder that ended without a word. The error stays one, so that a quit still asks before it closes. */
        const withShortage = async (error) => {
          const result = await addStorageShortage({ success: false, code: 'RECORDER_EXITED', message: error.message }, captureDir);
          return result.storageFull ? Object.assign(error, { result }) : error;
        };

        const failStop = async (error) => {
          // The recorder may have ended by itself and sent its failure before this stop.
          const failure = liveResult?.success === false ? await addStorageShortage(liveResult, captureDir) : null;
          if (failure?.storageFull) resolve(failure);
          else if (failure?.message) reject(Object.assign(new Error(failure.message), { result: failure }));
          else reject(liveResult ? error : await withShortage(error));
        };

        // Prefer a structured stdout result when present, including non-zero
        // exits where Windows may still emit audioPath from finally.
        try {
          const parsed = parseRecordingStopResultFromStdout(stdoutData, selectionSnapshot, audioOnlySnapshot);
          if (parsed && (parsed.audioPath || !nothingRecorded)) {
            resolve(addStorageShortage(parsed, captureDir));
            return;
          }
        } catch (error) {
          if (liveResult?.audioPath) {
            // The recorder had already ended by itself and sent its result before this stop.
            resolve(liveResult);
            return;
          }
          if (nothingRecorded) {
            resolve({ success: true, cancelled: true });
            return;
          }
          if (code === 0) {
            failStop(error);
            return;
          }
          // Fall through to exit-code rejection when stdout is unusable.
        }

        if (nothingRecorded) {
          resolve({ success: true, cancelled: true });
          return;
        }

        if (code === 0) {
          failStop(new Error('Recording completed but output file not found.'));
          return;
        }

        failStop(new Error(`Recording stopped with exit code ${code}: ${stderrData}`));
      };

      currentProcess.stdout.on('data', stdoutHandler);
      currentProcess.stderr.on('data', stderrHandler);
      currentProcess.once('close', closeHandler);

      try {
        if (recorderState.stopCommandSent) {
          return;
        }

        currentProcess.stdin.write('stop\n');
        recorderState.stopCommandSent = true;
        // Only now: a recording whose stop could not be sent goes on and is still watched.
        if (recorderState.recordingHeartbeat) {
          clearInterval(recorderState.recordingHeartbeat);
          recorderState.recordingHeartbeat = null;
          console.log('Recording heartbeat monitor stopped');
        }
        publishCaptureState('stopping');
      } catch (error) {
        settled = true;
        cleanupListeners();
        sendFailed = true;
        resetStopWorkflowState();
        reject(new Error(`Could not send stop command to recorder: ${error.message}`));
      }
    });

    // A stop that never reached the recorder is over: keeping its rejected promise would make every
    // retry fail the same way and hide the recorder's own exit.
    recorderState.recordingStopPromise = sendFailed ? null : stopPromise;
    return stopPromise;
  }

  function cancelRecordingProcess(expectedSessionId = null) {
    if (
      Number.isInteger(expectedSessionId)
      && recorderState.activeRecordingSessionId !== expectedSessionId
    ) {
      const error = new Error(
        'Recording session changed before cancel could run. (RECORDING_SESSION_MISMATCH)',
      );
      error.code = 'RECORDING_SESSION_MISMATCH';
      return Promise.reject(error);
    }

    if (recorderState.stopCommandSent || recorderState.recordingStopPromise) {
      const error = new Error(
        'Recording is already stopping and cannot be discarded. (RECORDING_STOP_IN_PROGRESS)',
      );
      error.code = 'RECORDING_STOP_IN_PROGRESS';
      return Promise.reject(error);
    }

    if (recorderState.recordingCancelPromise) {
      return recorderState.recordingCancelPromise;
    }

    // Bump before any early return so a start still waiting on maintenance
    // admission cannot spawn after Cancel reported success — including when a
    // later Start B begins before the gate releases (attempt-scoped via generation).
    recorderState.startupCancelGeneration += 1;

    const captureState = getCaptureState().state;
    if (captureState === 'idle' && !recorderState.activeStartupCancelSettle) {
      return Promise.resolve({ success: true, cancelled: true });
    }

    if (recorderState.recordingHeartbeat) {
      clearInterval(recorderState.recordingHeartbeat);
      recorderState.recordingHeartbeat = null;
      console.log('Recording heartbeat monitor stopped (cancel)');
    }

    publishCaptureState('cancelling');

    const currentProcess = recorderState.pythonProcess;
    if (!currentProcess) {
      settleActiveStartupAsCancelled();
      clearRecordingRuntimeState('cancel with no recorder process');
      return Promise.resolve({ success: true, cancelled: true });
    }

    const selectionSnapshot = recorderState.activeCaptureTranscriptionRequest;
    const audioOnlySnapshot = recorderState.activeCaptureAudioOnly;
    let cancelAttemptPromise = null;
    cancelAttemptPromise = new Promise((resolve, reject) => {
      let stdoutData = '';
      let stderrData = '';
      let settled = false;

      const stdoutHandler = (data) => {
        stdoutData = appendCappedSpawnLogBuffer(stdoutData, data, SPAWN_JSON_RESULT_BUFFER_MAX_CHARS);
      };

      const stderrHandler = (data) => {
        const output = data.toString();
        stderrData = appendCappedSpawnLogBuffer(stderrData, output);
        console.log(`Python status: ${output}`);
      };

      const cleanupListeners = () => {
        currentProcess.stdout.removeListener('data', stdoutHandler);
        currentProcess.stderr.removeListener('data', stderrHandler);
        currentProcess.removeListener('close', closeHandler);
      };

      recorderState.retireActiveCancelAttempt = (error) => {
        if (settled || recorderState.recordingCancelPromise !== cancelAttemptPromise) {
          return false;
        }
        settled = true;
        cleanupListeners();
        recorderState.recordingCancelPromise = null;
        recorderState.retireActiveCancelAttempt = null;
        recorderState.cancelCommandSent = false;
        reject(error);
        return true;
      };

      const finalizeState = () => {
        if (recorderState.pythonProcess === currentProcess) {
          settleActiveStartupAsCancelled();
          clearRecordingRuntimeState('recording cancelled', {
            expectedProcess: currentProcess,
          });
          return;
        }
        // Stale cancel close after a newer session replaced pythonProcess — do not
        // settle a newer start's cancel callback or wipe stop/cancel flags.
      };

      const rejectCancel = (message, code = 'RECORDING_CANCEL_FAILED', extra = {}) => {
        const error = new Error(message);
        error.code = code;
        Object.assign(error, extra);
        reject(error);
      };

      const closeHandler = (code) => {
        if (settled) {
          return;
        }
        settled = true;
        recorderState.retireActiveCancelAttempt = null;
        cleanupListeners();
        // A recorder that ended by itself may have sent its result before this cancel.
        const liveResult = recorderState.pythonProcess === currentProcess ? recorderState.lastLiveRecorderResult : null;
        finalizeState();

        try {
          const parsed = liveResult?.audioPath
            ? liveResult
            : parseRecordingStopResultFromStdout(stdoutData, selectionSnapshot, audioOnlySnapshot);
          if (parsed?.audioPath && !parsed.cancelled) {
            // Only a scan adds this file to History, and it asks for the user's choice.
            rememberCapturedChoice(parsed);
          }
          if (parsed?.cancelled === true && parsed?.success !== false) {
            resolve({ success: true, cancelled: true });
            return;
          }
          if (parsed?.success === false) {
            rejectCancel(
              parsed.message || 'Recording cancel failed.',
              parsed.code || 'RECORDING_CANCEL_FAILED',
              { result: parsed },
            );
            return;
          }
          if (parsed && getRecorderResultAudioPath(parsed)) {
            rejectCancel(
              'Recording cancel produced a saved audio file instead of discarding. (RECORDING_CANCEL_FINALIZED)',
              'RECORDING_CANCEL_FINALIZED',
              { result: parsed },
            );
            return;
          }
          if (parsed) {
            rejectCancel(
              'Recording cancel returned an unexpected result.',
              'RECORDING_CANCEL_UNEXPECTED_RESULT',
              { result: parsed },
            );
            return;
          }
        } catch (error) {
          // Stop-oriented parse errors (empty stdout / missing file) still mean
          // cancel did not confirm discard — do not surface as a successful stop.
          rejectCancel(
            `Recording cancel did not return a cancelled result (exit ${code}): ${
              error.message || stderrData || 'no recorder output'
            }`,
            'RECORDING_CANCEL_FAILED',
          );
          return;
        }

        rejectCancel(
          `Recording cancel did not return a cancelled result (exit ${code}): ${stderrData || 'no recorder output'}`,
        );
      };

      currentProcess.stdout.on('data', stdoutHandler);
      currentProcess.stderr.on('data', stderrHandler);
      currentProcess.once('close', closeHandler);

      try {
        if (recorderState.cancelCommandSent) {
          return;
        }
        currentProcess.stdin.write('cancel\n');
        recorderState.cancelCommandSent = true;
      } catch (writeError) {
        // Starting/hung child may not accept stdin — terminate. Do not claim
        // success unless the child emits a cancelled result (closeHandler).
        console.warn('Could not send cancel to recorder; terminating child:', writeError.message);
        recorderState.cancelCommandSent = true;
        Promise.resolve()
          .then(() => terminateProcessBestEffort(currentProcess))
          .catch(() => {
            try {
              currentProcess.kill();
            } catch (_) {
              // Ignore.
            }
          });
      }
    });

    recorderState.recordingCancelPromise = cancelAttemptPromise;

    return recorderState.recordingCancelPromise;
  }

  /** The answer of `promise`, or an error when it does not come within the time that a stop gets. */
  async function withinStopLimit(promise, timeoutMessage) {
    const timeoutMs = getRecordingStopTimeoutMs(recorderState.recordingStartedAtMonotonicMs, monotonicNow());
    let timeoutHandle;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  async function waitForRecordingStop({ forceKillOnTimeout, timeoutMessage }) {
    // A stop that waits for a save to History has no recorder, and must not end a newer one.
    const proc = recorderState.pythonProcess;
    try {
      return await withinStopLimit(stopRecordingProcess(), timeoutMessage);
    } catch (error) {
      const timeoutAction = resolveStopTimeoutAction({
        forceKillOnTimeout,
        errorMessage: error.message,
        timeoutMessage,
        hasRecordingProcess: Boolean(proc && recorderState.pythonProcess === proc),
      });

      if (timeoutAction.shouldKillProcess) {
        // Keep recordingStopPromise set so the subsequent close is classified as
        // stop_in_progress (not unexpected_exit). Also arm an explicit suppress
        // flag in case close ordering clears the stop promise first.
        recorderState.suppressUnexpectedExitAfterStopTimeout = true;
        // Ends the FFmpeg that it started too. The answer does not wait for that.
        void Promise.resolve().then(() => terminateProcessBestEffort(proc)).catch((killError) => {
          console.warn('Failed to kill recorder after timeout:', killError?.message || killError);
        });
      }

      throw error;
    }
  }

  /**
   * Cancel with the same wall-clock budget as stop. A hung discard (Swift helper
   * stop, spool close, slow rmtree) must not leave the app stuck in `cancelling`.
   * Force-killing a pre-tombstone child stays recoverable per the discard contract.
   */
  async function waitForRecordingCancel({ forceKillOnTimeout, timeoutMessage }) {
    const cancelPromise = cancelRecordingProcess();
    const timeoutMs = getRecordingStopTimeoutMs(recorderState.recordingStartedAtMonotonicMs, monotonicNow());

    let timeoutHandle;

    try {
      return await Promise.race([
        cancelPromise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new Error(timeoutMessage));
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      const timeoutAction = resolveStopTimeoutAction({
        forceKillOnTimeout,
        errorMessage: error.message,
        timeoutMessage,
        hasRecordingProcess: Boolean(recorderState.pythonProcess),
      });

      if (timeoutAction.shouldKillProcess && recorderState.pythonProcess) {
        try {
          await terminateProcessBestEffort(recorderState.pythonProcess);
        } catch (killError) {
          console.warn('Failed to kill recorder after cancel timeout:', killError.message);
          try {
            recorderState.pythonProcess.kill();
          } catch (_) {
            // Ignore.
          }
        }
      }

      // Prefer the cancel promise settlement when the child exits after kill;
      // otherwise surface the timeout (or the original stop-in-progress reject).
      if (recorderState.recordingCancelPromise && error.message === timeoutMessage) {
        try {
          return await Promise.race([
            recorderState.recordingCancelPromise,
            new Promise((_, reject) => {
              setTimeout(() => reject(error), recordingCancelSettleGraceMs);
            }),
          ]);
        } catch (_) {
          const timeoutError = new Error(timeoutMessage);
          timeoutError.code = 'RECORDING_CANCEL_TIMEOUT';
          if (typeof recorderState.retireActiveCancelAttempt === 'function') {
            recorderState.retireActiveCancelAttempt(timeoutError);
          }
          throw timeoutError;
        }
      }

      throw error;
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  return { stopRecordingProcess, cancelRecordingProcess, waitForRecordingStop, waitForRecordingCancel, withinStopLimit };
}

module.exports = { createStopCancel };
