'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTranscriptionQueueState } = require('../../src/main-process-helpers');
const { registerJobIpc } = require('../../src/main/transcription/job-ipc');
const parakeetCatalog = require('../../src/main/transcription-engine-catalog');
const qwenCatalog = require('../../src/main/qwen3-asr-catalog');
const { ROOT, readThrownTranscriptionErrors, readUtf8 } = require('./source-scan-helpers');
const { TRANSCRIPTION_ERROR_SENTENCES, describeTranscriptionError } = require('../../src/renderer/transcription-error-helpers');

const GENERAL = 'Transcription failed. Retry the transcription. If it still fails, select Choose another model.';

/** The page gets the text of an error only, with the words that Electron puts before it. */
const received = (text) => new Error(`Error invoking remote method 'retry-transcription': Error: ${text}`);

/** Every engine code that main or Python gives to a job, a set-up or a removal. */
const ENGINE_CODES = {
  PARAKEET: [
    'ARTIFACT_INVALID', 'CPU_UNAVAILABLE', 'GPU_UNAVAILABLE', 'GUIDED_NO_WINDOWS', 'GUIDED_TEMP_FAILED', 'INVALID_OUTPUT',
    'NOT_INSTALLED', 'OUT_OF_MEMORY', 'PATH_TOO_LONG', 'REPAIR_NEEDED', 'RUNTIME_INVALID', 'SELECTION_UNAVAILABLE', 'SETUP_BUSY',
    'SETUP_CANCELLED', 'UNSUPPORTED_LANGUAGE', 'UNSUPPORTED_TARGET',
  ],
  QWEN3_ASR: [
    'ARTIFACT_INVALID', 'GPU_UNAVAILABLE', 'INSUFFICIENT_MEMORY', 'INVALID_OUTPUT', 'LOCK_ARCHIVE', 'LOCK_FILES', 'LOCK_HASH',
    'LOCK_LICENSE', 'LOCK_MODELS', 'LOCK_PATH', 'LOCK_REVISION', 'LOCK_RUNTIMES', 'LOCK_SCHEMA', 'LOCK_SIZE', 'LOCK_TARGET',
    'LOCK_URL', 'PATH_UNSAFE', 'PROCESS_FAILED', 'REMOVE_REFUSED', 'REPAIR_NEEDED', 'RUNTIME_INVALID', 'SELECTION_UNAVAILABLE', 'SETUP_BUSY',
    'SETUP_CANCELLED', 'SETUP_INVALID', 'UNSUPPORTED_LANGUAGE', 'UNSUPPORTED_TARGET', 'URL_DISALLOWED',
  ],
  TINYASR: [
    'ARTIFACT_INVALID', 'AUDIO_INVALID', 'INVALID_OUTPUT', 'LANGUAGE_REQUIRED', 'PATH_UNSAFE', 'PROCESS_FAILED', 'PROGRAM_INVALID',
    'REMOVE_REFUSED', 'RUNTIME_INVALID', 'SELECTION_UNAVAILABLE', 'SETUP_BUSY', 'SETUP_INVALID', 'UNSUPPORTED_LANGUAGE',
  ],
};

test('every text that main throws gets the sentence of its code, because the code is lost on the way to the page', () => {
  const thrown = readThrownTranscriptionErrors();
  // A new text in main raises this number, and one that drops out of the scan lowers it. The scan reads a text only where
  // it stands next to its code. It does not see a text or a code that comes from a constant, a variable or a function,
  // a ternary other than the one that picks both by the device, an Error without a code, or what Python prints.
  assert.equal(thrown.length, 118);
  for (const text of ['The Parakeet GPU is unavailable for this attempt.', 'Saved Qwen3-ASR selection is unavailable.',
    'The exact saved Parakeet runtime or model is unavailable.', 'Parakeet runtime file hash does not match the pinned lock.']) {
    assert.ok(thrown.some((entry) => entry.text === text), text);
  }
  const elsewhere = {
    NO_SUCH_JOB: 'the answer to a cancel', LINUX_CUDA_RESOLVER_UNAVAILABLE: 'Speaker Identification on its own',
    UNKNOWN_ENGINE: 'the page only sends engines that main knows',
  };
  // More than one engine throws these texts, so only the stored code tells which one it was.
  const shared = ['Invalid candidate transcript path.', 'Invalid candidate captions path.'];
  for (const { code, text } of thrown.filter((entry) => !elsewhere[entry.code] && !shared.includes(entry.text))) {
    const view = describeTranscriptionError(received(text), { runLabel: 'Parakeet v3' });
    const sameAs = { UNSUPPORTED_MODEL: 'WHISPER_RETIRED', TRANSCRIPTION_QUIT_SKIPPED: 'Python was terminated because the app is quitting.' }[code] || code;
    assert.deepEqual([view.known, view.message], [true, describeTranscriptionError(sameAs, { runLabel: 'Parakeet v3' }).message], `${code}: ${text}`);
  }
  for (const text of shared) assert.equal(describeTranscriptionError(received(text)).message, GENERAL);
  const [, storeRefusal] = /QWEN3_ASR_STORE_DISABLED_REASON = '([^']+)'/.exec(readUtf8(`${ROOT}/src/main/transcription-service.js`));
  assert.equal(describeTranscriptionError(received(storeRefusal)).message, describeTranscriptionError('STORE_RUNTIME_DOWNLOAD_DISABLED').message);
});

