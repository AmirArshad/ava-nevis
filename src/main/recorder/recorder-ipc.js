'use strict';

/**
 * The twelve recorder IPC handlers: state, time left, recovery, preflight, start, stop, cancel,
 * source mute, language and tag. They read and write the one state object of recorder-service.js.
 * start-recording.js holds the body of the start handler.
 */

const { coerceIntegerDeviceId } = require('../../main-process/device-id-helpers');
const { buildRecordingPreflightReport } = require('../../main-process-helpers');
const { describeStorageFailure } = require('../../renderer/recording-storage-notice-helpers');
const { describeRecordingReason, describeStartFailure } = require('../../renderer/recording-outcome-helpers');
const { normalizeTag } = require('../../renderer/tag-helpers');
const { createChangeSelection } = require('./change-selection');
const { createStartRecording } = require('./start-recording');
const { createStopAndSave } = require('./stop-and-save');

function createRecorderIpc(context) {
  const {
    normalizeCaptureMode,
    assertTrustedRendererSender,
    getQuitWorkflowPromise,
    validateSelectedDevices,
    checkDiskSpace,
    checkAudioOutputSupport,
    getMacOSPermissionStatus,
    recorderState,
    publishCaptureState,
    getCaptureState,
    getRecordingRecoveryState,
    deferRecordingRecovery,
    recoverInterruptedCaptures,
    consumeQuitPersistedFlag,
    rememberCapturedChoice,
    waitForRecordingStop,
    waitForRecordingCancel,
    notifyWhenAway,
    getRecordingTimeLeft,
    judgeStart,
    rememberChosenDevices,
  } = context;

  const { changeSelection, takeAnswer } = createChangeSelection(context);
  const { startRecording } = createStartRecording({ ...context, takeSelectionAnswer: takeAnswer });

  /** Waits for a stop that the user asked for, and tells a user who is not looking when it failed. */
  async function stopAndReport() {
    // A quit that waits for the same stop shows its own dialog.
    const report = (copy) => {
      if (!getQuitWorkflowPromise?.()) {
        notifyWhenAway(copy);
      }
    };
    const hadEnded = !recorderState.pythonProcess;
    try {
      const result = await waitForRecordingStop({
        forceKillOnTimeout: true,
        timeoutMessage: 'Recording stop timeout - process took too long to finish',
      }).catch((error) => {
        // The page gets the shortage as an answer, because an error reaches it as text only.
        if (error.result?.storageFull) return error.result;
        throw error;
      });
      const shortageText = describeStorageFailure(result);
      // A recorder that ended by itself was already told of, with what became of its audio.
      if (result?.success === false && !hadEnded) {
        report(result.audioPath ? {
          title: 'The recording was saved with errors',
          body: [describeRecordingReason(result).reason, 'Open AvaNevis to see the result.'].filter(Boolean).join(' '),
        } : {
          title: 'AvaNevis could not save the recording',
          body: shortageText || 'AvaNevis checks whether its audio can be recovered. Open AvaNevis to see the result.',
        });
      }
      return result;
    } catch (error) {
      report(recorderState.publishedCaptureState.state === 'recording' ? {
        title: 'AvaNevis could not stop the recording',
        body: 'The recording is still running. Open AvaNevis to try again.',
      } : {
        title: 'AvaNevis could not save the recording',
        body: 'AvaNevis checks whether its audio can be recovered. Open AvaNevis to see the result.',
      });
      throw error;
    }
  }

  /** Stops the recorder and gives its result, once a quit that waits for the same one is through. */
  async function deliverStop() {
    const result = await stopAndReport();
    // Close the quit-cancel race: the shared stop promise can resolve while
    // the forced-quit dialog is still open (before recoverRecordingAfterQuitCanceled
    // assigns quitStopRecoveryPromise). Await the whole quit workflow so cancel
    // recovery can mark the path before we return to the renderer.
    const quitWorkflow = typeof getQuitWorkflowPromise === 'function'
      ? getQuitWorkflowPromise()
      : null;
    if (quitWorkflow) {
      try {
        await quitWorkflow;
      } catch (_) {
        // Quit workflow errors are already reported on the quit path.
      }
    }
    if (recorderState.quitStopRecoveryPromise) {
      try {
        await recorderState.quitStopRecoveryPromise;
      } catch (_) {
        // Recovery errors are already reported on the quit path.
      }
    }
    // Quit-cancel recovery may already have persisted this path; tell the
    // renderer to skip the normal transcribe-and-save flow for the same file.
    const delivered = consumeQuitPersistedFlag(result);
    if (delivered?.audioPath && !delivered.cancelled && !delivered.alreadyPersistedForQuit) {
      rememberCapturedChoice(delivered);
    }
    return delivered;
  }

  const { stopAndSave, isSaving, isTagSettled } = createStopAndSave({ ...context, deliverStop });

  function registerIpc(ipcMain) {
    ipcMain.handle('get-recording-state', async (event) => {
      assertTrustedRendererSender(event);
      return getCaptureState();
    });

    ipcMain.handle('get-recording-time-left', async (event, options) => {
      assertTrustedRendererSender(event);
      return getRecordingTimeLeft(options);
    });

    ipcMain.handle('get-recording-recovery-state', async (event) => {
      assertTrustedRendererSender(event);
      return getRecordingRecoveryState();
    });

    ipcMain.handle('recover-recording', async (event, options) => {
      assertTrustedRendererSender(event);
      return recoverInterruptedCaptures(options);
    });

    ipcMain.handle('defer-recording-recovery', async (event) => {
      assertTrustedRendererSender(event);
      return deferRecordingRecovery();
    });

    ipcMain.handle('run-recording-preflight', async (event, { micId, micDevice, loopbackId, loopbackDevice, captureMode } = {}) => {
      assertTrustedRendererSender(event);
      const normalizedCaptureMode = normalizeCaptureMode(captureMode);
      if (!normalizedCaptureMode) {
        return {
          canStart: false,
          errors: ['Choose a valid recording capture mode.'],
          warnings: [],
          errorMessage: 'Choose a valid recording capture mode.',
          warningMessage: null,
          permissionStatus: null,
        };
      }
      rememberChosenDevices({ micId, loopbackId, captureMode: normalizedCaptureMode });
      // Always run the macOS probe so desktop-only keeps its desktop-audio
      // backend and Screen Recording diagnostics. Only the microphone
      // open-test is suppressed, so an unrequested microphone can never raise
      // a privacy prompt. buildRecordingPreflightReport then drops errors for
      // whichever source this mode did not request.
      const skipMicrophoneCheck = normalizedCaptureMode === 'desktop-only';
      const [deviceCheck, diskCheck, audioOutputCheck, permissionCheck] = await Promise.all([
        validateSelectedDevices({ micId, micDevice, loopbackId, loopbackDevice, captureMode: normalizedCaptureMode }),
        checkDiskSpace(),
        checkAudioOutputSupport(),
        getMacOSPermissionStatus(
          skipMicrophoneCheck ? null : coerceIntegerDeviceId(micId),
          { skipMicrophoneCheck, micDevice },
        ),
      ]);

      return buildRecordingPreflightReport({
        platform: process.platform,
        deviceCheck,
        diskCheck: judgeStart(diskCheck, { micId, loopbackId, captureMode: normalizedCaptureMode }),
        audioOutputCheck,
        permissionCheck,
        captureMode: normalizedCaptureMode,
      });
    });

    /**
     * Start recording with improved timeout and progress feedback
     */
    ipcMain.handle('start-recording', async (event, options) => {
      const result = await startRecording(event, options);
      if (
        options?.isLastAttempt === true
        && result?.success === false
        && !result.cancelled
        && result.code !== 'RECORDER_BUSY'
        && result.code !== 'QUIT_IN_PROGRESS'
      ) {
        // The recorder's own text is for the log. The notification says what the page says.
        notifyWhenAway({ title: 'AvaNevis could not start recording', body: describeStartFailure(result, process.platform).message });
      }
      return result;
    });

    /** With `save` the recording also goes into the library (`saved` in the answer). The page saves it itself. */
    ipcMain.handle('stop-recording', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      return options?.save === true ? stopAndSave(options.sessionId ?? null) : deliverStop();
    });

    ipcMain.handle('cancel-recording', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      // Only a missing number means "the one that runs". Any other value names no recording, so it discards none.
      const expectedSessionId = options?.sessionId ?? null;
      // Without a number it would seem to discard the recording that is being saved.
      if (
        (expectedSessionId !== null && recorderState.activeRecordingSessionId !== expectedSessionId)
        || (recorderState.activeRecordingSessionId === null && isSaving())
      ) {
        const error = new Error(
          'Recording session changed before cancel could run. (RECORDING_SESSION_MISMATCH)',
        );
        error.code = 'RECORDING_SESSION_MISMATCH';
        throw error;
      }
      return waitForRecordingCancel({
        forceKillOnTimeout: true,
        timeoutMessage: 'Recording cancel timeout - process took too long to discard',
      });
    });

    // Only kept in memory, for a save that main makes itself. A value that is no tag counts as none, so that
    // it can never make that save fail.
    ipcMain.handle('set-recording-tag', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      if (!Number.isInteger(options?.sessionId) || options.sessionId !== recorderState.chosenTag.sessionId) {
        return { success: false, code: 'RECORDING_SESSION_MISMATCH', message: 'The tag is for another recording.' };
      }
      if (isTagSettled(options.sessionId)) {
        return { success: false, code: 'RECORDING_BEING_SAVED', message: 'The recording is in Library already. Change its tag there.' };
      }
      recorderState.chosenTag.tag = normalizeTag(options.tag);
      return { success: true };
    });

    ipcMain.handle('set-recording-transcription-selection', changeSelection);

    ipcMain.handle('set-recording-source-mute', async (event, options = {}) => {
      assertTrustedRendererSender(event);

      if (
        recorderState.publishedCaptureState.state !== 'recording'
        || recorderState.stopCommandSent
        || recorderState.cancelCommandSent
        || !recorderState.pythonProcess
        || recorderState.pythonProcess.killed
        || recorderState.pythonProcess.exitCode != null
        || recorderState.pythonProcess.signalCode != null
        || !recorderState.pythonProcess.stdin
        || recorderState.pythonProcess.stdin.destroyed
        || recorderState.pythonProcess.stdin.writableEnded
        || recorderState.pythonProcess.stdin.writable === false
      ) {
        return {
          success: false,
          code: 'RECORDING_NOT_ACTIVE',
          message: 'Cannot change mute state when no recording is active.',
        };
      }

      if (
        !Number.isInteger(options?.sessionId)
        || options.sessionId !== recorderState.activeRecordingSessionId
      ) {
        return {
          success: false,
          code: 'RECORDING_SESSION_MISMATCH',
          message: 'Recording session changed before mute could be updated.',
        };
      }

      const source = options.source;
      const muted = options.muted;
      if ((source !== 'mic' && source !== 'desktop') || typeof muted !== 'boolean') {
        return {
          success: false,
          code: 'INVALID_MUTE_REQUEST',
          message: 'Choose a valid recording source and mute state.',
        };
      }

      if (source === 'mic' && recorderState.activeCaptureMode === 'desktop-only') {
        return {
          success: false,
          code: 'RECORDING_SOURCE_UNAVAILABLE',
          message: 'Microphone is not part of this recording.',
        };
      }

      if (source === 'desktop' && (recorderState.activeCaptureMode === 'mic-only' || recorderState.activeDesktopDegraded)) {
        return {
          success: false,
          code: 'RECORDING_SOURCE_UNAVAILABLE',
          message: recorderState.activeDesktopDegraded
            ? 'Desktop audio is no longer active for this recording.'
            : 'Desktop audio is not part of this recording.',
        };
      }

      const targetProc = recorderState.pythonProcess;
      const targetSessionId = recorderState.activeRecordingSessionId;
      const token = `${muted ? 'mute' : 'unmute'}_${source}\n`;
      try {
        const stdin = targetProc.stdin;
        if (stdin.write.length < 2) {
          stdin.write(token);
        } else {
          await new Promise((resolve, reject) => {
            let settled = false;
            const done = (err) => {
              if (settled) return;
              settled = true;
              if (typeof stdin.off === 'function') {
                stdin.off('error', onError);
              } else if (typeof stdin.removeListener === 'function') {
                stdin.removeListener('error', onError);
              }
              if (err) reject(err);
              else resolve();
            };
            const onError = (err) => done(err || new Error('Recorder stdin write failed'));
            if (typeof stdin.once === 'function') {
              stdin.once('error', onError);
            }
            try {
              stdin.write(token, (err) => done(err || null));
            } catch (syncError) {
              done(syncError);
            }
          });
        }
      } catch (error) {
        return {
          success: false,
          code: 'RECORDING_MUTE_WRITE_FAILED',
          message: `Could not send mute command to recorder: ${error?.message || error}`,
        };
      }

      if (
        recorderState.pythonProcess !== targetProc
        || recorderState.activeRecordingSessionId !== targetSessionId
        || recorderState.publishedCaptureState.state !== 'recording'
        || recorderState.stopCommandSent
        || recorderState.cancelCommandSent
      ) {
        return {
          success: false,
          code: 'RECORDING_NOT_ACTIVE',
          message: 'Cannot change mute state when no recording is active.',
        };
      }

      if (source === 'desktop' && recorderState.activeDesktopDegraded) {
        return {
          success: false,
          code: 'RECORDING_SOURCE_UNAVAILABLE',
          message: 'Desktop audio is no longer active for this recording.',
        };
      }

      recorderState.pendingMuteAcks[source] += 1;
      recorderState.activeMutedSources = {
        ...recorderState.activeMutedSources,
        [source]: muted,
      };
      publishCaptureState('recording', recorderState.activeRecordingSessionId, recorderState.recordingStartTime);
      return {
        success: true,
        sessionId: recorderState.activeRecordingSessionId,
        mutedSources: { ...recorderState.activeMutedSources },
      };
    });
  }

  return { registerIpc };
}

module.exports = { createRecorderIpc };
