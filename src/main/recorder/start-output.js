'use strict';

/**
 * Reads the output of a recorder that is starting or running: levels, events, warnings and
 * results from stdout, the move to `recording`, and the messages the renderer gets for them.
 */

const {
  getRecorderEventAction,
  normalizeRecordingStopPayload,
  parseRecorderStdoutChunk,
} = require('../../main-process-helpers');

function createStartOutput(context) {
  const {
    LATE_DESKTOP_FAILURE_WARNING_CODES,
    fs,
    sendToRenderer,
    getMainWindow,
    recorderState,
    startDiskSpaceMonitor,
    publishCaptureState,
    clearRecordingRuntimeState,
    attachCapturedTranscriptionSelection,
  } = context;

  /** The output functions of one start attempt. */
  function createOutputHandlers({ startAttempt, sessionId, startCancelled, resolve }) {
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

      if (startCancelled() || recorderState.stopCommandSent) {
        // Discard or Stop won during startup. The close of the recorder answers the start.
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

    const applySourceMuteAck = (eventAction) => {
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
    };

    // PERFORMANCE FIX: Throttle audio level updates to reduce IPC overhead
    // Only send updates if window is visible AND we haven't sent one recently
    let lastLevelSentTime = 0;
    const LEVEL_UPDATE_THROTTLE_MS = 100; // Max 10 updates/sec instead of 20

    const onStdoutData = (data) => {
      // An older recorder that is still closing must not count for the newer recording.
      if (recorderState.pythonProcess !== startAttempt.proc || recorderState.activeRecordingSessionId !== sessionId) {
        return;
      }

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
              applySourceMuteAck(eventAction);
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

    return { onStdoutData, sendStructuredWarning, failActiveRecording };
  }

  return { createOutputHandlers };
}

module.exports = { createStartOutput };
