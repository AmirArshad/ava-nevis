'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  AUDIO_ONLY_TRANSCRIPTION_ERROR,
  isAudioOnlyMeeting,
  hasMeetingTranscript,
  getTranscriptActionGate,
  getHistoryRetryButtonView,
  getMeetingTranscriptionStatusMessage,
  getSummarySetupClarityText,
  shouldPromptSpeakerNamesBeforeSummary,
  haveSummarySpeakerNamesChanged,
  isMeetingTranscriptionRetryable,
  shouldAbortSummaryGenerationAfterPreflight,
  SUMMARY_FAILURE_CODES,
  SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE,
  formatSummaryFailureDetails,
  formatSummaryFailureView,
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
    /Whisper has been replaced, .*Use Retry to transcribe it with a current transcription model\./,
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

test('audio-only recordings get one button whose label, title and message agree', () => {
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

  const cases = [
    ['ready', 'Transcribe', 'transcribe', /Select Transcribe /],
    ['setup', 'Set up transcription', 'setup', /Set up a transcription model to transcribe this recording/],
    ['setting-up', 'View progress', 'setup', /after Parakeet v3 setup finishes/],
    ['repair', 'Repair Parakeet', 'setup', /Repair Parakeet v3 in Settings > Transcription/],
    ['device-unavailable', 'Open Transcription settings', 'setup', /device is unavailable\. Check it in Settings > Transcription/],
    ['unknown', 'Open Transcription settings', 'setup', /status is unknown\. Check it in Settings > Transcription/],
    ['checking', 'Transcribe', null, /Checking whether/],
    ['unsupported', 'Transcribe', null, /not supported on this device/],
    ['transcribing', 'Transcribing…', null, /in progress/],
  ];
  for (const [audioOnlyState, label, action, messagePattern] of cases) {
    const view = getHistoryRetryButtonView(audioOnlyMeeting, { audioOnlyState });
    assert.equal(view.visible, true, audioOnlyState);
    assert.equal(view.isAudioOnly, true, audioOnlyState);
    assert.equal(view.label, label, audioOnlyState);
    assert.equal(view.action, action, audioOnlyState);
    assert.equal(view.disabled, action === null, audioOnlyState);
    assert.equal(view.busy, audioOnlyState === 'transcribing', audioOnlyState);
    assert.ok(view.title, audioOnlyState);

    const message = getMeetingTranscriptionStatusMessage(audioOnlyMeeting, { audioOnlyState });
    assert.match(message, messagePattern, audioOnlyState);
    assert.doesNotMatch(message, /failed|AUDIO_ONLY_NOT_TRANSCRIBED/i, audioOnlyState);
    if (action !== 'transcribe') assert.doesNotMatch(message, /Select Transcribe/, audioOnlyState);
    if (action !== 'setup') assert.doesNotMatch(message, /Set up|Settings/, audioOnlyState);
  }

  // The texts name the engine that would run.
  const qwen = { audioOnlyState: 'repair', engineLabel: 'Qwen3-ASR 0.6B' };
  assert.equal(getHistoryRetryButtonView(audioOnlyMeeting, qwen).label, 'Repair Qwen3-ASR');
  assert.match(getMeetingTranscriptionStatusMessage(audioOnlyMeeting, qwen), /Repair Qwen3-ASR 0\.6B in Settings > Transcription/);
  for (const audioOnlyState of ['ready', 'unsupported', 'setting-up', 'device-unavailable', 'unknown']) {
    const options = { audioOnlyState, engineLabel: 'Qwen3-ASR 0.6B' };
    const texts = [getHistoryRetryButtonView(audioOnlyMeeting, options).title, getMeetingTranscriptionStatusMessage(audioOnlyMeeting, options)];
    for (const text of texts) {
      assert.match(text, /Qwen3-ASR 0\.6B/, audioOnlyState);
      assert.doesNotMatch(text, /Parakeet/, audioOnlyState);
    }
  }

  // Nothing is set up, or not known yet: no engine is named. With another engine ready, both are.
  for (const audioOnlyState of ['setup', 'checking']) {
    for (const engineLabel of ['Parakeet v3', 'Qwen3-ASR 0.6B']) {
      const options = { audioOnlyState, engineLabel };
      const texts = `${getHistoryRetryButtonView(audioOnlyMeeting, options).title} ${getMeetingTranscriptionStatusMessage(audioOnlyMeeting, options)}`;
      assert.doesNotMatch(texts, /Parakeet|Qwen/, audioOnlyState);
    }
  }
  assert.equal(
    getMeetingTranscriptionStatusMessage(audioOnlyMeeting, { audioOnlyState: 'setup', engineLabel: 'Parakeet v3', readyEngineLabel: 'Qwen3-ASR 0.6B' }),
    'Audio saved without a transcript. Parakeet v3 is not set up. Set it up or choose Qwen3-ASR 0.6B in Settings > Transcription.',
  );

  // Main stages the job as pending; the button must not turn back into Retry meanwhile.
  const staged = { id: 'meeting_audio_only', transcriptionStatus: 'pending' };
  assert.equal(getHistoryRetryButtonView(staged, { audioOnlyState: 'transcribing' }).label, 'Transcribing…');

  assert.equal(getHistoryRetryButtonView(audioOnlyMeeting, { retryAvailable: false, audioOnlyState: 'ready' }).visible, false);
});