test('a model of an earlier start that could not be ended is named', () => {
  const expected = 'Transcription failed. Earlier AI work is still running. Restart your computer, then retry.';
  for (const error of ['MODEL_JOB_STILL_RUNNING', received('A model from an earlier start of AvaNevis is still running and could not be stopped. Restart the computer, then try again.')]) {
    assert.equal(describeTranscriptionError(error).message, expected);
  }
  const checkFailed = 'AvaNevis could not check whether a model from an earlier start is still running. Close other programs using its files, then try again.';
  const expectedCheckFailed = 'Transcription failed. Couldn’t check for earlier AI work. Close apps that use AvaNevis files, then retry.';
  for (const error of ['MODEL_JOB_CHECK_FAILED', Object.assign(new Error(checkFailed), { code: 'MODEL_JOB_CHECK_FAILED' }), received(checkFailed)]) {
    assert.equal(describeTranscriptionError(error).message, expectedCheckFailed);
  }
});

test('a computer that an engine does not support is told so', () => {
  for (const [platform, arch] of [['win32', 'arm64'], ['linux', 'arm64'], ['darwin', 'x64'], ['freebsd', 'x64']]) {
    for (const refusal of [parakeetCatalog.resolveAdapterForTarget({ platform, arch }), qwenCatalog.resolveQwen3AsrRuntimeSpec({ platform, arch })]) {
      assert.match(refusal.code, /_UNSUPPORTED_TARGET$/);
      assert.equal(describeTranscriptionError(received(refusal.message)).message, describeTranscriptionError(refusal.code).message, refusal.message);
    }
  }
});

test('files of a recording that main cannot use are named, instead of another engine', () => {
  const guards = readUtf8(`${ROOT}/src/main/recording-path-guards.js`) + readUtf8(`${ROOT}/src/main/transcription/job-ipc.js`);
  for (const [text, expected] of [
    ['Audio file was not found.', 'Audio file not found. It may have been moved or deleted. If you moved it, put it back in the recordings folder, then retry.'],
    ['Audio file must be in the recordings directory.', 'This recording points to an audio file outside the recordings folder, so AvaNevis can’t use it.'],
    ['Meeting transcript file was not found.', 'Transcript file not found. It may have been moved or deleted. If you moved it, put it back in the recordings folder, then retry.'],
    ['Meeting transcript must be a Markdown file in the recordings directory.', 'This recording points to a transcript file outside the recordings folder, so AvaNevis can’t use it.'],
    ['Meeting is missing audio or transcript path.', 'AvaNevis does not know where the audio file or the transcript file of this recording is, so it can’t transcribe it.'],
  ]) {
    assert.ok(guards.includes(`Error('${text}')`), text);
    const view = describeTranscriptionError(received(text));
    assert.equal(view.message, `Transcription failed. ${expected}`);
    assert.doesNotMatch(view.message, /engine/);
    assert.equal(view.details, text);
  }
  assert.equal(describeTranscriptionError(received('Meeting not found: 7')).message, 'Transcription failed. This recording is no longer in Library.');
});

test('every engine code has a sentence without a code in it, and stays readable in the details', () => {
  for (const [engine, parts] of Object.entries(ENGINE_CODES)) {
    for (const part of parts) {
      const code = `${engine}_${part}`;
      const view = describeTranscriptionError(code);
      assert.equal(view.known, true, code);
      assert.equal(view.details, code);
      assert.match(view.message, /^Transcription failed\. .+\.$/);
      // Which model it was stands in Details, not in the sentence.
      if (!/_SETUP_|REMOVE_REFUSED|INSUFFICIENT_MEMORY|PATH_TOO_LONG|_LOCK_|URL_DISALLOWED/.test(code)) assert.doesNotMatch(view.message, /Parakeet|Qwen|TinyASR/, code);
    }
  }
  for (const [code, sentence] of Object.entries(TRANSCRIPTION_ERROR_SENTENCES)) {
    assert.doesNotMatch(sentence, /[A-Z]+_[A-Z]+|attempt|artifact|adapter|meeting/i, code);
  }
});

