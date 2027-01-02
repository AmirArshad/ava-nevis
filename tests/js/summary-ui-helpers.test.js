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
  getMeetingTranscriptionStatusView,
  getTranscriptPlaceView,
  shouldPromptSpeakerNamesBeforeSummary,
  haveSummarySpeakerNamesChanged,
  isMeetingTranscriptionRetryable,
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

const RETRY_OR_CHANGE = 'Retry the transcription. If it still fails, select Choose another model.';

/** The sentence about a recording that was never transcribed, with the line under it. */
function said(meeting, texts) {
  const { message, line } = getMeetingTranscriptionStatusView(meeting, texts);
  return [message, line].filter(Boolean).join(' ');
}

test('getMeetingTranscriptionStatusMessage covers failed, pending, and completed', () => {
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'boom' }),
    `Transcription failed. ${RETRY_OR_CHANGE}`,
  );
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed' }),
    'Transcription failed for this recording.',
  );
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'pending' }),
    'Not transcribed yet.',
  );
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'pending', transcript: '# Standup\n\nHello.' }),
    'The new transcription didn’t finish, so the earlier transcript was kept. To try again, select Retry.',
  );
  assert.equal(getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'completed' }), '');
});

test('stored Parakeet GPU failures give the next step for each platform', (t) => {
  const failed = { transcriptionStatus: 'failed', transcriptionError: 'PARAKEET_GPU_UNAVAILABLE' };
  let platform = 'Win32';
  t.mock.getter(globalThis, 'navigator', () => ({ platform }));
  const gpu = getMeetingTranscriptionStatusMessage(failed);
  assert.match(gpu, /NVIDIA GPU and does not switch to CPU on its own/);
  platform = 'MacIntel';
  assert.equal(getMeetingTranscriptionStatusMessage(failed),
    'Transcription failed. Parakeet v3 could not use this Mac’s GPU. Restart AvaNevis, then retry the transcription.');
});

test('getMeetingTranscriptionStatusMessage turns stored Parakeet failure codes into next steps', () => {
  const repair = getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'PARAKEET_ARTIFACT_INVALID' });
  assert.match(repair, /^Transcription failed\. .*select Repair, then retry the transcription\.$/);
  assert.doesNotMatch(repair, /PARAKEET_/);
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
    /25 European languages\. Select Choose another model\.$/,
  );
  assert.match(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'WHISPER_RETIRED' }),
    /Whisper is no longer included, so transcribe this recording with a current transcription model instead\./,
  );
  // Inherited keys and unknown codes get the general next step.
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'toString' }),
    `Transcription failed. ${RETRY_OR_CHANGE}`,
  );
  assert.equal(
    getMeetingTranscriptionStatusMessage({ transcriptionStatus: 'failed', transcriptionError: 'PARAKEET_OUT_OF_MEMORY' }),
    'Transcription failed. Parakeet v3 ran out of memory. Close other programs, then retry the transcription. Your recording is still saved, and any earlier transcript was kept.',
  );
  assert.equal(getMeetingTranscriptionStatusMessage(null), '');
});

test('what a recording stores of a failure comes out as a sentence with details, and is not changed', () => {
  const code = Object.freeze({ transcriptionStatus: 'failed', transcriptionError: 'QWEN3_ASR_PROCESS_FAILED' });
  const raw = Object.freeze({
    transcriptionStatus: 'failed',
    transcriptionError: 'Failed to read C:\\Users\\mina\\AppData\\recordings\\a.wav: broken',
  });
  assert.deepEqual(getMeetingTranscriptionStatusView(code), {
    message: 'Transcription failed. Qwen3-ASR stopped before it finished. Close other programs to free memory, then retry the transcription. If it still fails, select Choose another model.',
    details: 'QWEN3_ASR_PROCESS_FAILED', endedByPerson: false,
  });
  assert.deepEqual(getMeetingTranscriptionStatusView(raw), {
    message: `Transcription failed. ${RETRY_OR_CHANGE}`,
    details: 'Failed to read ~\\AppData\\recordings\\a.wav: broken', endedByPerson: false,
  });
  assert.equal(raw.transcriptionError.includes('mina'), true, 'the stored text stays');
});

