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

const MAX_COUNTDOWN_MS = 10000;

function createStartRecording(context) {
  const {
    normalizeCaptureMode,
    resolveRecorderDeviceArgs,
    app,
    path,
    powerSaveBlocker,
    pythonConfig,
    spawnTrackedPython,
    assertTrustedRendererSender,
    isQuitCommitted,
    isRecordingsScanInProgress,
    recordingStartupTimeoutMs,
    startupCancelGraceMs,
    terminateProcessBestEffort,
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

  function buildQuitInProgressResponse() {
    return {
      success: false,
      code: 'QUIT_IN_PROGRESS',
      message: 'Cannot start recording while the app is quitting.',
    };
  }

  /** Refuses a request that cannot start with `{ done: true, result }`, before anything is reserved. */
  function validateStartRequest(options) {
    if (isQuitCommitted()) {
      return { done: true, result: buildQuitInProgressResponse() };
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
      micDevice: options?.micDevice,
      loopbackId: options?.loopbackId,
      loopbackDevice: options?.loopbackDevice,
      captureMode,
      platform: process.platform,
    });
    if (deviceArgs.error) {
      return { done: true, result: { success: false, ...deviceArgs.error } };
    }

    return { done: false, captureMode, audioOnly, resolvedTranscriptionRequest, deviceArgs, countdownMs: resolveCountdownMs(options) };
  }

  /** How long the screen counts down. The recorder keeps no audio before that. */
  function resolveCountdownMs(options) {
    const countdownMs = Number(options?.countdownMs);
    return Number.isFinite(countdownMs) && countdownMs > 0 ? Math.min(countdownMs, MAX_COUNTDOWN_MS) : 0;
  }

  function openRecordingSession(captureMode) {
    const sessionId = ++recorderState.recordingSessionCounter;
    recorderState.activeRecordingSessionId = sessionId;
    recorderState.chosenTag = { sessionId, tag: null };
    recorderState.endedRecordingSave = null;
    recorderState.settlingStopPromise = null;
    // Latch the mode before the first non-idle publish so every capture-state
    // consumer (tray presence, hydrated renderer) sees the real sources.
    recorderState.activeCaptureMode = captureMode;
    recorderState.activeMutedSources = { mic: false, desktop: false };
    recorderState.pendingMuteAcks = { mic: 0, desktop: 0 };
    recorderState.activeDesktopDegraded = false;
    recorderState.activeDesktopFailed = false;
    recorderState.activeTrackRates = null;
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

    /** Answers the start call. Only the first call counts, and it never clears a newer session. */
    const settle = (reason, answer) => {
      if (startAttempt.startupSettled) {
        return;
      }

      startAttempt.startupSettled = true;
      if (recorderState.activeRecordingSessionId === null || recorderState.activeRecordingSessionId === sessionId) {
        recorderState.activeStartupCancelSettle = null;
      }
      detachLiveStdout();
      if (startAttempt.timeoutHandle) {
        clearTimeout(startAttempt.timeoutHandle);
        startAttempt.timeoutHandle = null;
      }
      clearTimeout(startAttempt.countdownHandle);
      clearRecordingRuntimeState(reason, { expectedSessionId: sessionId });
      resolve({ success: false, ...answer, sessionId });
    };

    const settleStartupFailure = (message) => settle('recording startup failure', {
      code: 'STARTUP_FAILED',
      message,
      ...(startAttempt.startupFailureReason && { reason: startAttempt.startupFailureReason }),
    });

    const settleStartupCancelled = () => settle('recording startup cancelled', {
      cancelled: true,
      code: 'RECORDING_CANCELLED',
      message: 'Recording was discarded before it finished starting.',
    });

    /** A stop or quit ended it before it was ready. Marked as cancelled, so that nothing tries again. */
    const settleStartupStopped = () => settle('recording stopped during startup', {
      cancelled: true,
      code: 'RECORDING_STOPPED',
      message: 'Recording was stopped before it finished starting.',
    });

    return { startCancelled, settleStartupFailure, settleStartupCancelled, settleStartupStopped };
  }

  function spawnRecorder({ startAttempt, request }) {
    const { captureMode, audioOnly, resolvedTranscriptionRequest, deviceArgs, countdownMs } = request;

    // The milliseconds stay in the name, so that two recordings of one second have names of their own.
    // The colons and the dot become dashes: Windows takes no colon, and a stem has no dot.
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `recording_${timestamp}.wav`;

    // Note: the platform recorder will compress and save as .opus, not .wav
    // But we pass .wav as the base path - the recorder will change extension
    // Use userData path which is always writable (in AppData/Roaming)
    // The recorder makes this folder when it is missing. On a disk that does not answer, looking at it
    // here would stop the whole app, and the time limit of the start with it.
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    const outputPath = path.join(recordingsDir, filename);
    startAttempt.captureDir = path.join(recordingsDir, filename.replace(/\.wav$/, '.capture'));
    recorderState.activeCaptureDir = startAttempt.captureDir;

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
    if (deviceArgs.chosenDevicesArg) {
      recorderArgs.push('--chosen-devices', deviceArgs.chosenDevicesArg);
    }
    if (resolvedTranscriptionRequest) {
      recorderArgs.push('--transcription-selection', JSON.stringify(resolvedTranscriptionRequest));
    }
    if (audioOnly) {
      recorderArgs.push('--audio-only');
    }
    if (countdownMs > 0) {
      recorderArgs.push('--hold-capture');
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

  /**
   * Python and its audio libraries load slowly the first time. On macOS the recorder also waits up
   * to 20 seconds for the desktop audio helper, and only its own error names the real cause.
   */
  function resolveStartupTimeoutMs({ captureMode, isFirstRecording }) {
    if (Number.isFinite(recordingStartupTimeoutMs) && recordingStartupTimeoutMs > 0) {
      return recordingStartupTimeoutMs;
    }
    const helperWaitMs = process.platform === 'darwin' && captureMode !== 'mic-only' ? 20000 : 0;
    return helperWaitMs + (isFirstRecording ? 15000 : 10000);
  }

  function describeStartupTimeout({ startAttempt, timeout }) {
    if (startAttempt.startupFailureMessage) {
      return startAttempt.startupFailureMessage;
    }
    const stage = startAttempt.progressStage;
    const message = `Recording failed to start within ${timeout / 1000} seconds.`;
    if (stage === 'initializing') {
      return `${message}\n\nThe audio system is taking longer than expected to initialize.`
        + '\nThis can happen on first launch. Please try again.';
    }
    if (stage === 'configuring') {
      return `${message}\n\nAudio device configuration is taking too long.`
        + '\nCheck that your devices are properly connected and not in use.';
    }
    if (stage === 'mic_opened' || stage === 'desktop_opened') {
      return `${message}\n\nAudio streams are opening but not fully ready.`
        + '\nTry selecting different audio devices or restarting the app.';
    }
    return message;
  }

  /**
   * Ends a recorder that did not become ready: `cancel` first, so that it cleans up after itself,
   * and a kill when it has not closed in time.
   */
  function endUnreadyRecorder({ startAttempt, settleStartupFailure, errorMessage }) {
    const proc = startAttempt.proc;
    // The cancel ends this start. It must answer with the reason, not as a discard.
    recorderState.activeStartupCancelSettle = () => settleStartupFailure(errorMessage);
    cancelRecordingProcess().catch((error) => {
      console.warn('The recorder did not confirm the cancel after its start time-out:', error?.message || error);
    });

    startAttempt.timeoutHandle = setTimeout(async () => {
      if (startAttempt.startupSettled) {
        return;
      }
      try {
        await terminateProcessBestEffort(proc);
      } catch (error) {
        console.warn('Failed to end the recorder after its start time-out:', error?.message || error);
      }
      if (startAttempt.startupSettled) {
        return;
      }
      if (recorderState.pythonProcess === proc) {
        // A Discard that joined this cancel must not wait for a recorder that was killed.
        recorderState.retireActiveCancelAttempt?.(new Error(errorMessage));
      }
      settleStartupFailure(errorMessage);
    }, startupCancelGraceMs);
  }

  function armStartupTimeout({ startAttempt, attemptCancelGeneration, timeout, settleStartupFailure }) {
    startAttempt.timeoutHandle = setTimeout(() => {
      if (startAttempt.recordingStarted) {
        return;
      }
      // A stop or discard owns the recorder now. It may be saving, and its end answers the start.
      if (
        recorderState.recordingStopPromise
        || recorderState.stopCommandSent
        || recorderState.recordingCancelPromise
        || recorderState.cancelCommandSent
        || attemptCancelGeneration !== recorderState.startupCancelGeneration
      ) {
        return;
      }

      const errorMessage = describeStartupTimeout({ startAttempt, timeout });
      if (!startAttempt.startupFailureMessage) startAttempt.startupFailureReason = 'START_TIMEOUT';
      if (recorderState.pythonProcess !== startAttempt.proc) {
        settleStartupFailure(errorMessage);
        return;
      }
      endUnreadyRecorder({ startAttempt, settleStartupFailure, errorMessage });
    }, timeout);
  }

  /** Connects the recorder to this start. Its errors are handled first: without them one ends the app. */
  function connectRecorder({ startAttempt, output, exit }) {
    const proc = startAttempt.proc;
    proc.on('close', exit.handleProcessClosed);
    proc.on('error', exit.handleProcessError);
    if (!proc.stdout || !proc.stderr) {
      // Node leaves them out when the system has no file handles left.
      startAttempt.startupFailureReason = 'TOO_MANY_OPEN_FILES';
      throw new Error('The recorder could not start because too many files are open. Close some apps and try again.');
    }

    startAttempt.onStdoutData = output.onStdoutData;
    proc.stdout.on('data', startAttempt.onStdoutData);
    proc.stderr.on('data', (data) => {
      console.log(`Python status: ${data.toString()}`);
    });
  }

  /** Nothing would show or stop a recorder whose start failed half-way. */
  function endHalfStartedRecorder({ startAttempt }) {
    const proc = startAttempt.proc;
    if (!proc?.pid || proc.killed) {
      return;
    }
    try {
      proc.kill();
    } catch (error) {
      console.warn('Failed to end a recorder whose start failed:', error?.message || error);
    }
  }

  /**
   * Main and not the window ends the countdown, so that a window that hangs cannot keep the recorder
   * waiting. It counts from the moment the user asked, also while the recorder is still loading.
   */
  function armCountdown({ startAttempt, countdownMs, requestedAt, beginCaptureWhenDue }) {
    if (countdownMs === 0) {
      return;
    }
    startAttempt.countdownHandle = setTimeout(() => {
      startAttempt.countdownOver = true;
      beginCaptureWhenDue();
    }, Math.max(0, requestedAt + countdownMs - Date.now()));
  }

  async function startRecording(event, options) {
    assertTrustedRendererSender(event);
    const requestedAt = Date.now();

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

    // The user may have confirmed a quit while this start waited.
    if (isQuitCommitted()) {
      if (startGateHeld) {
        recordingsMaintenanceGate.release('start');
      }
      return buildQuitInProgressResponse();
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
        captureDir: null,
        recordingStarted: false,
        progressStage: 'initializing',
        stdoutRemainder: '',
        startupFailureMessage: null,
        startupFailureReason: null,
        desktopStartProblem: false,
        startupSettled: false,
        holdsCapture: request.countdownMs > 0,
        recorderReady: false,
        countdownOver: false,
        countdownHandle: null,
        lostSourceBeforeStart: null,
        onStdoutData: null,
        timeoutHandle: null,
      };

      const {
        startCancelled, settleStartupFailure, settleStartupCancelled, settleStartupStopped,
      } = createStartupSettlement({
        startAttempt, sessionId, attemptCancelGeneration, resolve,
      });

      recorderState.activeStartupCancelSettle = settleStartupCancelled;

      if (startCancelled()) {
        settleStartupCancelled();
        return;
      }

      try {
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

        const output = createOutputHandlers({ startAttempt, sessionId, startCancelled, resolve });
        const exit = createExitHandlers({
          startAttempt,
          sessionId,
          settleStartupFailure,
          settleStartupStopped,
          sendStructuredWarning: output.sendStructuredWarning,
          failActiveRecording: output.failActiveRecording,
        });
        connectRecorder({ startAttempt, output, exit });
        armCountdown({
          startAttempt, countdownMs: request.countdownMs, requestedAt, beginCaptureWhenDue: output.beginCaptureWhenDue,
        });

        armStartupTimeout({
          startAttempt,
          attemptCancelGeneration,
          // The countdown is not the recorder's time.
          timeout: request.countdownMs + resolveStartupTimeoutMs({
            captureMode: request.captureMode, isFirstRecording: options.isFirstRecording,
          }),
          settleStartupFailure,
        });
      } catch (error) {
        endHalfStartedRecorder({ startAttempt });
        settleStartupFailure(error?.message || 'Failed to start recording.');
      }
    });
  }

  return { startRecording };
}

module.exports = { createStartRecording };