test('damaged files say Repair', () => {
  for (const code of ['PARAKEET_ARTIFACT_INVALID', 'PARAKEET_RUNTIME_INVALID', 'QWEN3_ASR_ARTIFACT_INVALID', 'QWEN3_ASR_RUNTIME_INVALID',
    'TINYASR_ARTIFACT_INVALID', 'TINYASR_RUNTIME_INVALID']) {
    assert.match(describeTranscriptionError(code).message, /Repair (?:them|speech files) in Settings > Transcription, then retry\.$/);
  }
});

test('a TinyASR model that was never downloaded is not called damaged, and the page names it when it knows it', () => {
  const missingModel = 'Download TinyASR Persian to transcribe this recording.';
  for (const error of ['TINYASR_NOT_INSTALLED', 'TinyASR model is not on this device.']) {
    assert.equal(describeTranscriptionError(error).message, 'Transcription failed. Speech files aren’t set up yet. Set them up, then retry.');
    assert.equal(describeTranscriptionError(error, { missingModel }).message, `Transcription failed. ${missingModel}`);
  }
});

test('an engine from before an app update asks for Repair and is not called damaged', () => {
  for (const code of ['PARAKEET_REPAIR_NEEDED', 'QWEN3_ASR_REPAIR_NEEDED']) {
    assert.equal(describeTranscriptionError(code).message, 'Transcription failed. Speech files need a one-time repair after updating. Repair them in Settings > Transcription, then retry.');
  }
});

test('a GPU that could not be used is explained for the computer at hand, whether main sends the code or its text', () => {
  const parakeet = 'Transcription failed. Couldn’t use the NVIDIA card. Update the driver and restart, or switch to processor in Settings, then retry.';
  const qwen = 'Transcription failed. Couldn’t use the NVIDIA card. Update the driver and restart, then retry. Or select Choose another model.';
  // A Mac has no NVIDIA driver, no CUDA and no CPU option.
  const parakeetMac = 'Transcription failed. Couldn’t use this Mac’s graphics. Restart AvaNevis, then retry.';
  const qwenMac = 'Transcription failed. Couldn’t use this Mac’s graphics. Restart AvaNevis, then retry. Or select Choose another model.';
  for (const [platform, forParakeet, forQwen] of [
    ['win32', parakeet, qwen], ['linux', parakeet, qwen], ['unknown', parakeet, qwen], ['darwin', parakeetMac, qwenMac],
  ]) {
    for (const [error, expected] of [
      ['PARAKEET_GPU_UNAVAILABLE', forParakeet], ['The Parakeet GPU is unavailable for this attempt.', forParakeet],
      ['QWEN3_ASR_GPU_UNAVAILABLE', forQwen],
      ['Qwen3-ASR could not use the graphics card (GPU) and does not switch to the processor on its own. Restart the computer, then try again.', forQwen],
      ['Qwen3-ASR Metal acceleration is only available on Apple Silicon macOS.', forQwen],
    ]) {
      const view = describeTranscriptionError(received(error), { platform });
      assert.deepEqual([view.known, view.message, view.details], [true, expected, error], platform);
    }
  }
});

test('a plain text of main that names the next step stays as it is', () => {
  for (const text of [
    'Set up Parakeet v3 in Settings > Transcription first.',
    'Parakeet v3 is not ready on the NVIDIA graphics card. Check it in Settings > Transcription, or choose CPU (int8) there.',
  ]) {
    const view = describeTranscriptionError(new Error(`Error invoking remote method 'retry-transcription': Error: ${text}`));
    assert.deepEqual([view.message, view.details], [`Transcription failed. ${text}`, '']);
  }
});