test('over a kept transcript the box has a heading, the reason once, and says that the text below is the one from before', () => {
  const kept = 'The transcript from before is kept below.';
  const place = (meeting, hasText = true) => {
    const { title, message, isError } = getTranscriptPlaceView(meeting, {
      hasText, notice: getMeetingTranscriptionStatusView(meeting), isError: meeting.transcriptionStatus === 'failed',
    });
    return [title, message, isError];
  };
  const failed = (transcriptionError) => ({ transcriptionStatus: 'failed', transcriptionError });
  assert.deepEqual(place(failed('boom')), ['The new transcription failed', `${RETRY_OR_CHANGE} ${kept}`, true]);
  assert.deepEqual(place(failed('')), ['The new transcription failed', kept, true]);
  const outOfMemory = place(failed('PARAKEET_OUT_OF_MEMORY'));
  assert.match(outOfMemory[1], /ran out of memory\. .* any earlier transcript was kept\.$/, 'not said twice');
  assert.equal(place(failed('RECORDING_PARTLY_READABLE'))[1], 'The transcript below is unchanged. A retry would miss words in the damaged audio.');
  // Who cancelled it made no error, and a job that did not finish is none either.
  assert.deepEqual(place(failed('Cancelled by user')).filter((_, index) => index !== 1), ['The new transcription didn’t finish', false]);
  const interrupted = { transcriptionStatus: 'pending', transcriptionResult: {}, transcript: 'Text' };
  assert.deepEqual(place(interrupted), ['The new transcription didn’t finish', kept, false]);
  // Without a transcript the sentence stands alone, as it is.
  assert.deepEqual(place(failed('boom'), false), [undefined, `Transcription failed. ${RETRY_OR_CHANGE}`, true]);
});

