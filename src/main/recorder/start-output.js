'use strict';

/**
 * Reads the output of a recorder that is starting or running: levels, events, warnings and
 * results from stdout, the move to `recording`, and the messages the renderer gets for them.
 */

const path = require('node:path');

const {
  getRecorderEventAction,
  normalizeRecordingStopPayload,
  parseRecorderStdoutChunk,
} = require('../../main-process-helpers');
const { readTrackRates } = require('../../main-process/recording-space-helpers');
const { describeStorageFailure } = require('../../renderer/recording-storage-notice-helpers');
const { describeFailureNotice, describeRecordingWarning } = require('../../renderer/recording-outcome-helpers');

/**
 * Audio that the user expects is no longer recorded. The recorder reports each loss once.
 * DESKTOP_CALLBACK_STALLED is not here: Windows also sends no desktop audio while nothing plays.
 */
const LOST_SOURCE_TITLES = {
  MIC_NO_DATA: 'AvaNevis lost the microphone',
  MIC_CALLBACK_STALLED: 'AvaNevis lost the microphone',
};
const HEARTBEAT_INTERVAL_MS = 5000;

function createStartOutput(context) {
  const {
    LATE_DESKTOP_FAILURE_WARNING_CODES,
    fs,
    monotonicNow,
    sendToRenderer,
    getMainWindow,
    recorderState,
    startDiskSpaceMonitor,
    publishCaptureState,
    clearRecordingRuntimeState,
    attachCapturedTranscriptionSelection,
    takeSelectionAnswer,
    notifyWhenAway,
  } = context;

  /** The output functions of one start attempt. */
  function createOutputHandlers({ startAttempt, sessionId, startCancelled, resolve }) {
    const alertedDesktopFailureCodes = new Set();

    const sendInitProgress = (stage, message) => {
      startAttempt.progressStage = stage;
      sendToRenderer('recording-init-progress', { stage, message });
    };

    const failActiveRecording = (warning, shortage = {}) => {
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
      const failure = { sessionId, message: payload.message, code: payload.code, help: payload.help, ...shortage };
      sendToRenderer('recording-failed', failure);
      // The recorder's own text is for the page's log, which has it from the two events above.
      notifyWhenAway({ title: 'AvaNevis stopped recording', body: describeStorageFailure(failure) || describeFailureNotice(failure) });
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
      if (!startAttempt.recordingStarted && /^(DESKTOP_|NO_DESKTOP_)/.test(warning.code || '')) {
        startAttempt.desktopStartProblem = true;
      }
      let lostSourceTitle = LOST_SOURCE_TITLES[warning.code] || null;
      if (lostSourceTitle && !startAttempt.recordingStarted) {
        // Told with the start of the recording, if there is one.
        startAttempt.lostSourceBeforeStart = warning;
        lostSourceTitle = null;
      }

      if (
        warning.code
        && LATE_DESKTOP_FAILURE_WARNING_CODES.has(warning.code)
        && recorderState.pythonProcess === startAttempt.proc
        && recorderState.activeRecordingSessionId === sessionId
      ) {
        if (!recorderState.activeDesktopDegraded) {
          recorderState.activeDesktopDegraded = true;
          recorderState.activeDesktopFailed = true;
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
        if (!alertedDesktopFailureCodes.has(warning.code)) {
          alertedDesktopFailureCodes.add(warning.code);
          if (startAttempt.recordingStarted) {
            lostSourceTitle = 'AvaNevis lost desktop audio';
          }
        }
      }

      if (lostSourceTitle) {
        payload.alert = true;
        notifyWhenAway({
          title: lostSourceTitle,
          body: LATE_DESKTOP_FAILURE_WARNING_CODES.has(warning.code)
            ? describeRecordingWarning(payload, LATE_DESKTOP_FAILURE_WARNING_CODES) : message,
        });
      }
      // The page writes this in its activity log, so it does not go out as `recording-progress` as well:
      // that is shown as the status, and the text of a warning can be an exception's.
      sendToRenderer('recording-warning', payload);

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
      // Without a reported problem the user chose to record without desktop audio.
      const desktopFailedToStart = recorderState.activeDesktopDegraded && startAttempt.desktopStartProblem;
      if (desktopFailedToStart) recorderState.activeDesktopFailed = true;
      if (desktopFailedToStart) {
        notifyWhenAway({
          title: 'Desktop audio is not recorded',
          body: 'Desktop audio could not be started. This recording has only your microphone.',
        });
      }
      recorderState.recordingStartTime = Date.now();
      recorderState.recordingStartedAtMonotonicMs = monotonicNow();
      publishCaptureState('recording', sessionId, recorderState.recordingStartTime);

      // Heartbeat monitor: warn once per stall episode (not every 5s).
      recorderState.lastLevelUpdate = Date.now();
      recorderState.heartbeatLostWarningActive = false;
      let lastCheck = Date.now();
      recorderState.recordingHeartbeat = setInterval(() => {
        const now = Date.now();
        if (now - lastCheck > HEARTBEAT_INTERVAL_MS * 2) {
          // This check itself is late: the computer slept, and the recorder with it.
          recorderState.lastLevelUpdate = now;
        }
        lastCheck = now;
        const timeSinceUpdate = now - recorderState.lastLevelUpdate;

        // If no audio level updates for 10 seconds, something is wrong
        if (timeSinceUpdate > 10000 && recorderState.pythonProcess === startAttempt.proc && !startAttempt.proc.killed) {
          if (!recorderState.heartbeatLostWarningActive) {
            recorderState.heartbeatLostWarningActive = true;
            console.error(`Recording heartbeat lost - no audio levels for ${timeSinceUpdate / 1000}s`);
            const lostMessage = 'Recording may have stopped unexpectedly. No audio data received for 10+ seconds.';
            sendToRenderer('recording-warning', {
              type: 'heartbeat_lost',
              sessionId,
              message: lostMessage,
              alert: true,
            });
            notifyWhenAway({ title: 'AvaNevis may have stopped recording', body: lostMessage });
          }
          // Continue monitoring - don't auto-kill, let user decide
        }
      }, HEARTBEAT_INTERVAL_MS);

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
        ...(desktopFailedToStart ? { desktopFailedToStart } : {}),
      });
      if (startAttempt.lostSourceBeforeStart) {
        sendStructuredWarning(startAttempt.lostSourceBeforeStart);
      }
    };

    /** Lets a held recorder keep audio once it is ready and the countdown is over. */
    const beginCaptureWhenDue = () => {
      if (
        !startAttempt.recorderReady
        || !startAttempt.countdownOver
        || startAttempt.startupSettled
        || recorderState.pythonProcess !== startAttempt.proc
        || startCancelled()
        || recorderState.stopCommandSent
      ) {
        return;
      }
      try {
        startAttempt.proc.stdin.write('begin_capture\n');
      } catch (error) {
        // The start time-out ends a recorder that does not begin.
        console.warn('Could not tell the recorder to begin:', error?.message || error);
      }
    };

    /** The only source is gone. The recorder saves what it has and ends, without a stop from here. */
    const markRecordingEnding = () => {
      if (!startAttempt.recordingStarted || recorderState.publishedCaptureState.state !== 'recording') {
        return;
      }
      // A recorder that saves sends no levels, so its silence means nothing.
      clearInterval(recorderState.recordingHeartbeat);
      recorderState.recordingHeartbeat = null;
      publishCaptureState('stopping', sessionId, recorderState.recordingStartTime);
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

    // Progress is shown as the status while saving. A line that is not one of our stages is for the log only.
    const sendRecorderLine = (message) => sendToRenderer('recording-progress', { message, logOnly: true });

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

            if (message.payload?.event === 'transcription_selection_changed'
              && recorderState.pythonProcess === startAttempt.proc && recorderState.activeRecordingSessionId === sessionId) {
              takeSelectionAnswer(message.payload);
            }

            if (message.payload?.event === 'recording_started') {
              recorderState.activeTrackRates = readTrackRates(message.payload.bytesPerSecond);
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
              if (startAttempt.holdsCapture && message.payload.event === 'recording_started') {
                startAttempt.recorderReady = true;
                beginCaptureWhenDue();
              } else {
                markRecordingStarted(eventAction.recordingStartedMessage);
              }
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
              // The page chooses its sentence by this. A recorder with one general code names the cause beside it.
              startAttempt.startupFailureReason = message.payload.cause || errorPayload.code;
            }
            startAttempt.progressStage = 'error';
            if (errorPayload.code === 'DESKTOP_ONLY_SOURCE_LOST') {
              markRecordingEnding();
            }
            break;
          }

          case 'status':
            if (message.payload.message) {
              sendRecorderLine(message.payload.message);
            }
            break;

          case 'text':
            sendRecorderLine(message.payload.message);
            break;

          case 'result': {
            // Stash for unexpected_exit recovery when stop buffer is absent.
            const normalizedLive = normalizeRecordingStopPayload(message.payload, {
              existsSync: fs.existsSync,
            });
            if (normalizedLive && !normalizedLive.error) {
              if (normalizedLive.audioPath) recorderState.deliveredAudioNames.add(path.basename(normalizedLive.audioPath));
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
              sendRecorderLine(message.payload.message);
            }
            break;

          default:
            break;
        }
      }
    };

    return { onStdoutData, sendStructuredWarning, failActiveRecording, beginCaptureWhenDue };
  }

  return { createOutputHandlers };
}

module.exports = { createStartOutput };
