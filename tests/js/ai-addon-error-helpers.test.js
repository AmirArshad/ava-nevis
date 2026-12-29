'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { describeAddonError, describeGpuCheckError } = require('../../src/renderer/ai-addon-error-helpers');

const speaker = (error, action = 'setup') => describeAddonError(error, { feature: 'diarization', action, isStoreBuild: false });
const summary = (error, action = 'setup', more = {}) => describeAddonError(error, { feature: 'summary', action, isStoreBuild: false, ...more });

test('a failed set-up says what happened and the next step, in the words of the feature', () => {
  for (const [raw, expected] of [
    ['Download failed: could not connect to the download server. Check your connection and try again.', 'The download server could not be reached. Check your internet connection, then try again.'],
    ['Download failed: could not verify the file. Try again.', 'The downloaded files did not pass a check, so they were not used. Try again.'],
    ['Not enough free disk space for the summary model download and setup.', 'There is not enough free space on this computer. Free some space, then try again.'],
    ['Failed to inspect llama.cpp runtime archive: tar exited with code 2.', 'The downloaded files could not be unpacked. Check the free space on this computer, then try again.'],
    ['Summary runtime file hash mismatch: bin/llama-cli', 'Its files are missing or damaged. Try again.'],
    ['llama.cpp runtime validation failed.', 'It did not pass the test of its files. Restart AvaNevis, then try again.'],
    ['Setup is already running.', 'Other work with a local model is still running. Wait until it has finished, then try again.'],
  ]) {
    assert.deepEqual(summary({ message: raw }), { known: true, message: `Summaries & Chat was not set up. ${expected}`, details: raw, isCancelled: false }, raw);
  }
  assert.equal(speaker('Speakrs model directory is invalid.', 'validate').message,
    'The check of Speaker Identification did not succeed. Its files are missing or damaged. Select Set up Speaker Identification.');
  assert.equal(summary('Could not remove the local summary model: EBUSY', 'remove', { name: 'Gemma 4 12B' }).message,
    'Gemma 4 12B was not removed. Some of its files are still on this device. Close other programs that may use them, then select Retry removal.');
});

test('an unknown error gets a general sentence, and its text without the home folder is kept for Details', () => {
  const raw = "Error invoking remote method 'setup-diarization': Error: TypeError: x of undefined at /home/some.user/app/main.js:3";
  assert.deepEqual(speaker(new Error(raw)), {
    known: false,
    message: 'Speaker Identification was not set up. Try again. If it still fails, restart AvaNevis.',
    details: 'x of undefined at ~/app/main.js:3', isCancelled: false,
  });
});

test('CUDA 13 is a step only where a person installs it', () => {
  const raw = 'Local summary model did not validate on the required accelerator.';
  assert.equal(summary(raw).message, 'Summaries & Chat was not set up. It could not use the GPU. Update the NVIDIA driver, restart the computer, then try again.');
  assert.equal(summary(raw, 'setup', { isStoreBuild: true }).message,
    'Summaries & Chat was not set up. It could not use the GPU. Check the NVIDIA driver and CUDA 13 in Settings > GPU Acceleration, then try again.');
});

test('a status stands alone and names its feature, and without an error there is nothing to say', () => {
  assert.equal(speaker('Speakrs exited with code 101', '').message, 'Speaker Identification did not pass the test of its files. Restart AvaNevis, then select Check setup.');
  assert.equal(speaker('Speakrs model directory is invalid.', '').message, 'Speaker Identification files are missing or damaged. Select Set up Speaker Identification.');
  assert.deepEqual(summary('', ''), { known: false, message: '', details: '', isCancelled: false });
  assert.equal(summary('Summary model cache is missing.', '', { name: 'Gemma 4 12B' }).message, 'Gemma 4 12B files are missing or damaged. Select Repair.');
  // A stored text of an earlier version is read the same way.
  assert.match(summary('This Summaries & Chat install uses the older CUDA 12 runtime and must be repaired.', '').message, /^Summaries & Chat uses files of an earlier AvaNevis version .* Select Repair\.$/);
});

test('a cancelled job is no error', () => {
  for (const error of ['Download was cancelled.', 'AI add-on setup was cancelled.', { code: 'AI_ADDON_SETUP_CANCELLED', message: 'x' }]) {
    assert.equal(summary(error).isCancelled, true);
  }
  assert.equal(summary('The previous set-up was cancelled by the system').isCancelled, false);
});

test('a GPU check that failed says what to do about the driver', () => {
  assert.match(describeGpuCheckError('spawn nvidia-smi ENOENT').message, /^The NVIDIA driver was not found\. .* select Re-check\.$/);
  assert.match(describeGpuCheckError('nvidia-smi timed out after 5000 ms').message, /did not answer in time/);
  const other = describeGpuCheckError('NVIDIA-SMI has failed because it couldn’t communicate');
  assert.match(other.message, /did not answer as expected/);
  assert.match(other.details, /couldn’t communicate/);
});
