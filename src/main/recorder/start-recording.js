'use strict';

/**
 * Starts a recording: checks the request, waits for admission, opens the session, spawns the
 * recorder and answers when it is ready, failed or discarded.
 */

const os = require('os');
const { resolveTranscriptionRequest } = require('../transcription-engine-resolver');
const {
  getRecorderCloseAction,
  getRecorderEventAction,
  normalizeRecordingStopPayload,
  parseRecorderStdoutChunk,
  buildRecorderBusyResponse,
  isRecorderBusy,
} = require('../../main-process-helpers');

function createStartRecording(context) {
  const {
    LATE_DESKTOP_FAILURE_WARNING_CODES,
    normalizeCaptureMode,
    resolveRecorderDeviceArgs,
    app,
    path,
    fs,
    powerSaveBlocker,
    pythonConfig,
    spawnTrackedPython,
    sendToRenderer,
    assertTrustedRendererSender,
    getMainWindow,
    isQuitCommitted,
    isRecordingsScanInProgress,
    recordingStartupTimeoutMs,
    recordingsMaintenanceGate,
    resolveRecorderModule,
    getTranscriptionTargetOptions,
    recorderState,
    startDiskSpaceMonitor,
    publishCaptureState,
    discoverInterruptedCaptures,
    clearRecordingRuntimeState,
    attachCapturedTranscriptionSelection,
    cancelRecordingProcess,
    persistRecoveredRecordingAfterUnexpectedExit,
  } = context;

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

    // Note: audio_recorder.py will compress and save as .opus, not .wav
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

      const sendInitProgress = (stage, message) => {
        startAttempt.progressStage = stage;
        sendToRenderer('recording-init-progress', { stage, message });
      };

      const failActiveRecording = (warning) => {
        const payload = {
          type: warning.type || 'recorder_exited',
          code: warning.code || 'RECORDER_EXITED',
          message: warning.message,
          help: warning.help,
          level: warning.level || 'error',
          sessionId,
        };

        if (recorderState.pythonProcess === startAttempt.proc) {
          clearRecordingRuntimeState('recording failed', {
            expectedProcess: startAttempt.proc,
            expectedSessionId: sessionId,
          });
        }

        sendToRenderer('recording-warning', payload);
        sendToRenderer('recording-failed', {
          sessionId,
          message: payload.message,
          code: payload.code,
          help: payload.help,
        });
        sendToRenderer('recording-progress', payload.message);
        if (payload.help) {
          sendToRenderer('recording-progress', payload.help);
        }
      };

      const sendStructuredWarning = (warning, level = 'warning') => {
        const message = warning.message || warning.error || 'Recorder warning';
        const payload = {
          type: warning.type || (warning.code ? warning.code.toLowerCase() : level),
          code: warning.code,
          message,
          help: warning.help,
          level,
          sessionId,
        };

        if (
          warning.code
          && LATE_DESKTOP_FAILURE_WARNING_CODES.has(warning.code)
          && recorderState.pythonProcess === startAttempt.proc
          && recorderState.activeRecordingSessionId === sessionId
          && !recorderState.activeDesktopDegraded
        ) {
          recorderState.activeDesktopDegraded = true;
          recorderState.activeMutedSources = { ...recorderState.activeMutedSources, desktop: false };
          recorderState.pendingMuteAcks.desktop = 0;
          if (recorderState.publishedCaptureState.state === 'recording') {
            publishCaptureState('recording', sessionId, recorderState.recordingStartTime);
          }
          sendToRenderer('recording-mute-state-changed', {
            sessionId,
            mutedSources: { ...recorderState.activeMutedSources },
            source: 'desktop',
            muted: false,
            desktopDegraded: true,
          });
        }

        sendToRenderer('recording-warning', payload);
        sendToRenderer('recording-progress', message);
        if (payload.help) {
          sendToRenderer('recording-progress', payload.help);
        }

        return payload;
      };

      const markRecordingStarted = (message = 'Recording started!') => {
        // Ignore late stdout after this attempt settled, and ignore events from
        // a superseded child/session (startup timeout then retry).
        if (
          startAttempt.recordingStarted
          || startAttempt.startupSettled
          || recorderState.pythonProcess !== startAttempt.proc
          || recorderState.activeRecordingSessionId !== sessionId
        ) {
          return;
        }

        if (startCancelled()) {
          // Discard won during startup — do not publish recording / resolve success.
          return;
        }

        startAttempt.recordingStarted = true;
        recorderState.recordingStartTime = Date.now();
        publishCaptureState('recording', sessionId, recorderState.recordingStartTime);

        // Heartbeat monitor: warn once per stall episode (not every 5s).
        recorderState.lastLevelUpdate = Date.now();
        recorderState.heartbeatLostWarningActive = false;
        recorderState.recordingHeartbeat = setInterval(() => {
          const timeSinceUpdate = Date.now() - recorderState.lastLevelUpdate;

          // If no audio level updates for 10 seconds, something is wrong
          if (timeSinceUpdate > 10000 && recorderState.pythonProcess === startAttempt.proc && !startAttempt.proc.killed) {
            if (!recorderState.heartbeatLostWarningActive) {
              recorderState.heartbeatLostWarningActive = true;
              console.error(`Recording heartbeat lost - no audio levels for ${timeSinceUpdate / 1000}s`);
              sendToRenderer('recording-warning', {
                type: 'heartbeat_lost',
                sessionId,
                message: 'Recording may have stopped unexpectedly. No audio data received for 10+ seconds.'
              });
            }
            // Continue monitoring - don't auto-kill, let user decide
          }
        }, 5000);

        // Periodic free-space checks; warn only on threshold escalation.
        startDiskSpaceMonitor(sessionId);

        sendInitProgress('started', message);
        startAttempt.startupSettled = true;
        recorderState.activeStartupCancelSettle = null;
        resolve({
          success: true,
          message: 'Recording started',
          sessionId,
          startedAt: recorderState.recordingStartTime,
          desktopDegraded: Boolean(recorderState.activeDesktopDegraded),
        });
      };

      // PERFORMANCE FIX: Throttle audio level updates to reduce IPC overhead
      // Only send updates if window is visible AND we haven't sent one recently
      let lastLevelSentTime = 0;
      const LEVEL_UPDATE_THROTTLE_MS = 100; // Max 10 updates/sec instead of 20

      startAttempt.onStdoutData = (data) => {
        const parsedChunk = parseRecorderStdoutChunk(data.toString(), startAttempt.stdoutRemainder);
        startAttempt.stdoutRemainder = parsedChunk.remainder;

        for (const message of parsedChunk.messages) {
          switch (message.kind) {
            case 'levels': {
              recorderState.lastLevelUpdate = Date.now();
              // Levels resumed — allow a fresh warning if the stall returns.
              recorderState.heartbeatLostWarningActive = false;

              const now = Date.now();
              const shouldSendUpdate = (now - lastLevelSentTime) >= LEVEL_UPDATE_THROTTLE_MS;

              const levelsWindow = getMainWindow();
              if (shouldSendUpdate && levelsWindow && !levelsWindow.isMinimized() && levelsWindow.isVisible()) {
                sendToRenderer('audio-levels', { ...message.payload, sessionId });
                lastLevelSentTime = now;
              }
              break;
            }

            case 'event': {
              const eventAction = getRecorderEventAction(message.payload);

              if (eventAction.initProgress) {
                sendInitProgress(eventAction.initProgress.stage, eventAction.initProgress.message);
              }

              if (eventAction.warning) {
                sendStructuredWarning(eventAction.warning);
              }

              if (eventAction.muteState && recorderState.pythonProcess === startAttempt.proc && recorderState.activeRecordingSessionId === sessionId) {
                const ackSource = eventAction.muteState.source === 'mic' || eventAction.muteState.source === 'desktop'
                  ? eventAction.muteState.source
                  : null;
                if (ackSource && recorderState.pendingMuteAcks[ackSource] > 0) {
                  recorderState.pendingMuteAcks[ackSource] -= 1;
                }
                const staleAckForSource = Boolean(ackSource && recorderState.pendingMuteAcks[ackSource] > 0);
                recorderState.activeMutedSources = {
                  mic: recorderState.pendingMuteAcks.mic > 0
                    ? recorderState.activeMutedSources.mic
                    : Boolean(eventAction.muteState.micMuted),
                  desktop: recorderState.activeDesktopDegraded
                    ? false
                    : (recorderState.pendingMuteAcks.desktop > 0
                      ? recorderState.activeMutedSources.desktop
                      : Boolean(eventAction.muteState.desktopMuted)),
                };
                if (!staleAckForSource) {
                  if (recorderState.publishedCaptureState.state === 'recording') {
                    publishCaptureState('recording', sessionId, recorderState.recordingStartTime);
                  }
                  sendToRenderer('recording-mute-state-changed', {
                    sessionId,
                    mutedSources: { ...recorderState.activeMutedSources },
                    source: eventAction.muteState.source,
                    muted: Boolean(eventAction.muteState.muted),
                    desktopDegraded: Boolean(recorderState.activeDesktopDegraded),
                  });
                }
              }

              if (eventAction.recordingStartedMessage) {
                if (
                  recorderState.activeCaptureMode !== 'mic-only'
                  && message.payload?.desktopStatus === 'unavailable'
                  && recorderState.pythonProcess === startAttempt.proc
                  && recorderState.activeRecordingSessionId === sessionId
                ) {
                  recorderState.activeDesktopDegraded = true;
                }
                markRecordingStarted(eventAction.recordingStartedMessage);
              } else if (eventAction.progressMessage) {
                sendToRenderer('recording-progress', eventAction.progressMessage);
              }
              break;
            }

            case 'warning':
              sendStructuredWarning(message.payload, 'warning');
              break;

            case 'error': {
              const errorPayload = sendStructuredWarning({
                code: message.payload.code,
                message: message.payload.message || message.payload.error,
                help: message.payload.help,
                type: message.payload.type,
              }, 'error');

              if (!startAttempt.recordingStarted && !startAttempt.startupFailureMessage) {
                startAttempt.startupFailureMessage = errorPayload.message;
              }
              startAttempt.progressStage = 'error';
              break;
            }

            case 'status':
              if (message.payload.message) {
                sendToRenderer('recording-progress', message.payload.message);
              }
              break;

            case 'text':
              sendToRenderer('recording-progress', message.payload.message);
              break;

            case 'result': {
              // Stash for unexpected_exit recovery when stop buffer is absent.
              const normalizedLive = normalizeRecordingStopPayload(message.payload, {
                existsSync: fs.existsSync,
              });
              if (normalizedLive && !normalizedLive.error) {
                recorderState.lastLiveRecorderResult = attachCapturedTranscriptionSelection(
                  normalizedLive,
                  recorderState.activeCaptureTranscriptionRequest,
                  recorderState.activeCaptureAudioOnly,
                );
              }
              break;
            }

            case 'json':
              if (message.payload.message) {
                sendToRenderer('recording-progress', message.payload.message);
              }
              break;

            default:
              break;
          }
        }
      };
      startAttempt.proc.stdout.on('data', startAttempt.onStdoutData);

      startAttempt.proc.stderr.on('data', (data) => {
        const output = data.toString();
        console.log(`Python status: ${output}`);
      });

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

      startAttempt.proc.on('close', handleProcessClosed);

      startAttempt.proc.on('error', (spawnError) => {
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
      });

      armStartupTimeout({ startAttempt, attemptCancelGeneration, isFirstRecording, settleStartupFailure });
      } catch (error) {
        settleStartupFailure(error?.message || 'Failed to start recording.');
      }
    });
  }

  return { startRecording };
}

module.exports = { createStartRecording };