test('only a failure has details', () => {
  for (const meeting of [
    null,
    { transcriptionStatus: 'completed' },
    { transcriptionStatus: 'pending', transcriptionError: 'PARAKEET_RUNTIME_INVALID' },
    { transcriptionStatus: 'failed', transcriptionError: AUDIO_ONLY_TRANSCRIPTION_ERROR },
    { transcriptionStatus: 'failed', transcriptionError: '' },
    { transcriptionStatus: 'failed', transcriptionError: 'Transcription failed.' },
  ]) {
    const view = getMeetingTranscriptionStatusView(meeting);
    assert.equal(view.details, '');
    assert.equal(view.message, getMeetingTranscriptionStatusMessage(meeting));
    assert.doesNotMatch(view.message, /AUDIO_ONLY|PARAKEET_/);
  }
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
    ['ready', 'Transcribe', 'transcribe', /Transcribes on this computer/],
    ['setup', 'Set up transcription', 'setup', /Set up transcription in Settings > Transcription/],
    ['setting-up', 'View progress', 'setup', /once setup finishes/],
    ['repair', 'Repair transcription', 'setup', /Speech files need repair/],
    ['device-unavailable', 'Open Transcription settings', 'setup', /Check the device chosen for transcription in Settings > Transcription/],
    ['unknown', 'Open Transcription settings', 'setup', /Check transcription in Settings > Transcription/],
    ['checking', 'Transcribe', null, /Checking if/],
    ['unsupported', 'Transcribe', null, /isn’t available on this computer/],
    ['transcribing', 'Transcribing…', null, /^Not transcribed yet\.$/],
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

    const message = said(audioOnlyMeeting, { audioOnlyState });
    assert.match(message, messagePattern, audioOnlyState);
    assert.doesNotMatch(message, /failed|AUDIO_ONLY_NOT_TRANSCRIBED/i, audioOnlyState);
    if (action !== 'transcribe') assert.doesNotMatch(message, /Select Transcribe/, audioOnlyState);
    if (action !== 'setup') assert.doesNotMatch(message, /Set up|Settings/, audioOnlyState);
  }

  // The texts name the engine that would run.
  const qwen = { audioOnlyState: 'repair', engineLabel: 'Qwen3-ASR 0.6B' };
  assert.equal(getHistoryRetryButtonView(audioOnlyMeeting, qwen).label, 'Repair transcription');
  assert.match(said(audioOnlyMeeting, qwen), /Speech files need repair/);
  for (const audioOnlyState of ['ready', 'unsupported', 'setting-up', 'device-unavailable', 'unknown']) {
    const options = { audioOnlyState, engineLabel: 'Qwen3-ASR 0.6B' };
    const texts = [getHistoryRetryButtonView(audioOnlyMeeting, options).title, said(audioOnlyMeeting, options)];
    // Only the tooltip of the button that transcribes names the model; no visible text does.
    if (audioOnlyState === 'ready') assert.match(texts[0], /Qwen3-ASR 0\.6B/);
    assert.doesNotMatch(texts[1], /Parakeet|Qwen|TinyASR/, audioOnlyState);
  }

  // Nothing is set up, or not known yet: no engine is named. With another engine ready, both are.
  for (const audioOnlyState of ['setup', 'checking']) {
    for (const engineLabel of ['Parakeet v3', 'Qwen3-ASR 0.6B']) {
      const options = { audioOnlyState, engineLabel };
      const texts = `${getHistoryRetryButtonView(audioOnlyMeeting, options).title} ${said(audioOnlyMeeting, options)}`;
      assert.doesNotMatch(texts, /Parakeet|Qwen/, audioOnlyState);
    }
  }
  assert.equal(
    said(audioOnlyMeeting, { audioOnlyState: 'setup', engineLabel: 'Parakeet v3', readyEngineLabel: 'Qwen3-ASR 0.6B' }),
    'Not transcribed yet. Set up Parakeet v3 or switch to Qwen3-ASR 0.6B in Settings > Transcription.',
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
    ['pending, in the queue', { transcriptionStatus: 'pending', transcript: placeholder }, { running: true }, 'pending'],
    ['failed, transcribed again', { transcriptionStatus: 'failed' }, { running: true }, 'pending'],
    ['kept transcript, transcribed again', { ...withText, transcriptionStatus: 'pending' }, { running: true }, 'available'],
    ['pending, not in the queue', { transcriptionStatus: 'pending', transcript: placeholder }, {}, 'transcribe'],
    ['pending, unsupported language', { transcriptionStatus: 'pending' }, { retryAvailable: false }, 'none'],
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

test('a kept transcript can be summarized, but not while a new transcription waits or runs', () => {
  const kept = { transcriptionStatus: 'failed', transcript: '# Recording\n\nHello.' };
  const summary = (meeting, options) => {
    const { available, summaryAvailable, summaryReason, summaryMessage } = getTranscriptActionGate(meeting, options);
    return [available, summaryAvailable, summaryReason, summaryMessage];
  };
  const free = [true, true, '', ''];
  // Chat, Copy and Export go on with the kept text, as search does.
  const waits = [true, false, 'Available after transcription finishes.', 'You can make a summary after transcription finishes.'];
  assert.deepEqual(summary(kept), free);
  assert.deepEqual(summary({ ...kept, transcriptionError: 'Cancelled by user' }), free);
  assert.deepEqual(summary({ ...kept, transcriptionStatus: 'completed' }), free);
  assert.deepEqual(summary(kept, { running: true }), waits);
  assert.deepEqual(summary({ ...kept, transcriptionStatus: 'completed' }, { running: true }), waits);
  assert.deepEqual(summary({ ...kept, transcriptionStatus: 'pending' }), waits, 'it waits for the person');
  const never = summary({ transcriptionStatus: 'failed', transcriptionError: 'boom' });
  assert.deepEqual(never, [false, false, 'Transcribe this recording first.', 'To make a summary, transcribe this recording first.']);
});

test('recordings that are not audio-only keep the ordinary Retry transcription button', () => {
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
  assert.deepEqual([changed.label, changed.title, changed.action], ['Retry transcription', 'Uses Qwen3-ASR 0.6B.', 'transcribe']);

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
      runtimeBuild: 'b13368',
      rawBody: 'TRANSCRIPT SECRET',
    },
    fallbackMessage: 'HTTP 400 TRANSCRIPT SECRET',
  });
  assert.equal(overflow.coded, true);
  assert.equal(overflow.code, 'SUMMARY_CONTEXT_OVERFLOW');
  assert.match(overflow.message, /recording.*too long.*more text/i);
  assert.doesNotMatch(overflow.message, /TRANSCRIPT SECRET|SUMMARY_/);
  assert.equal(overflow.showRepairButton, false);
  assert.equal(overflow.detailsLine, 'Prompt tokens: 34500 · Context size: 32768 · Model: gemma-4-e4b · Runtime: b13368');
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
  assert.match(rejected.message, /couldn’t run this request.*Repair/i);
  assert.doesNotMatch(rejected.message, /raw server text|SUMMARY_/);
  assert.equal(rejected.showRepairButton, true);
  assert.equal(rejected.detailsLine, 'Error type: invalid_request_error · HTTP 400 · Model: gemma-4-e4b · Runtime: b13023');

  const serverErr = formatSummaryFailureView({
    errorCode: 'SUMMARY_SERVER_ERROR',
    errorDetails: { httpStatus: 500, modelId: 'qwen3.5-9b-q4-k-m', runtimeBuild: 'b13368' },
    fallbackMessage: 'server dump',
  });
  assert.equal(serverErr.coded, true);
  assert.match(serverErr.message, /model stopped with an error.*Try again/i);
  assert.doesNotMatch(serverErr.message, /server dump|SUMMARY_/);
  assert.equal(serverErr.showRepairButton, false);
  assert.equal(serverErr.detailsLine, 'HTTP 500 · Model: qwen3.5-9b-q4-k-m · Runtime: b13368');

  const repair = formatSummaryFailureView({
    errorCode: 'SUMMARY_RUNTIME_REPAIR_REQUIRED',
    errorDetails: { modelId: 'gemma-4-e4b' },
    fallbackMessage: 'other text',
  });
  assert.equal(repair.coded, true);
  assert.equal(repair.message, SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE);
  assert.equal(repair.message, 'This model needs repair before it can run. Repair it in Settings > AI Add-ons.');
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
