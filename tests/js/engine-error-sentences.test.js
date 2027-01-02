'use strict';

// What a person reads when a set-up, repair, check or removal of a transcription engine fails.

const test = require('node:test');
const assert = require('node:assert/strict');

const { ROOT, readThrownTranscriptionErrors, readUtf8 } = require('./source-scan-helpers');
const { TRANSCRIPTION_ERROR_SENTENCES, describeEngineError, describeTranscriptionError } = require('../../src/renderer/transcription-error-helpers');

const GENERAL = 'Try again. If it still fails, restart AvaNevis.';
const TECHNICAL = /[A-Z0-9]+_[A-Z0-9_]+|SHA|checksum|\bRuntime(?:Error)|remote method|\/home\/|allowlist|adapter|Please|!|undefined|\{/;
const engineOf = (text) => { if (/tinyasr/i.test(text)) return 'tinyasr'; return /qwen/i.test(text) ? 'qwen3-asr' : 'parakeet'; };
const describe = (error, options = {}) => describeEngineError(error, { platform: 'linux', isStoreBuild: false, ...options });

test('no text of main about an engine reaches the sentence, and each stays in the details', () => {
  for (const { code, text } of readThrownTranscriptionErrors().map((entry) => (typeof entry === 'string' ? { text: entry } : entry))) {
    for (const action of ['install', 'repair', 'validate', 'remove', 'status']) {
      const engine = engineOf(`${text} ${code}`);
      const view = describe({ ok: false, code, message: text }, { engine, action });
      assert.doesNotMatch(view.message, TECHNICAL, `${code} ${text}`);
      assert.match(view.message, /^(?:Parakeet v3|Qwen3-ASR|TinyASR|The check of|AvaNevis could not check) /);
      assert.equal(view.details, text);
    }
  }
});

test('every code of an engine has a sentence of its own in a set-up', () => {
  for (const code of Object.keys(TRANSCRIPTION_ERROR_SENTENCES).filter((name) => /^(?:PARAKEET|QWEN3_ASR|TINYASR)_(?!GUIDED|UNSUPPORTED_LANGUAGE|LANGUAGE_REQUIRED|SETUP_CANCELLED|CPU_)/.test(name))) {
    const engine = engineOf(code);
    const view = describe({ code, message: 'raw' }, { engine });
    assert.ok(!view.message.endsWith(GENERAL), code);
    assert.doesNotMatch(view.message, TECHNICAL, code);
  }
});

test('a failure says what did not happen, why, and the next step', () => {
  const cases = [
    [{ message: 'Download failed: the connection was interrupted. Check your connection and try again.' }, {},
      'Parakeet v3 was not set up. The internet connection was interrupted during the download. Check your connection, then try again.'],
    [{ code: 'INSUFFICIENT_DISK_SPACE', message: 'Not enough free disk space for Parakeet v3. Free 1.27 GB and retry.' }, { action: 'repair' },
      'Parakeet v3 was not repaired. There is not enough free space on this computer. Free 1.27 GB, then try again.'],
    [{ code: 'PARAKEET_ARTIFACT_INVALID', message: 'Parakeet pinned file is missing.' }, { action: 'validate' },
      'The check of Parakeet v3 did not succeed. Its files are missing or damaged. Select Repair.'],
    [{ code: 'PARAKEET_ARTIFACT_INVALID', message: 'Parakeet pinned file is missing.' }, {},
      'Parakeet v3 was not set up. The downloaded files did not pass a check, so they were not used. Try again.'],
    [{ code: 'QWEN3_ASR_SETUP_BUSY', message: 'Wait for active transcription or setup work to finish before removing Qwen3-ASR.' }, { engine: 'qwen3-asr', action: 'remove' },
      'Qwen3-ASR was not removed. It is in use or being set up. Wait until that has finished, then try again.'],
    [new Error("Error invoking remote method 'get-transcription-engine-status': TypeError: x is not a function"), { action: 'status' },
      `AvaNevis could not check Parakeet v3. ${GENERAL}`],
    [{ code: 'PARAKEET_GPU_UNAVAILABLE', message: 'NVIDIA driver 535.10 does not support CUDA 13.' }, {},
      'Parakeet v3 was not set up. The NVIDIA driver is too old. Update it, restart your computer and try again.'],
  ];
  for (const [error, options, message] of cases) assert.equal(describe(error, options).message, message);
  const unknown = describe(new Error("Error invoking remote method 'x': Error: spawn /home/ann/avanevis/python EIO"));
  assert.equal(unknown.message, `Parakeet v3 was not set up. ${GENERAL}`);
  assert.equal(unknown.details, 'spawn ~/avanevis/python EIO');
});

test('only the Store version sends a person to CUDA 13, because the direct version downloads its own', () => {
  for (const [engine, code] of [['parakeet', 'PARAKEET_GPU_UNAVAILABLE'], ['qwen3-asr', 'QWEN3_ASR_GPU_UNAVAILABLE']]) {
    const direct = [describe({ code }, { engine }), describeTranscriptionError(code, { platform: 'win32', isStoreBuild: false })];
    const store = [describe({ code }, { engine, platform: 'win32', isStoreBuild: true }), describeTranscriptionError(code, { platform: 'win32', isStoreBuild: true })];
    const mac = [describe({ code }, { engine, platform: 'darwin' }), describeTranscriptionError(code, { platform: 'darwin', isStoreBuild: false })];
    for (const { message } of direct) {
      assert.doesNotMatch(message, /CUDA/);
      assert.match(message, /Update the driver(?:, restart your computer| and restart)/);
    }
    for (const { message } of store) assert.match(message, /driver, CUDA 13 and cuDNN 9 in Settings > GPU Acceleration/);
    for (const { message } of mac) assert.doesNotMatch(message, /NVIDIA|CUDA|CPU/);
  }
});

test('a path that is too long for Windows has no advice that cannot help', () => {
  // Main refuses the path by its length, whatever Windows is set to.
  const view = describe({ code: 'PARAKEET_PATH_TOO_LONG', message: 'Parakeet GPU runtime path exceeds Windows path length limits (273 > 259 chars for cudart64_13.dll). Use a shorter user-data directory.' }, { platform: 'win32' });
  assert.equal(view.message, 'Parakeet v3 was not set up. The AvaNevis folder path is too long for graphics files. Switch to processor in Settings > Transcription.');
  assert.doesNotMatch(describeTranscriptionError('PARAKEET_PATH_TOO_LONG', { platform: 'win32' }).message, /long paths/);
});

test('a Mac hears nothing about NVIDIA, CUDA or Windows, and no other computer about a Mac', () => {
  const thrown = readThrownTranscriptionErrors().map((entry) => (typeof entry === 'string' ? { text: entry } : entry));
  const errors = [
    ...thrown.map(({ code, text }) => ({ code, message: text })),
    ...Object.keys(TRANSCRIPTION_ERROR_SENTENCES).filter((code) => code !== 'STORE_RUNTIME_DOWNLOAD_DISABLED' && code !== 'STORE_BUNDLED_RUNTIME_MISSING').map((code) => ({ code, message: code })),
    ...['No NVIDIA GPU or driver was detected.', 'NVIDIA driver 535.10 is too old', 'Parakeet GPU setup requires an NVIDIA GPU and CUDA 13 driver, but the NVIDIA GPU check failed.'].map((message) => ({ message })),
  ];
  for (const error of errors) {
    for (const [platform, foreign] of [['darwin', /NVIDIA|CUDA|driver|GTX|Windows|Linux|CPU option/], ['win32', /\bMac\b|macOS|Apple/], ['linux', /\bMac\b|macOS|Apple/]]) {
      if (platform === 'darwin' && error.code === 'PARAKEET_PATH_TOO_LONG') continue; // Only Windows has that limit.
      const engine = engineOf(error.code || error.message);
      const views = ['install', 'validate', 'remove', ''].map((action) => describe(error, { engine, action, platform }));
      // A text that is already plain stands as main wrote it.
      const told = describeTranscriptionError(error, { platform, isStoreBuild: false });
      for (const { message } of [...views, ...(told.message.includes(error.message) ? [] : [told])]) assert.doesNotMatch(message, foreign, `${platform}: ${error.code} ${error.message}`);
    }
  }
});

test('a cancelled job is known as cancelled, by its code or by its text', () => {
  for (const error of [{ code: 'AI_ADDON_SETUP_CANCELLED' }, { code: 'QWEN3_ASR_SETUP_CANCELLED', message: 'x' }, new Error('Parakeet setup was cancelled.')]) {
    assert.equal(describe(error).isCancelled, true);
  }
  assert.equal(describe({ code: 'PARAKEET_SETUP_BUSY' }).isCancelled, false);
});

test('a status without an action reads as a whole sentence about the engine', () => {
  const status = (message, code, engine) => describe({ message, code }, { action: '', engine }).message;
  assert.equal(status('An earlier Parakeet runtime is installed. Use Repair in Settings to download the one this version of AvaNevis needs.', 'PARAKEET_ARTIFACT_INVALID'),
    'AvaNevis was updated, so Parakeet v3 needs a one-time repair. Select Repair.');
  assert.equal(status('Parakeet runtime was built for cp313.', 'PARAKEET_ARTIFACT_INVALID'), 'Parakeet v3 files are missing or damaged. Select Repair.');
  assert.equal(status('Qwen3-ASR requires Windows 10/11 x64.', 'QWEN3_ASR_UNSUPPORTED_TARGET', 'qwen3-asr'), 'Qwen3-ASR does not run on this computer. Choose Parakeet v3 instead.');
});

test('the texts of a failed download in main are the texts that the page knows', () => {
  const source = readUtf8(`${ROOT}/src/ai-addon/download-helpers.js`);
  for (const text of ['could not connect to the download server', 'the connection was interrupted', 'the download could not be resumed', 'the file is larger than expected',
    'not enough free disk space', 'could not save the file', 'the download source does not use HTTPS', 'is not an approved download source', 'the server redirected',
    'the server sent an address', 'returned HTTP', 'could not verify the file']) assert.ok(source.includes(text), text);
  for (const text of ['could not connect to the download server. Check it.', 'the connection was interrupted. Check it.', 'the download could not be resumed. Try again.',
    'the file is larger than expected. Try again later.', 'not enough free disk space. Free up space and try again.', 'could not save the file. Check it.',
    'the download source does not use HTTPS.', 'cdn.example.org is not an approved download source.', 'the server redirected too many times. Try again later.',
    'the server sent an address that is not valid. Try again later.', 'cdn.example.org returned HTTP 503. Try again later.', 'could not verify the file. Try again.']) {
    const { message } = describe(new Error(`Download failed: ${text}`));
    assert.ok(!message.endsWith(GENERAL), text);
    assert.doesNotMatch(message, /Download failed|HTTP|example\.org/);
  }
});
