'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getMeetingTranscriptionStatusMessage,
  getSummarySetupClarityText,
  shouldPromptSpeakerNamesBeforeSummary,
  haveSummarySpeakerNamesChanged,
  isMeetingTranscriptionRetryable,
  shouldAbortSummaryGenerationAfterPreflight,
} = require('../../src/renderer/summary-ui-helpers');

test('isMeetingTranscriptionRetryable only for failed or pending', () => {
  assert.equal(isMeetingTranscriptionRetryable({ transcriptionStatus: 'failed' }), true);
  assert.equal(isMeetingTranscriptionRetryable({ transcriptionStatus: 'pending' }), true);
  assert.equal(isMeetingTranscriptionRetryable({ transcriptionStatus: 'completed' }), false);
  assert.equal(isMeetingTranscriptionRetryable(null), false);
});

test('getMeetingTranscriptionStatusMessage covers failed, pending, and completed', () => {
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'boom' }),
    'Transcription failed: boom',
  );
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed' }),
    'Transcription failed for this recording.',
  );
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'pending' }),
    'This recording has not been transcribed yet.',
  );
  assert.equal(getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'completed' }), '');
});

test('getMeetingTranscriptionStatusMessage turns stored Parakeet failure codes into next steps', () => {
  const repair = getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'PARAKEET_ARTIFACT_INVALID' });
  assert.match(repair, /^Transcription failed\. .*run Repair, then retry this recording\.$/);
  assert.doesNotMatch(repair, /PARAKEET_/);
  const gpu = getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'PARAKEET_GPU_UNAVAILABLE' });
  assert.match(gpu, /does not switch to CPU on its own/);
  for (const code of [
    'PARAKEET_RUNTIME_INVALID', 'PARAKEET_SELECTION_UNAVAILABLE', 'PARAKEET_NOT_INSTALLED',
    'PARAKEET_UNSUPPORTED_LANGUAGE', 'WHISPER_RETIRED',
  ]) {
    const message = getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: code });
    assert.doesNotMatch(message, /PARAKEET_|WHISPER_/);
    // Whisper is gone (H-2): no failure guidance may point the user to it.
    assert.doesNotMatch(message, /retry with Whisper|or Whisper|Transcription engine/i);
  }
  assert.match(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'PARAKEET_UNSUPPORTED_LANGUAGE' }),
    /25 European languages\. Existing transcripts stay readable, searchable and exportable\.$/,
  );
  assert.match(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'WHISPER_RETIRED' }),
    /replaced by Parakeet v3/,
  );
  // Inherited keys and unknown codes keep the original text.
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'toString' }),
    'Transcription failed: toString',
  );
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'PARAKEET_OUT_OF_MEMORY' }),
    'Transcription failed: PARAKEET_OUT_OF_MEMORY',
  );
  assert.equal(getMeetingTranscriptionStatusMessage(null), '');
});

test('shouldAbortSummaryGenerationAfterPreflight keeps a local cancel across status checks', () => {
  assert.equal(shouldAbortSummaryGenerationAfterPreflight({
    requestedMeetingId: 'meeting-1',
    activeMeetingId: 'meeting-1',
    cancelling: true,
  }), true);
  assert.equal(shouldAbortSummaryGenerationAfterPreflight({
    requestedMeetingId: 'meeting-1',
    activeMeetingId: 'meeting-2',
    cancelling: false,
  }), true);
  assert.equal(shouldAbortSummaryGenerationAfterPreflight({
    requestedMeetingId: 'meeting-1',
    activeMeetingId: 'meeting-1',
    cancelling: false,
  }), false);
});


test('speaker prompt uses canonical samples and existing overrides', () => {
  const meeting = { ai: { diarization: { speakerNames: { 'Speaker 1': 'Alice' } } } };
  assert.equal(shouldPromptSpeakerNamesBeforeSummary(meeting, [{ speaker: 'Speaker 1' }]), false);
  assert.equal(shouldPromptSpeakerNamesBeforeSummary(meeting, [{ speaker: 'Speaker 1' }, { speaker: 'SPEAKER_02' }]), true);
  assert.equal(shouldPromptSpeakerNamesBeforeSummary(meeting, [{ speaker: 'Unknown' }]), false);
  assert.equal(shouldPromptSpeakerNamesBeforeSummary(meeting, [null, undefined, { speaker: 'Speaker 1' }]), false);
  meeting.ai.diarization.speakerNames['Speaker 1'] = ' *--> ';
  assert.equal(shouldPromptSpeakerNamesBeforeSummary(meeting, [{ speaker: 'Speaker 1' }]), true);
});

test('completed summary compares snapshot hash with current names', () => {
  const meeting = { ai: { summary: { status: 'completed', speakerNamesHash: 'sha256:old' } } };
  assert.equal(haveSummarySpeakerNamesChanged(meeting, 'sha256:old'), false);
  assert.equal(haveSummarySpeakerNamesChanged(meeting, 'sha256:new'), true);
  assert.equal(haveSummarySpeakerNamesChanged(meeting), false);
  assert.equal(haveSummarySpeakerNamesChanged({ ai: { summary: { status: 'completed' } } }, ''), false);
});

test('getSummarySetupClarityText explains cancel/retry safety without affecting recordings or installed models', () => {
  const copy = getSummarySetupClarityText();
  assert.equal(
    copy,
    'You can cancel or retry a download without affecting existing recordings or installed models.',
  );
  assert.doesNotMatch(copy, /no account/i);
});
