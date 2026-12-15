'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  AUDIO_ONLY_TRANSCRIPTION_ERROR,
  isAudioOnlyMeeting,
  getHistoryRetryButtonView,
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

test('audio-only recordings report clean non-error copy and enable Transcribe once Parakeet is ready', () => {
  const audioOnlyMeeting = {
    id: 'meeting_audio_only',
    transcriptionStatus: 'failed',
    transcriptionError: AUDIO_ONLY_TRANSCRIPTION_ERROR,
  };
  assert.equal(AUDIO_ONLY_TRANSCRIPTION_ERROR, 'AUDIO_ONLY_NOT_TRANSCRIBED');
  assert.equal(isAudioOnlyMeeting(audioOnlyMeeting), true);
  assert.equal(isAudioOnlyMeeting({ transcriptionStatus: 'failed', transcriptionError: 'boom' }), false);
  assert.equal(isAudioOnlyMeeting({ transcriptionStatus: 'completed', transcriptionError: AUDIO_ONLY_TRANSCRIPTION_ERROR }), false);
  assert.equal(isAudioOnlyMeeting(null), false);
  assert.equal(isMeetingTranscriptionRetryable(audioOnlyMeeting), true);

  const notReadyMsg = getMeetingTranscriptionStatusMessage(audioOnlyMeeting, { parakeetReady: false });
  assert.match(notReadyMsg, /Audio saved without transcription/i);
  assert.match(notReadyMsg, /Settings > Transcription/i);
  assert.doesNotMatch(notReadyMsg, /failed|AUDIO_ONLY_NOT_TRANSCRIBED/i);

  const readyMsg = getMeetingTranscriptionStatusMessage(audioOnlyMeeting, { parakeetReady: true });
  assert.match(readyMsg, /Audio saved without transcription/i);
  assert.match(readyMsg, /Click Transcribe/i);
  assert.doesNotMatch(readyMsg, /failed|AUDIO_ONLY_NOT_TRANSCRIBED/i);

  const disabledView = getHistoryRetryButtonView(audioOnlyMeeting, { retryAvailable: true, parakeetReady: false });
  assert.deepEqual(disabledView, {
    visible: true,
    disabled: true,
    label: 'Transcribe',
    title: 'Set up Parakeet v3 in Settings > Transcription to transcribe this recording',
    isAudioOnly: true,
    showSetupAction: true,
  });

  const enabledView = getHistoryRetryButtonView(audioOnlyMeeting, { retryAvailable: true, parakeetReady: true });
  assert.deepEqual(enabledView, {
    visible: true,
    disabled: false,
    label: 'Transcribe',
    title: 'Transcribe this recording with Parakeet v3',
    isAudioOnly: true,
    showSetupAction: false,
  });

  const ordinaryFailedView = getHistoryRetryButtonView(
    { transcriptionStatus: 'failed', transcriptionError: 'boom' },
    { retryAvailable: true, parakeetReady: false },
  );
  assert.equal(ordinaryFailedView.visible, true);
  assert.equal(ordinaryFailedView.disabled, false);
  assert.equal(ordinaryFailedView.label, 'Retry transcription');
  assert.equal(ordinaryFailedView.isAudioOnly, false);

  const hiddenView = getHistoryRetryButtonView(
    { transcriptionStatus: 'completed' },
    { retryAvailable: true, parakeetReady: true },
  );
  assert.equal(hiddenView.visible, false);
});
