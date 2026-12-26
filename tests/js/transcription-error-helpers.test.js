'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTranscriptionQueueState } = require('../../src/main-process-helpers');
const { registerJobIpc } = require('../../src/main/transcription/job-ipc');
const { TRANSCRIPTION_ERROR_SENTENCES, describeTranscriptionError } = require('../../src/renderer/transcription-error-helpers');

const GENERAL = 'Transcription failed. Transcribe this recording again. If it still fails, choose another engine in Settings > Transcription.';

/** Every engine code that main or Python gives to a job, a set-up or a removal. */
const ENGINE_CODES = {
  PARAKEET: [
    'ARTIFACT_INVALID', 'CPU_UNAVAILABLE', 'GPU_UNAVAILABLE', 'GUIDED_NO_WINDOWS', 'GUIDED_TEMP_FAILED', 'INVALID_OUTPUT',
    'NOT_INSTALLED', 'OUT_OF_MEMORY', 'PATH_TOO_LONG', 'RUNTIME_INVALID', 'SELECTION_UNAVAILABLE', 'SETUP_BUSY',
    'SETUP_CANCELLED', 'UNSUPPORTED_LANGUAGE', 'UNSUPPORTED_TARGET',
  ],
  QWEN3_ASR: [
    'ARTIFACT_INVALID', 'GPU_UNAVAILABLE', 'INSUFFICIENT_MEMORY', 'INVALID_OUTPUT', 'LOCK_ARCHIVE', 'LOCK_FILES', 'LOCK_HASH',
    'LOCK_LICENSE', 'LOCK_MODELS', 'LOCK_PATH', 'LOCK_REVISION', 'LOCK_RUNTIMES', 'LOCK_SCHEMA', 'LOCK_SIZE', 'LOCK_TARGET',
    'LOCK_URL', 'PATH_UNSAFE', 'PROCESS_FAILED', 'REMOVE_REFUSED', 'RUNTIME_INVALID', 'SELECTION_UNAVAILABLE', 'SETUP_BUSY',
    'SETUP_CANCELLED', 'SETUP_INVALID', 'UNSUPPORTED_LANGUAGE', 'UNSUPPORTED_TARGET', 'URL_DISALLOWED',
  ],
};

test('every engine code has a sentence without a code in it, and stays readable in the details', () => {
  for (const [engine, parts] of Object.entries(ENGINE_CODES)) {
    for (const part of parts) {
      const code = `${engine}_${part}`;
      const view = describeTranscriptionError(code);
      assert.equal(view.known, true, code);
      assert.equal(view.details, code);
      assert.match(view.message, /^Transcription failed\. .+\.$/);
      assert.match(view.message, engine === 'PARAKEET' ? /Parakeet/ : /Qwen3-ASR/, `${code} names its engine`);
    }
  }
  for (const [code, sentence] of Object.entries(TRANSCRIPTION_ERROR_SENTENCES)) {
    assert.doesNotMatch(sentence, /[A-Z]+_[A-Z]+|attempt|artifact|adapter|meeting|\bretry/i, code);
  }
});

test('damaged files say Repair, and a missing GPU never promises a change to the CPU', () => {
  for (const code of ['PARAKEET_ARTIFACT_INVALID', 'PARAKEET_RUNTIME_INVALID', 'QWEN3_ASR_ARTIFACT_INVALID', 'QWEN3_ASR_RUNTIME_INVALID']) {
    assert.match(describeTranscriptionError(code).message, /Open Settings > Transcription, run Repair, then transcribe this recording again\.$/);
  }
  for (const code of ['PARAKEET_GPU_UNAVAILABLE', 'QWEN3_ASR_GPU_UNAVAILABLE']) {
    assert.match(describeTranscriptionError(code).message, /does not switch to CPU on its own/);
  }
});

test('a missing part of the Store app never says to uninstall, because that takes the recordings along', () => {
  assert.doesNotMatch(describeTranscriptionError('STORE_BUNDLED_RUNTIME_MISSING').message, /reinstall|uninstall/i);
});

test('a plain text of main that names the next step stays as it is', () => {
  for (const text of [
    'Set up Parakeet v3 in Settings > Transcription first.',
  ]) {
    const view = describeTranscriptionError(new Error(`Error invoking remote method 'retry-transcription': Error: ${text}`));
    assert.deepEqual([view.message, view.details], [`Transcription failed. ${text}`, '']);
  }
});

test('a cancel, a second start and a recording that is gone are not called failed', () => {
  for (const [error, expected] of [
    // Nobody can tell for every cancel that the transcript from before is in place, so none says it.
    ['Cancelled by user', /^This transcription was cancelled\. The recording is still saved\. Transcribe it again when you are ready\.$/],
    ['TRANSCRIPTION_CANCELLED', /^This transcription was cancelled\. The recording is still saved\. Transcribe it again when you are ready\.$/],
    ['A transcription job is already in progress for this meeting.', /^This recording is already being transcribed\./],
    ['Meeting was deleted before transcription finished.', /^This recording was deleted/],
  ]) {
    const view = describeTranscriptionError(error);
    assert.match(view.message, expected);
    assert.equal(view.details, /^[A-Z_]+$/.test(error) ? error : '', 'a text of the app tells nothing more');
    assert.equal(view.endedByPerson, /cancel|deleted/i.test(error));
  }
});

