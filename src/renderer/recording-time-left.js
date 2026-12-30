// The recording time left in the head of the Record card, and the alert for storage that is almost full.
// Main knows the formats, the space that Stop needs and the levels. This only asks and shows, and it never
// stops or refuses a recording.

const TIME_LEFT_IDLE_MS = 60 * 1000;
const TIME_LEFT_RECORDING_MS = 30 * 1000;
/** Until the page knows whether something is being recorded. Nothing announces that moment. */
const TIME_LEFT_HYDRATION_MS = 1000;

let timeLeftTimer = null;
/** The newest request. An answer to an older one is dropped. */
let timeLeftRequest = 0;
/** The newest request has no usable answer yet. */
let timeLeftAwaited = false;
/** What was asked last: the capture mode and the devices of a recording that would start now. */
let timeLeftQuestion = null;
/** The alert that is shown: the node with its time, and whether the last minute was announced. */
let storageAlert = null;

/** Shows what main said, or nothing for null. */
function showRecordingTimeLeft(source) {
  const { secondsLeft, isCritical } = window.recordingTimeLeftHelpers.readTimeLeft(source);
  // At critical storage the alert has the time, and the head of the card does not repeat it.
  const hasAlert = isCritical && recordingState === 'recording';
  setRecordCardLine('timeLeft', hasAlert ? '' : window.recordingTimeLeftHelpers.formatSpaceLeft(secondsLeft));
  showStorageAlert(hasAlert ? secondsLeft : null);
}

/**
 * The alert is announced when it appears and once more in the last minute. In between its time changes
 * on the screen only: from the first change on, that node is no live region.
 */
function showStorageAlert(secondsLeft) {
  const alert = window.recordingTimeLeftHelpers.describeStorageAlert(secondsLeft);
  if (!alert) {
    // Without an alert, the place can hold the notice about a recording that was not saved.
    if (storageAlert) setRecordCardLine('storage', null);
    storageAlert = null;
  } else if (!storageAlert || (alert.isLastMinute && !storageAlert.saidLastMinute)) {
    const time = document.createElement('span');
    time.textContent = alert.timeLeft;
    storageAlert = { time, saidLastMinute: alert.isLastMinute };
    setRecordCardLine('storage', [alert.before, time, alert.after]);
  } else if (storageAlert.time.textContent !== alert.timeLeft) {
    storageAlert.time.setAttribute('aria-live', 'off');
    storageAlert.time.textContent = alert.timeLeft;
  }
}

/** Ends the asking, and drops an answer that is still to come. */
function stopAskingTimeLeft() {
  clearTimeout(timeLeftTimer);
  timeLeftTimer = null;
  timeLeftRequest += 1;
  timeLeftAwaited = false;
}

/** Asks now and then again and again, while the page is visible and Ready or recording. Not once a recording has lost its only source. */
function askRecordingTimeLeft() {
  // The time from before must not stand when a whole interval brought no answer.
  if (timeLeftAwaited) showRecordingTimeLeft(null);
  stopAskingTimeLeft();
  const isRecording = recordingState === 'recording';
  if (document.hidden || isCaptureEnded() || !(isRecording || recordingState === 'idle') || typeof window.electronAPI?.getRecordingTimeLeft !== 'function') return;
  if (!isRecording && !recordingHydrated) {
    if (!recordingHydrationFailed) timeLeftTimer = setTimeout(askRecordingTimeLeft, TIME_LEFT_HYDRATION_MS);
    return;
  }
  timeLeftTimer = setTimeout(askRecordingTimeLeft, isRecording ? TIME_LEFT_RECORDING_MS : TIME_LEFT_IDLE_MS);
  void requestRecordingTimeLeft(isRecording);
}

function readTimeLeftQuestion() {
  return {
    captureMode: getDefaultCaptureMode(),
    micId: toOpaqueDeviceId(micSelect.value),
    loopbackId: toOpaqueDeviceId(desktopSelect.value),
  };
}

async function requestRecordingTimeLeft(isRecording) {
  const request = timeLeftRequest;
  timeLeftAwaited = true;
  timeLeftQuestion = readTimeLeftQuestion();
  let reply = null;
  try {
    reply = await window.electronAPI.getRecordingTimeLeft(timeLeftQuestion);
  } catch (error) {
    console.warn('Could not read the recording time left:', error);
  }
  // Every change of the state, of the mode, of a device and of the visibility makes a new request.
  if (request !== timeLeftRequest) return;
  const isAnswer = reply?.success === true;
  // Main can still, or already, speak of another recording than the page.
  if (isAnswer && !(isRecording ? isRunningRecording(reply.sessionId) : reply.sessionId == null)) return;
  timeLeftAwaited = false;
  showRecordingTimeLeft(isAnswer ? reply : null);
}

function isRunningRecording(sessionId) {
  return sessionId != null && sessionId === activeRecordingSessionId;
}

/** Main warns by itself when the level gets worse while recording. */
function takeDiskSpaceWarning(warning) {
  if (recordingState !== 'recording' || !isRunningRecording(warning.sessionId)) return;
  timeLeftAwaited = false;
  showRecordingTimeLeft(warning);
}

onRecordingStateChange((state, previousState) => {
  if (state === previousState) return;
  if (state === 'starting' || state === 'countdown' || state === 'initializing') {
    // The time from before the start stays until the recording has its own.
    stopAskingTimeLeft();
    return;
  }
  showRecordingTimeLeft(null);
  askRecordingTimeLeft();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopAskingTimeLeft();
    return;
  }
  // The alert waits for the answer, so that it is not announced again when it still holds.
  if (recordingState === 'idle' || recordingState === 'recording') setRecordCardLine('timeLeft', '');
  askRecordingTimeLeft();
});

/** Asks again at once when a start would now record something else than what was asked about. */
function refreshTimeLeftForChoice() {
  if (recordingState !== 'idle' || !timeLeftQuestion) return;
  if (JSON.stringify(readTimeLeftQuestion()) === JSON.stringify(timeLeftQuestion)) return;
  showRecordingTimeLeft(null);
  askRecordingTimeLeft();
}

// Settings and first-run setup each have controls for the capture mode and the microphone. Both have taken over the
// choice when the change arrives here. Device lists that are filled by code send no change: applySavedSettings calls.
document.addEventListener('change', refreshTimeLeftForChoice);
