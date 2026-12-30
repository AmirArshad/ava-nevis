'use strict';

// Before a new transcript replaces speaker names, or text that is or may be edited, the user is asked. What would
// be lost and the stamp over it come from Python (backend/meetings/transcript_replacement.py), passed on unchanged.

const TRANSCRIPT_CHANGED = 'TRANSCRIPT_CHANGED_DURING_ATTEMPT';

const TRANSCRIPT_CHANGED_MESSAGE = 'Speaker names or the transcript changed during transcription, so nothing was replaced. Select Retry to try again.';
const TRANSCRIPT_NOT_READABLE_MESSAGE = 'Couldn’t read the saved transcript, so nothing was started. Close other apps using it and try again.';
const TRANSCRIPT_IS_NEWER_MESSAGE = 'This recording got a new transcript meanwhile, so nothing was started. Look at it first, then try again.';
const WAITS_FOR_USER_MESSAGE = 'Replacing the transcript could lose speaker names or text edits. Open the recording in Library to retry.';
const MISSING_WAITS_FOR_USER_MESSAGE = 'The transcript file is missing. Open the recording in Library to retry.';

function createTranscriptChangedError() {
  return Object.assign(new Error(TRANSCRIPT_CHANGED_MESSAGE), { code: TRANSCRIPT_CHANGED });
}

/** Whether Python refused the commit because the recording is no longer as it was when the attempt started. */
function isTranscriptChangedRefusal(error) {
  return String(error?.message || '').split(/\r?\n/).some((line) => line.trim() === TRANSCRIPT_CHANGED);
}

const mayRemoveHandwork = (replacement) => replacement?.speakerNameCount > 0
  || replacement?.textEdited === true || replacement?.textMayBeEdited === true;

/** The reply that starts nothing, or null when nothing can be lost or this very state was accepted. */
function replacementRefusal(meeting, acceptedStamp) {
  const replacement = meeting.transcriptReplacement;
  if (replacement?.textReadable === false) {
    return { success: false, code: 'TRANSCRIPT_NOT_READABLE', error: TRANSCRIPT_NOT_READABLE_MESSAGE };
  }
  const textMissing = replacement?.textMissing === true;
  if (!(textMissing || mayRemoveHandwork(replacement)) || acceptedStamp === replacement.stamp) return null;
  const { speakerNameCount, textEdited, textMayBeEdited = false, stamp } = replacement;
  return {
    success: false, code: 'REPLACEMENT_NOT_CONFIRMED',
    replacement: { speakerNameCount, textEdited, textMayBeEdited, textMissing, stamp },
  };
}

/**
 * The reply that starts nothing, because the recording has another transcript than the one that the page shows.
 * `shownAttemptId` is the attempt that made the transcript on the page, '' when it shows none. A caller that says
 * nothing is not checked, and a yes to this very state counts more than what the page knew before.
 */
function newerTranscriptRefusal(meeting, { shownAttemptId, replacementStamp } = {}) {
  if (typeof shownAttemptId !== 'string' || shownAttemptId === String(meeting.transcriptionResult?.attemptId || '')) return null;
  if (replacementStamp && replacementStamp === meeting.transcriptReplacement?.stamp) return null;
  return { success: false, code: 'TRANSCRIPT_IS_NEWER', error: TRANSCRIPT_IS_NEWER_MESSAGE };
}

/** Whether the record shows that the recording had a transcript, and not only the note that waits for one. */
const hadTranscript = (meeting) => Boolean(meeting?.transcriptionResult || meeting?.ai?.diarization || meeting?.ai?.summary);

/**
 * Look up a waiting recording's transcript state for startup resume.
 * Returns `{ waitsForUser, message, replacementStamp }` so a resumed job carries the stamp it was checked against.
 * It never answers the question about a missing transcript file. A first transcription has none to miss.
 */
async function inspectReplacementForResume(meeting, { lookupMeetingById }) {
  const replacement = (await lookupMeetingById(meeting.id, { withReplacement: true }))?.transcriptReplacement;
  const isMissing = replacement?.textMissing === true && hadTranscript(meeting);
  const waitsForUser = isMissing || mayRemoveHandwork(replacement) || replacement?.textReadable === false;
  return {
    waitsForUser,
    message: isMissing ? MISSING_WAITS_FOR_USER_MESSAGE : WAITS_FOR_USER_MESSAGE,
    replacementStamp: !waitsForUser && typeof replacement?.stamp === 'string' && replacement.stamp ? replacement.stamp : null,
  };
}

module.exports = {
  TRANSCRIPT_CHANGED,
  createTranscriptChangedError,
  isTranscriptChangedRefusal,
  newerTranscriptRefusal,
  replacementRefusal,
  inspectReplacementForResume,
};
