'use strict';

// Before a new transcript replaces speaker names or edited text the user is asked. What would be lost and
// the stamp over it come from Python (backend/meetings/transcript_replacement.py) and are passed on unchanged.

const TRANSCRIPT_CHANGED = 'TRANSCRIPT_CHANGED_DURING_ATTEMPT';

const TRANSCRIPT_CHANGED_MESSAGE = 'Speaker names or the transcript changed during transcription, so nothing was replaced. Select Retry to try again.';
const TRANSCRIPT_NOT_READABLE_MESSAGE = 'Couldn’t read the saved transcript, so nothing was started. Close other apps using it and try again.';
const WAITS_FOR_USER_MESSAGE = 'Replacing the transcript would lose speaker names or text edits. Open the recording in History to retry.';

function createTranscriptChangedError() {
  return Object.assign(new Error(TRANSCRIPT_CHANGED_MESSAGE), { code: TRANSCRIPT_CHANGED });
}

/** Whether Python refused the commit because the recording is no longer as it was when the attempt started. */
function isTranscriptChangedRefusal(error) {
  return String(error?.message || '').split(/\r?\n/).some((line) => line.trim() === TRANSCRIPT_CHANGED);
}

const removesHandwork = (replacement) => replacement?.speakerNameCount > 0 || replacement?.textEdited === true;

/** The reply that starts nothing, or null when nothing would be lost or this very state was accepted. */
function replacementRefusal(meeting, acceptedStamp) {
  const replacement = meeting.transcriptReplacement;
  if (replacement?.textReadable === false) {
    return { success: false, code: 'TRANSCRIPT_NOT_READABLE', error: TRANSCRIPT_NOT_READABLE_MESSAGE };
  }
  if (!removesHandwork(replacement) || acceptedStamp === replacement.stamp) return null;
  const { speakerNameCount, textEdited, stamp } = replacement;
  return { success: false, code: 'REPLACEMENT_NOT_CONFIRMED', replacement: { speakerNameCount, textEdited, stamp } };
}

/**
 * Whether a waiting recording must stay as it is until the user transcribes it. A recording that never had a
 * transcript is not looked up: it has no speaker names and no stored hash, so nothing can be lost.
 */
async function waitsForReplacementAnswer(meeting, { fs, lookupMeetingById }) {
  const hadTranscript = Object.keys(meeting.ai?.diarization?.speakerNames || {}).length > 0
    || meeting.transcriptionResult || meeting.captionsSourceTranscriptHash || meeting.captionsPath
    || fs.existsSync(String(meeting.audioPath || '').replace(/\.[^/.\\]+$/, '.captions.json'));
  if (!hadTranscript) return false;
  const replacement = (await lookupMeetingById(meeting.id, { withReplacement: true }))?.transcriptReplacement;
  return removesHandwork(replacement) || replacement?.textReadable === false;
}

module.exports = {
  TRANSCRIPT_CHANGED,
  WAITS_FOR_USER_MESSAGE,
  createTranscriptChangedError,
  isTranscriptChangedRefusal,
  replacementRefusal,
  waitsForReplacementAnswer,
};
