'use strict';

// Before a new transcript replaces speaker names, or text that is or may be edited, the user is asked. What would
// be lost and the stamp over it come from Python (backend/meetings/transcript_replacement.py), passed on unchanged.

const TRANSCRIPT_CHANGED = 'TRANSCRIPT_CHANGED_DURING_ATTEMPT';

const TRANSCRIPT_CHANGED_MESSAGE = 'Speaker names or the transcript changed during transcription, so nothing was replaced. Select Retry to try again.';
const TRANSCRIPT_NOT_READABLE_MESSAGE = 'Couldn’t read the saved transcript, so nothing was started. Close other apps using it and try again.';
const WAITS_FOR_USER_MESSAGE = 'Replacing the transcript could lose speaker names or text edits. Open the recording in History to retry.';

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
  if (!mayRemoveHandwork(replacement) || acceptedStamp === replacement.stamp) return null;
  const { speakerNameCount, textEdited, textMayBeEdited = false, stamp } = replacement;
  return {
    success: false, code: 'REPLACEMENT_NOT_CONFIRMED',
    replacement: { speakerNameCount, textEdited, textMayBeEdited, stamp },
  };
}

/**
 * Look up a waiting recording's transcript state for startup resume.
 * Returns `{ waitsForUser, replacementStamp }` so a resumed job carries the stamp it was checked against.
 */
async function inspectReplacementForResume(meeting, { lookupMeetingById }) {
  const replacement = (await lookupMeetingById(meeting.id, { withReplacement: true }))?.transcriptReplacement;
  const waitsForUser = mayRemoveHandwork(replacement) || replacement?.textReadable === false;
  return {
    waitsForUser,
    replacementStamp: !waitsForUser && typeof replacement?.stamp === 'string' && replacement.stamp ? replacement.stamp : null,
  };
}

async function waitsForReplacementAnswer(meeting, { lookupMeetingById }) {
  return (await inspectReplacementForResume(meeting, { lookupMeetingById })).waitsForUser;
}

module.exports = {
  TRANSCRIPT_CHANGED,
  WAITS_FOR_USER_MESSAGE,
  createTranscriptChangedError,
  isTranscriptChangedRefusal,
  replacementRefusal,
  inspectReplacementForResume,
  waitsForReplacementAnswer,
};