test('a cancel, a second start and a recording that is gone are not called failed', () => {
  for (const [error, expected] of [
    // Nobody can tell for every cancel that the transcript from before is in place, so none says it.
    ['Cancelled by user', /^Transcription canceled\. Your recording is still saved\. Retry anytime\.$/],
    ['TRANSCRIPTION_CANCELLED', /^Transcription canceled\. Your recording is still saved\. Retry anytime\.$/],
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
    'Transcription failed. Transcription timed out. Close other apps and retry, or choose another model.');
  for (const label of ['Parakeet', 'Qwen3-ASR']) {
    assert.match(describeTranscriptionError(received(`${label} transcription deadline expired.`)).message, /^Transcription failed\. Transcription timed out\. /);
  }
  assert.equal(describeTranscriptionError('Meeting lookup timed out after 1 minute.').message, GENERAL);
});

test('an unknown text gets the general next step, and its details name no user', () => {
  const view = describeTranscriptionError('ffmpeg failed for C:\\Users\\mina\\recordings\\a.wav', { lead: 'Transcription of "Standup" failed.' });
  assert.equal(view.message, GENERAL.replace('Transcription failed.', 'Transcription of "Standup" failed.'));
  assert.equal(view.details, 'ffmpeg failed for ~\\recordings\\a.wav');
  assert.equal(describeTranscriptionError('NEW_CODE_OF_TOMORROW').details, 'NEW_CODE_OF_TOMORROW');
});

test('the engine that would run is named where a sentence has a place for it', () => {
  assert.match(describeTranscriptionError('WHISPER_RETIRED', { runLabel: 'Parakeet v3' }).message, /transcribe with Parakeet v3\./);
  assert.match(describeTranscriptionError('WHISPER_RETIRED').message, /transcribe with a current transcription model\./);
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

test('a recording made for another engine says how to get to it, also when an earlier version stored the way over Settings', async () => {
  const { text, received } = await refusalForKeptRequest(
    { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', language: 'fa' }, { engine: 'parakeet' },
  );
  const ending = ' This recording was made for Qwen3-ASR 0.6B. To use it, select Choose another model, then Qwen3-ASR 0.6B.';
  assert.ok(text.endsWith(ending), text);
  const view = describeTranscriptionError(received);
  assert.deepEqual([view.known, view.message, view.details], [true, `Transcription failed. ${text}`, '']);
  const old = text.replace('select Choose another model, then Qwen3-ASR 0.6B.', 'choose Qwen3-ASR 0.6B in Settings > Transcription, then retry.');
  const stored = describeTranscriptionError(old);
  assert.deepEqual([stored.message, stored.details], [`Transcription failed. ${text}`, old]);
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
    'Transcription failed. Ran out of memory. Close other apps and retry. Your recording is still saved, and any earlier transcript was kept.', '',
  ]);
  assert.equal(describeTranscriptionError('PARAKEET_OUT_OF_MEMORY').message, view.message);
});

test('the stored text about names that changed during the run is shown with the name of the button', () => {
  // This text is in the library, so it stays as main writes it.
  const { TRANSCRIPT_CHANGED, createTranscriptChangedError } = require('../../src/main/transcription/transcript-replacement');
  assert.equal(TRANSCRIPT_CHANGED, 'TRANSCRIPT_CHANGED_DURING_ATTEMPT');
  const view = describeTranscriptionError(createTranscriptChangedError().message);
  assert.deepEqual([view.message, view.details], [
    'Transcription failed. Speaker names or the transcript changed during transcription, so nothing was replaced. Select Retry.', '',
  ]);
});

test('in the Retranscribe window no sentence names a button that the window does not have', () => {
  const codes = [...Object.keys(TRANSCRIPTION_ERROR_SENTENCES), 'SOMETHING_UNKNOWN'];
  for (const platform of ['linux', 'darwin', 'win32']) {
    for (const code of codes) {
      const { message } = describeTranscriptionError(code, { inWindow: true, platform, runLabel: 'Parakeet v3' });
      assert.doesNotMatch(message, /Retry|retry|Choose another model(?! above)|choose another model(?! above)/, `${code}: ${message}`);
    }
  }
  const old = 'This recording was made for Qwen3-ASR 0.6B. To use it, choose Qwen3-ASR in Settings > Transcription, then retry.';
  assert.match(describeTranscriptionError(old, { inWindow: true }).message, /To use it, choose Qwen3-ASR 0\.6B above\.$/);
});

test('a cancel that an earlier version stored with two L is still read as one', () => {
  const { describeAddonError } = require('../../src/renderer/ai-addon-error-helpers');
  const say = (text) => describeTranscriptionError(text).message;
  for (const [text, sentence] of [
    ['Cancelled by user', /^Transcription canceled\./],
    ['Parakeet transcription was cancelled.', /^Transcription canceled\./],
    ['Parakeet setup was cancelled.', null],
  ]) {
    const spelledNew = text.replace('ancelled', 'anceled');
    assert.equal(say(text), say(spelledNew), text);
    if (sentence) assert.match(say(text), sentence);
  }
  for (const text of ['Summaries & Chat setup was cancelled.', 'Repair was cancelled. The model keeps using CUDA 12 until you repair it.']) {
    const read = (value) => { const { known, message, isCancelled } = describeAddonError(value, { feature: 'summary', action: 'setup' }); return [known, message.replace('cancelled', 'canceled'), isCancelled]; };
    assert.deepEqual(read(text), read(text.replace('cancelled', 'canceled')), text);
  }
});
