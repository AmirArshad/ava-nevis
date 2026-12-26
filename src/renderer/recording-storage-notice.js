// The notice of the Record card after a recording that was not saved because storage was full.

/** A recorder creates its capture a little before the recording begins, and a slow device delays that. */
const CAPTURE_BEFORE_START_MS = 2 * 60 * 1000;

/**
 * The notice that is shown: `since`, from when on its capture can have been created, `capture`, the
 * start of that capture in the list of interrupted recordings, or null until it is listed, and
 * `promisesRecovery`, whether it says that the audio can be recovered.
 */
let storageNotice = null;
let storageNoticeListens = false;

/**
 * Tells a failure for space in the place of the general message and makes the screen idle. `logText`
 * is what the log says about it. Returns false, and does nothing, for every other failure.
 */
function reportStorageFailure(failure, logText) {
  const words = window.recordingStorageNoticeHelpers.describeStorageFailure(failure);
  if (!words) return false;
  // Without a known start no capture is taken for its own, and the notice stays until it is dismissed.
  const since = Number.isFinite(recordingStartTime) ? recordingStartTime - CAPTURE_BEFORE_START_MS : Infinity;
  // Before the screen is idle, because the recovery question can be waiting for that.
  storageNotice = { since, capture: null, promisesRecovery: failure.audioSafe === true };
  // Before the words, because this takes the storage alert of the recording away.
  setRecordingState('idle');
  addLog(logText, 'error');
  const text = document.createElement('span');
  text.textContent = words;
  const dismiss = createOutcomeButton('record-result-dismiss', '×', clearStorageNotice);
  dismiss.setAttribute('aria-label', 'Dismiss');
  const notice = document.createElement('div');
  notice.className = 'record-storage-unsaved';
  notice.append(text, dismiss);
  setRecordCardLine('storage', notice);
  if (!document.getElementById('record-tab')?.classList.contains('active')) showRecordingAlert(words);
  followStorageNoticeRecovery();
  return true;
}

/**
 * Whether the notice stands in for the recovery question. It says the same and what to do first, and
 * the banner has the button, so the question then counts as asked until the next launch. Without the
 * banner, or without the promise in the notice, the question is the only way back to the audio.
 */
function standsInForRecoveryQuestion() {
  if (!storageNotice?.promisesRecovery || !recoveryBannerEl || recoveryBannerEl.hidden || recoveryBannerPrimary?.hidden !== false) return false;
  recoveryPromptClaimHeld = false;
  recoveryState = { ...recoveryState, promptEligible: false };
  return true;
}

function clearStorageNotice() {
  if (!storageNotice) return;
  storageNotice = null;
  const hadFocus = ensureRecordCardLines().storage.contains(document.activeElement);
  setRecordCardLine('storage', null);
  if (hadFocus) recordBtn.focus();
}

/** Main can list the capture before it answers the stop, so the list is also read at once. */
function followStorageNoticeRecovery() {
  void checkStorageNoticeRecovery();
  if (storageNoticeListens || typeof window.electronAPI?.onRecordingRecoveryStateChanged !== 'function') return;
  storageNoticeListens = true;
  registerCleanup(window.electronAPI.onRecordingRecoveryStateChanged(checkStorageNoticeRecovery));
}

/** The notice goes when its capture was in the list and is in it no longer. */
async function checkStorageNoticeRecovery() {
  if (!storageNotice) return;
  try {
    await queryRecordingRecoveryState();
  } catch (error) {
    console.warn('Could not check whether the recording was recovered:', error);
    return;
  }
  const { status, candidates, failed = [] } = recoveryState || {};
  if (!storageNotice || !Array.isArray(candidates)) return;
  // While main looks or recovers, and after it could not look, the list proves nothing.
  if (!['available', 'error', 'idle'].includes(status) || failed.some((entry) => entry?.code === 'DISCOVERY_FAILED')) return;
  const starts = candidates.map((candidate) => Date.parse(candidate?.startedAtIso)).filter((start) => start >= storageNotice.since);
  const { capture } = storageNotice;
  if (capture !== null && !starts.includes(capture)) {
    clearStorageNotice();
    return;
  }
  // The newest: a start that was tried again can have left an earlier one.
  if (starts.length > 0) storageNotice.capture = Math.max(...starts);
}

// A start that fails leaves the notice, because its audio still waits to be recovered.
onRecordingStateChange((state) => {
  if (state === 'recording') clearStorageNotice();
});