test('a time-out of the transcription is explained, one of another step is not taken for it', () => {
  assert.equal(describeTranscriptionError('Transcription retry timed out after 40 minutes.').message,
    'Transcription failed. Transcription took longer than the time limit and was stopped. Close other programs, then transcribe this recording again. If it still fails, choose another engine in Settings > Transcription.');
  assert.equal(describeTranscriptionError('Meeting lookup timed out after 1 minute.').message, GENERAL);
});

test('an unknown text gets the general next step, and its details name no user', () => {
  const view = describeTranscriptionError('ffmpeg failed for C:\\Users\\mina\\recordings\\a.wav', { lead: 'Transcription of "Standup" failed.' });
  assert.equal(view.message, GENERAL.replace('Transcription failed.', 'Transcription of "Standup" failed.'));
  assert.equal(view.details, 'ffmpeg failed for ~\\recordings\\a.wav');
  assert.equal(describeTranscriptionError('NEW_CODE_OF_TOMORROW').details, 'NEW_CODE_OF_TOMORROW');
});

test('the engine that would run is named where a sentence has a place for it', () => {
  assert.match(describeTranscriptionError('WHISPER_RETIRED', { runLabel: 'Parakeet v3' }).message, /with Parakeet v3 instead/);
  assert.match(describeTranscriptionError('WHISPER_RETIRED').message, /with a current transcription model instead/);
});

/** What main answers when the chosen engine cannot take a recording whose request was kept after a failed save. */
async function refusalForKeptRequest(keptRequest, transcriptionSelection) {
  const handlers = {};
  registerJobIpc({ handle: (channel, handler) => { handlers[channel] = handler; } }, {
    assertTrustedRendererSender() {},
    enqueueMeetingControl: (_id, action) => action(),
    transcriptionQueueState: createTranscriptionQueueState(),
    inFlightJobsByMeetingId: new Map(),
    lookupMeetingById: async () => ({ id: '7', audioPath: '/rec/a.opus', transcriptPath: '/rec/a.md' }),
    getKeptRequest: () => keptRequest,
    choiceSelection: (selection) => selection,
    newWorkTargetOptions: () => ({ platform: 'linux', arch: 'x64', cpuSupportsAvx2: true, hasCuda13: false }),
  });
  const error = await handlers['retry-transcription']({}, { meetingId: '7', transcriptionSelection }).then(() => null, (reason) => reason);
  // The page gets the text only, with the words that Electron puts before it.
  return { text: error.message, received: new Error(`Error invoking remote method 'retry-transcription': Error: ${error.message}`) };
}

test('a recording made for another engine says to transcribe it again, and the details keep the words of main', async () => {
  const { text, received } = await refusalForKeptRequest(
    { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', language: 'fa' }, { engine: 'parakeet' },
  );
  const ending = ', then retry.';
  assert.ok(text.endsWith(` This recording was made for Qwen3-ASR 0.6B. To use it, choose Qwen3-ASR 0.6B in Settings > Transcription${ending}`), text);
  const view = describeTranscriptionError(received);
  assert.deepEqual([view.known, view.message, view.details], [
    true, `Transcription failed. ${text.slice(0, -ending.length)}, then transcribe this recording again.`, text,
  ]);
});

test('if main ends that text in other words one day, the page shows them as they are', () => {
  const text = 'Parakeet v3 does not support the requested language. This recording was made for Qwen3-ASR 0.6B. Choose it in Settings and start again.';
  const view = describeTranscriptionError(text);
  assert.deepEqual([view.known, view.message, view.details], [true, `Transcription failed. ${text}`, '']);
});

test('the stored text about too little memory is shown in the words of its code', () => {
  // Main has this text in the library too, so it stays as it is written there.
  const view = describeTranscriptionError('Parakeet ran out of memory. Close other applications and retry. Your recording and previous transcript are preserved.');
  assert.deepEqual([view.message, view.details], [
    'Transcription failed. Parakeet v3 ran out of memory. Close other programs, then transcribe this recording again. Your recording is still saved, and any earlier transcript was kept.', '',
  ]);
  assert.equal(describeTranscriptionError('PARAKEET_OUT_OF_MEMORY').message, view.message);
});

test('a file that is gone says where to put it back', () => {
  assert.equal(describeTranscriptionError('Audio file was not found.').message,
    'Transcription failed. The audio file for this recording was not found. If you moved it, put it back in the recordings folder, then transcribe this recording again.');
});

test('the stored text about names that changed during the run is shown with the name of the button', () => {
  // This text is in the library, so it stays as main writes it.
  const { TRANSCRIPT_CHANGED, createTranscriptChangedError } = require('../../src/main/transcription/transcript-replacement');
  assert.equal(TRANSCRIPT_CHANGED, 'TRANSCRIPT_CHANGED_DURING_ATTEMPT');
  const view = describeTranscriptionError(createTranscriptChangedError().message);
  assert.deepEqual([view.message, view.details], [
    'Transcription failed. Speaker names or the transcript changed during transcription, so nothing was replaced. Select Transcribe again.', '',
  ]);
});