test('summary, Chat, copy and export wait for a transcript and say why', () => {
  const audioOnly = { transcriptionStatus: 'failed', transcriptionError: AUDIO_ONLY_TRANSCRIPTION_ERROR };
  const placeholder = '# Recording Awaiting Transcription\n\nThe recording was saved successfully, but a transcript is not available yet.';
  const withText = { transcriptionStatus: 'completed', transcript: '# Recording\n\nHello.' };
  const cases = [
    ['audio-only', audioOnly, { audioOnlyState: 'setup' }, 'transcribe'],
    ['audio-only, running', audioOnly, { audioOnlyState: 'transcribing' }, 'pending'],
    ['audio-only, unsupported device', audioOnly, { audioOnlyState: 'unsupported' }, 'none'],
    ['failed', { transcriptionStatus: 'failed', transcriptionError: 'boom' }, {}, 'transcribe'],
    ['failed, unsupported language', { transcriptionStatus: 'failed' }, { retryAvailable: false }, 'none'],
    ['pending placeholder', { transcriptionStatus: 'pending', transcript: placeholder }, {}, 'pending'],
    ['pending, waits for the user', { transcriptionStatus: 'pending', transcript: placeholder }, { waitsForUser: true }, 'transcribe'],
    ['pending, waits for the user, unsupported language', { transcriptionStatus: 'pending' }, { waitsForUser: true, retryAvailable: false }, 'none'],
    ['completed', withText, {}, 'available'],
    ['failed retry that kept its transcript', { ...withText, transcriptionStatus: 'failed' }, {}, 'available'],
    ['completed, details not loaded', { transcriptionStatus: 'completed' }, { loaded: false }, 'available'],
    ['completed but empty', { transcriptionStatus: 'completed', transcript: '' }, {}, 'none'],
  ];
  for (const [label, meeting, options, state] of cases) {
    const gate = getTranscriptActionGate(meeting, options);
    assert.equal(gate.state, state, label);
    assert.equal(gate.available, state === 'available', label);
    assert.equal(Boolean(gate.reason && gate.summaryMessage), state !== 'available', label);
    assert.equal(hasMeetingTranscript(meeting), Boolean(meeting.transcript) && meeting.transcript !== placeholder, label);
  }
});

test('recordings that are not audio-only keep the ordinary Retry button', () => {
  const ordinaryFailedView = getHistoryRetryButtonView(
    { transcriptionStatus: 'failed', transcriptionError: 'boom' },
    { retryAvailable: true },
  );
  assert.equal(ordinaryFailedView.visible, true);
  assert.equal(ordinaryFailedView.disabled, false);
  assert.equal(ordinaryFailedView.label, 'Retry transcription');
  assert.equal(ordinaryFailedView.title, '');
  assert.equal(ordinaryFailedView.isAudioOnly, false);

  const changed = getHistoryRetryButtonView(
    { transcriptionStatus: 'failed', transcriptionError: 'boom' },
    { engineLabel: 'Qwen3-ASR 0.6B', engineChange: 'Uses Qwen3-ASR 0.6B.' },
  );
  assert.deepEqual([changed.label, changed.title, changed.action], ['Retry with Qwen3-ASR 0.6B', 'Uses Qwen3-ASR 0.6B.', 'transcribe']);

  const hiddenView = getHistoryRetryButtonView(
    { transcriptionStatus: 'completed' },
    { retryAvailable: true },
  );
  assert.equal(hiddenView.visible, false);
});

