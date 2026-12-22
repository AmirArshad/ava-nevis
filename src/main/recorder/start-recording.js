'use strict';

/**
 * Starts a recording: checks the request, waits for admission, opens the session, spawns the
 * recorder and answers when it is ready, failed or discarded.
 */

const os = require('os');
const { resolveTranscriptionRequest } = require('../transcription-engine-resolver');
const { buildRecorderBusyResponse, isRecorderBusy } = require('../../main-process-helpers');
const { createStartExit } = require('./start-exit');
const { createStartOutput } = require('./start-output');

function createStartRecording(context) {
  const {
    normalizeCaptureMode,
    resolveRecorderDeviceArgs,
    app,
    path,
    fs,
    powerSaveBlocker,
    pythonConfig,
    spawnTrackedPython,
    assertTrustedRendererSender,
    isQuitCommitted,
    isRecordingsScanInProgress,
    recordingStartupTimeoutMs,
    recordingsMaintenanceGate,
    resolveRecorderModule,
    getTranscriptionTargetOptions,
    recorderState,
    publishCaptureState,
    clearRecordingRuntimeState,
    cancelRecordingProcess,
  } = context;

  const { createExitHandlers } = createStartExit(context);
  const { createOutputHandlers } = createStartOutput(context);

  /** Refuses a request that cannot start with `{ done: true, result }`, before anything is reserved. */
  function validateStartRequest(options) {
    if (isQuitCommitted()) {
      return {
        done: true,
        result: {
          success: false,
          code: 'QUIT_IN_PROGRESS',
          message: 'Cannot start recording while the app is quitting.',
        },
      };
    }

    const captureMode = normalizeCaptureMode(options?.captureMode);
    if (!captureMode) {
      return {
        done: true,
        result: {
          success: false,
          code: 'INVALID_CAPTURE_MODE',
          message: 'Choose a valid recording capture mode.',
        },
      };
    }

    const audioOnly = options?.audioOnly ?? false;
    if (typeof audioOnly !== 'boolean') {
      return {
        done: true,
        result: {
          success: false,
          code: 'INVALID_AUDIO_ONLY',
          message: 'Choose whether to transcribe this recording.',
        },
      };
    }

    let resolvedTranscriptionRequest = null;
    if (options?.transcriptionSelection) {
      let targetOptions = null;
      if (typeof getTranscriptionTargetOptions === 'function') {
        try {
          targetOptions = getTranscriptionTargetOptions();
        } catch (_error) {
          targetOptions = null;
        }
      }
      const resolved = resolveTranscriptionRequest(options.transcriptionSelection, targetOptions || {
        platform: process.platform,
        arch: process.arch,
        osRelease: os.release(),
      });
      if (!resolved.ok) {
        return {
          done: true,
          result: {
            success: false,
            code: resolved.code,
            message: resolved.message,
          },
        };
      }
      resolvedTranscriptionRequest = resolved.request;
    }

    // Resolve argv device ids before any admission/spawn work so a missing
    // requested selection fails fast and structured, and so an unrequested
    // source's id is never forwarded to the recorder child.
    const deviceArgs = resolveRecorderDeviceArgs({
      micId: options?.micId,
      loopbackId: options?.loopbackId,
      captureMode,
      platform: process.platform,
    });
    if (deviceArgs.error) {
      return { done: true, result: { success: false, ...deviceArgs.error } };
    }

    return { done: false, captureMode, audioOnly, resolvedTranscriptionRequest, deviceArgs };
  }

  function openRecordingSession(captureMode) {
    const sessionId = ++recorderState.recordingSessionCounter;
    recorderState.activeRecordingSessionId = sessionId;
    // Latch the mode before the first non-idle publish so every capture-state
    // consumer (tray presence, hydrated renderer) sees the real sources.
    recorderState.activeCaptureMode = captureMode;
    recorderState.activeMutedSources = { mic: false, desktop: false };
    recorderState.pendingMuteAcks = { mic: 0, desktop: 0 };
    recorderState.activeDesktopDegraded = false;
    // Publish non-idle before releasing the start reservation so recovery
    // cannot race in between admission and capture-state publication.
    publishCaptureState('starting', sessionId, null);
    return sessionId;
  }

  /** The ways a start ends without a recording. The first one to settle the attempt wins. */
  function createStartupSettlement({ startAttempt, sessionId, attemptCancelGeneration, resolve }) {
    const startCancelled = () => (
      attemptCancelGeneration !== recorderState.startupCancelGeneration
      || recorderState.cancelCommandSent
      || Boolean(recorderState.recordingCancelPromise)
    );

    const detachLiveStdout = () => {
      if (!startAttempt.proc?.stdout || typeof startAttempt.onStdoutData !== 'function') {
        return;
      }
      try {
        startAttempt.proc.stdout.removeListener('data', startAttempt.onStdoutData);
      } catch (_) {
        // Listener may already be gone.
      }
      startAttempt.onStdoutData = null;
    };

    const settleStartupFailure = (errorMessage) => {
      if (startAttempt.startupSettled) {
        return;
      }

      startAttempt.startupSettled = true;
      if (recorderState.activeStartupCancelSettle) {
        recorderState.activeStartupCancelSettle = null;
      }
      detachLiveStdout();
      if (startAttempt.timeoutHandle) {
        clearTimeout(startAttempt.timeoutHandle);
        startAttempt.timeoutHandle = null;
      }
      // Clear only if this session is still current (never wipe a newer retry).
      clearRecordingRuntimeState('recording startup failure', {
        expectedSessionId: sessionId,
      });

      resolve({
        success: false,
        code: 'STARTUP_FAILED',
        sessionId,
        message: errorMessage,
      });
    };

    const settleStartupCancelled = () => {
      if (startAttempt.startupSettled) {
        return;
      }

      startAttempt.startupSettled = true;
      recorderState.activeStartupCancelSettle = null;
      detachLiveStdout();
      if (startAttempt.timeoutHandle) {
        clearTimeout(startAttempt.timeoutHandle);
        startAttempt.timeoutHandle = null;
      }
      clearRecordingRuntimeState('recording startup cancelled', {
        expectedSessionId: sessionId,
      });

      resolve({
        success: false,
        cancelled: true,
        code: 'RECORDING_CANCELLED',
        sessionId,
        message: 'Recording was discarded before it finished starting.',
      });
    };

    return { startCancelled, settleStartupFailure, settleStartupCancelled };
  }

  function spawnRecorder({ startAttempt, request }) {
    const { captureMode, audioOnly, resolvedTranscriptionRequest, deviceArgs } = request;

    // Generate unique filename with timestamp
    const timestamp = new Date().toISOString()
      .replace(/:/g, '-')  // Replace : with - for Windows compatibility
      .replace(/\..+/, ''); // Remove milliseconds
    const filename = `recording_${timestamp}.wav`;

    // Note: the platform recorder will compress and save as .opus, not .wav
    // But we pass .wav as the base path - the recorder will change extension
    // Use userData path which is always writable (in AppData/Roaming)
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    if (!fs.existsSync(recordingsDir)) {
      fs.mkdirSync(recordingsDir, { recursive: true });
    }
    const outputPath = path.join(recordingsDir, filename);

    // FIX 1: Enable power save blocker to keep recording running
    // Platform-specific approach:
    // - macOS: Use 'prevent-app-suspension' to prevent App Nap from pausing recording
    // - Windows: Use 'prevent-display-sleep' for better battery life (Python process is separate)
    if (recorderState.powerSaveId === null) {
      const isMacForPower = process.platform === 'darwin';
      const blockerType = isMacForPower ? 'prevent-app-suspension' : 'prevent-display-sleep';

      recorderState.powerSaveId = powerSaveBlocker.start(blockerType);
      console.log(
        `Power save blocker enabled (${blockerType}) - recording will continue in background`
      );
    }

    // Start Python recording process (platform-specific recorder)
    // Run as module (-m) to support relative imports within the audio package
    const recorderModule = resolveRecorderModule(process.platform);

    const recorderArgs = [
      '-m', recorderModule,
      '--mic', deviceArgs.micArg,
      '--loopback', deviceArgs.loopbackArg,
      '--capture-mode', captureMode,
      '--output', outputPath,
    ];
    if (resolvedTranscriptionRequest) {
      recorderArgs.push('--transcription-selection', JSON.stringify(resolvedTranscriptionRequest));
    }
    if (audioOnly) {
      recorderArgs.push('--audio-only');
    }
    recorderState.activeCaptureTranscriptionRequest = resolvedTranscriptionRequest;
    recorderState.activeCaptureAudioOnly = audioOnly;
    const recorderFfmpeg = pythonConfig?.ffmpegPath || 'ffmpeg';
    startAttempt.proc = spawnTrackedPython(recorderArgs, {
      cwd: pythonConfig.backendPath,
      env: { AVANEVIS_FFMPEG: recorderFfmpeg },
    });
    startAttempt.proc.stdin?.on?.('error', () => {});
    recorderState.pythonProcess = startAttempt.proc;
  }

  function raiseRecorderPriority({ startAttempt }) {
    // Set high priority for the Python recording process on Windows.
    // Prefer Node's os.setPriority (WMIC was removed on Windows 11 24H2+).
    if (process.platform === 'win32' && startAttempt.proc.pid) {
      const procPid = startAttempt.proc.pid;
      setTimeout(() => {
        if (recorderState.pythonProcess !== startAttempt.proc || !procPid) {
          return;
        }

        try {
          const highPriority = os.constants?.priority?.PRIORITY_HIGH;
          if (typeof highPriority === 'number') {
            os.setPriority(procPid, highPriority);
            console.log('Recording process set to HIGH priority');
          } else {
            console.warn('Could not set process priority: PRIORITY_HIGH unavailable');
          }
        } catch (e) {
          console.warn('Could not set process priority:', e.message);
        }
      }, 100); // 100ms delay to ensure process initialization
    }
  }

  function armStartupTimeout({ startAttempt, attemptCancelGeneration, isFirstRecording, settleStartupFailure }) {
    // Longer timeout for first recording (15s), shorter for subsequent (10s)
    const timeout = Number.isFinite(recordingStartupTimeoutMs)
      && recordingStartupTimeoutMs > 0
      ? recordingStartupTimeoutMs
      : (isFirstRecording ? 15000 : 10000);
    startAttempt.timeoutHandle = setTimeout(() => {
      if (startAttempt.recordingStarted) {
        return;
      }
      // Discard already owns teardown — do not kill mid-tombstone or
      // surface STARTUP_FAILED for a user-initiated cancel.
      if (
        recorderState.recordingCancelPromise
        || recorderState.cancelCommandSent
        || attemptCancelGeneration !== recorderState.startupCancelGeneration
      ) {
        return;
      }

      let errorMessage = startAttempt.startupFailureMessage || `Recording failed to start within ${timeout / 1000} seconds.`;

      // Provide specific guidance based on what stage failed
      if (!startAttempt.startupFailureMessage && startAttempt.progressStage === 'initializing') {
        errorMessage += '\n\nThe audio system is taking longer than expected to initialize.';
        errorMessage += '\nThis can happen on first launch. Please try again.';
      } else if (!startAttempt.startupFailureMessage && startAttempt.progressStage === 'configuring') {
        errorMessage += '\n\nAudio device configuration is taking too long.';
        errorMessage += '\nCheck that your devices are properly connected and not in use.';
      } else if (!startAttempt.startupFailureMessage && (startAttempt.progressStage === 'mic_opened' || startAttempt.progressStage === 'desktop_opened')) {
        errorMessage += '\n\nAudio streams are opening but not fully ready.';
        errorMessage += '\nTry selecting different audio devices or restarting the app.';
      }

      if (recorderState.pythonProcess === startAttempt.proc && !startAttempt.proc.killed) {
        startAttempt.proc.kill();
      }
      settleStartupFailure(errorMessage);
    }, timeout);
  }

  async function startRecording(event, options) {
    assertTrustedRendererSender(event);

    const request = validateStartRequest(options);
    if (request.done) {
      return request.result;
    }

    // Snapshot cancel generation before admission. Do not reset it — a Cancel
    // that armed while this attempt waited must still abort this attempt even if
    // a newer Start B began afterward.
    const attemptCancelGeneration = recorderState.startupCancelGeneration;

    let startGateHeld = false;
    if (recordingsMaintenanceGate) {
      const admission = await recordingsMaintenanceGate.admitStartRecording();
      if (!admission.ok) {
        return {
          success: false,
          code: admission.code || 'RECORDING_SCAN_IN_PROGRESS',
          message: admission.message
            || 'Wait for recording recovery scan to finish before starting a new recording.',
        };
      }
      startGateHeld = admission.owner === 'start';
    } else if (isRecordingsScanInProgress()) {
      return {
        success: false,
        code: 'RECORDING_SCAN_IN_PROGRESS',
        message: 'Wait for recording recovery scan to finish before starting a new recording.',
      };
    }

    // Only generation mismatch means *this* start was discarded. An unrelated
    // in-flight cancel (matching generation) must surface as RECORDER_BUSY so
    // the renderer does not treat it as a successful discard of a new Start.
    const startCancelledDuringAdmission = () => (
      attemptCancelGeneration !== recorderState.startupCancelGeneration
    );

    if (startCancelledDuringAdmission()) {
      if (startGateHeld) {
        recordingsMaintenanceGate.release('start');
        startGateHeld = false;
      }
      return {
        success: false,
        cancelled: true,
        code: 'RECORDING_CANCELLED',
        message: 'Recording was discarded before it finished starting.',
      };
    }

    if (isRecorderBusy({ pythonProcess: recorderState.pythonProcess, recordingStopPromise: recorderState.recordingStopPromise, recordingCancelPromise: recorderState.recordingCancelPromise })) {
      if (startGateHeld) {
        recordingsMaintenanceGate.release('start');
      }
      return buildRecorderBusyResponse();
    }

    const sessionId = openRecordingSession(request.captureMode);
    if (startGateHeld) {
      recordingsMaintenanceGate.release('start');
      startGateHeld = false;
    }

    return new Promise((resolve) => {
      const startAttempt = {
        proc: null,
        recordingStarted: false,
        progressStage: 'initializing',
        stdoutRemainder: '',
        startupFailureMessage: null,
        startupSettled: false,
        onStdoutData: null,
        timeoutHandle: null,
      };

      const { startCancelled, settleStartupFailure, settleStartupCancelled } = createStartupSettlement({
        startAttempt, sessionId, attemptCancelGeneration, resolve,
      });

      recorderState.activeStartupCancelSettle = settleStartupCancelled;

      if (startCancelled()) {
        settleStartupCancelled();
        return;
      }

      try {
        const { isFirstRecording } = options;

        spawnRecorder({ startAttempt, request });

        if (startCancelled()) {
          // Discard won the race against spawn — cancel/kill the child and settle.
          Promise.resolve()
            .then(() => cancelRecordingProcess())
            .catch((error) => {
              console.warn('Post-spawn cancel failed:', error?.message || error);
              settleStartupCancelled();
            });
        }

        raiseRecorderPriority({ startAttempt });

        recorderState.lastLiveRecorderResult = null;
        recorderState.suppressUnexpectedExitAfterStopTimeout = false;
        recorderState.heartbeatLostWarningActive = false;

        const { onStdoutData, sendStructuredWarning, failActiveRecording } = createOutputHandlers({
          startAttempt, sessionId, startCancelled, resolve,
        });
        startAttempt.onStdoutData = onStdoutData;
        startAttempt.proc.stdout.on('data', startAttempt.onStdoutData);

        startAttempt.proc.stderr.on('data', (data) => {
          const output = data.toString();
          console.log(`Python status: ${output}`);
        });

        const { handleProcessClosed, handleProcessError } = createExitHandlers({
          startAttempt, sessionId, settleStartupFailure, sendStructuredWarning, failActiveRecording,
        });

        startAttempt.proc.on('close', handleProcessClosed);
        startAttempt.proc.on('error', handleProcessError);

        armStartupTimeout({ startAttempt, attemptCancelGeneration, isFirstRecording, settleStartupFailure });
      } catch (error) {
        settleStartupFailure(error?.message || 'Failed to start recording.');
      }
    });
  }

  return { startRecording };
}

module.exports = { createStartRecording };