test('formatSummaryFailureView maps each summary error code to a plain sentence and safe Details line', () => {
  assert.deepEqual(
    [...SUMMARY_FAILURE_CODES].sort(),
    [
      'SUMMARY_CONTEXT_OVERFLOW',
      'SUMMARY_REQUEST_REJECTED',
      'SUMMARY_RUNTIME_REPAIR_REQUIRED',
      'SUMMARY_SERVER_ERROR',
    ],
  );

  const overflow = formatSummaryFailureView({
    errorCode: 'SUMMARY_CONTEXT_OVERFLOW',
    errorDetails: {
      promptTokens: 34500,
      contextTokens: 32768,
      modelId: 'gemma-4-e4b',
      runtimeBuild: 'b13171',
      rawBody: 'TRANSCRIPT SECRET',
    },
    fallbackMessage: 'HTTP 400 TRANSCRIPT SECRET',
  });
  assert.equal(overflow.coded, true);
  assert.equal(overflow.code, 'SUMMARY_CONTEXT_OVERFLOW');
  assert.match(overflow.message, /recording.*too long.*context/i);
  assert.doesNotMatch(overflow.message, /TRANSCRIPT SECRET|SUMMARY_/);
  assert.equal(overflow.showRepairButton, false);
  assert.equal(overflow.detailsLine, 'Prompt tokens: 34500 · Context size: 32768 · Model: gemma-4-e4b · Runtime: b13171');
  assert.doesNotMatch(overflow.detailsLine, /TRANSCRIPT SECRET|rawBody/);

  const rejected = formatSummaryFailureView({
    errorCode: 'SUMMARY_REQUEST_REJECTED',
    errorDetails: {
      httpStatus: 400,
      serverErrorType: 'invalid_request_error',
      modelId: 'gemma-4-e4b',
      runtimeBuild: 'b13023',
    },
    fallbackMessage: 'raw server text',
  });
  assert.equal(rejected.coded, true);
  assert.match(rejected.message, /rejected the request.*Repair/i);
  assert.doesNotMatch(rejected.message, /raw server text|SUMMARY_/);
  assert.equal(rejected.showRepairButton, true);
  assert.equal(rejected.detailsLine, 'Error type: invalid_request_error · HTTP 400 · Model: gemma-4-e4b · Runtime: b13023');

  const serverErr = formatSummaryFailureView({
    errorCode: 'SUMMARY_SERVER_ERROR',
    errorDetails: { httpStatus: 500, modelId: 'qwen3.5-9b-q4-k-m', runtimeBuild: 'b13171' },
    fallbackMessage: 'server dump',
  });
  assert.equal(serverErr.coded, true);
  assert.match(serverErr.message, /server stopped with an error.*Try again/i);
  assert.doesNotMatch(serverErr.message, /server dump|SUMMARY_/);
  assert.equal(serverErr.showRepairButton, false);
  assert.equal(serverErr.detailsLine, 'HTTP 500 · Model: qwen3.5-9b-q4-k-m · Runtime: b13171');

  const repair = formatSummaryFailureView({
    errorCode: 'SUMMARY_RUNTIME_REPAIR_REQUIRED',
    errorDetails: { modelId: 'gemma-4-e4b' },
    fallbackMessage: 'other text',
  });
  assert.equal(repair.coded, true);
  assert.equal(repair.message, SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE);
  assert.equal(repair.message, 'This model needs Repair before it can run.');
  assert.equal(repair.showRepairButton, true);
  assert.equal(repair.detailsLine, 'Model: gemma-4-e4b');

  // Uncoded, unknown, and inherited keys fall back to existing message with no details.
  for (const code of [undefined, null, '', 'UNKNOWN_CODE', 'toString', 'constructor']) {
    const uncoded = formatSummaryFailureView({
      errorCode: code,
      errorDetails: { modelId: 'gemma-4-e4b' },
      fallbackMessage: 'Existing failure text',
    });
    assert.equal(uncoded.coded, false);
    assert.equal(uncoded.code, null);
    assert.equal(uncoded.message, 'Existing failure text');
    assert.equal(uncoded.detailsLine, '');
    assert.equal(uncoded.showRepairButton, false);
  }

  // Only llama-server's own error type constants are shown. Any other word
  // is server-controlled text and could come from the prompt.
  assert.equal(formatSummaryFailureDetails({ serverErrorType: 'privateproject', httpStatus: 400 }), 'HTTP 400');

  // formatSummaryFailureDetails drops unsafe values.
  assert.equal(formatSummaryFailureDetails({
    serverErrorType: 'Has Spaces',
    promptTokens: -5,
    contextTokens: '32768',
    modelId: '../bad',
    runtimeBuild: 'bad/build',
    raw: 'secret',
  }), '');
});
