'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { summarizeAiBackendError } = require('../../src/main-process-helpers');
const { describeAddonError, describeGpuCheckError } = require('../../src/renderer/ai-addon-error-helpers');

const speaker = (error, action = 'setup', more = {}) => describeAddonError(error, { feature: 'diarization', action, isStoreBuild: false, platform: 'linux', ...more });
const summary = (error, action = 'setup', more = {}) => describeAddonError(error, { feature: 'summary', action, isStoreBuild: false, platform: 'linux', ...more });
const { buildAiAddonStatus } = require('../../src/ai-addon-state');
const { evaluateWindowsSystemCudaBackends } = require('../../src/main-process/system-cuda-detector');
const { getDiarizationSetupMessage, getSummarySetupMessage } = require('../../src/renderer/history-detail-helpers');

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

test('a Mac whose GPU was not used gets a step for a Mac', () => {
  const raw = summarizeAiBackendError({ errorOutput: 'Traceback (most recent call last):\nERROR: speakrs-cli produced an unexpected device.' });
  assert.equal(speaker(raw, 'setup', { platform: 'darwin' }).message,
    'Speaker Identification was not set up. It could not use this Mac’s GPU. Restart AvaNevis, then try again.');
  assert.match(speaker(raw).message, /Update the NVIDIA driver/);
});

test('a Mac hears nothing about NVIDIA or CUDA, and no other computer about a Mac', () => {
  const texts = [
    'speakrs-cli produced an unexpected device.', 'Speakrs did not validate on the required accelerator.', 'Local summary model did not validate on the required accelerator.',
    'Speaker diarization requires either CUDA or Metal/MPS acceleration; CPU fallback is disabled.', 'The NVIDIA GPU has not been checked yet.', 'nvidia-smi could not start', 'device check failed',
    'System CUDA check worker did not end in time', 'No NVIDIA GPU was found.', 'An NVIDIA GPU is required', 'GTX 1080 is older than CUDA 13 supports', 'NVIDIA driver 535 is too old',
    'Update your NVIDIA driver', 'NVIDIA CUDA 13 Toolkit is missing', 'cuDNN 9 is missing', 'Speaker Identification on Linux requires an NVIDIA GPU.', 'No verified local runtime for this platform', 'boom',
    'Summary model cache is missing.', 'timed out', 'Repair failed: x. The model keeps using its older macOS Metal runtime.', 'Repair was cancelled. The model keeps using its older macOS Metal runtime until Repair finishes.',
  ];
  for (const raw of texts) {
    for (const action of ['setup', 'repair', 'validate', 'remove', '']) {
      for (const [describe, isStoreBuild] of [[speaker, false], [summary, false], [speaker, true], [summary, true]]) {
        assert.doesNotMatch(describe(raw, action, { platform: 'darwin' }).message, /NVIDIA|CUDA|driver|GTX|GPU Acceleration/, `${action}: ${raw}`);
        if (/macOS/.test(raw)) continue;
        for (const platform of ['win32', 'linux']) assert.doesNotMatch(describe(raw, action, { platform, isStoreBuild }).message, /\bMac\b|macOS|Apple/, `${platform} ${action}: ${raw}`);
      }
    }
  }
});

test('a failed removal advises to try the removal again, never a set-up or a repair', () => {
  const left = 'The previous speaker engine could not be removed completely.';
  assert.equal(speaker(left, 'remove').message,
    'Speaker Identification was not removed. Some of its files are still on this device. Close other programs that may use them, then try to remove it again.');
  assert.match(speaker(left).message, /Some files of an earlier version could not be deleted\. .* then set it up again\.$/);
  for (const raw of ['Refusing to traverse a symlinked or non-directory local AI add-on path.', "EBUSY: resource busy or locked, rmdir '/x'", 'boom', 'Speakrs exited with code 1']) {
    assert.doesNotMatch(speaker(raw, 'remove').message, /[Ss]et up|set it up|Repair|Check setup/, raw);
    assert.match(speaker(raw, 'remove').message, /try (?:to remove it )?again/i, raw);
  }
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

test('the Store version says what Speaker Identification and Summaries & Chat need on a computer whose GPU cannot run them', () => {
  const distributionMode = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };
  const tooOld = (name) => `This NVIDIA GPU is too old. ${name} needs a GTX 16 or RTX 20 series GPU, or a newer one.`;
  const noToolkit = 'Summaries & Chat needs an NVIDIA GPU and the CUDA 13 Toolkit. See Settings > GPU Acceleration for what is missing.';
  const oldDriver = 'The NVIDIA driver is too old. Update it, restart the computer, then select Re-check in Settings > GPU Acceleration.';
  for (const [driver, speakers, summaries] of [
    [{ available: false }, 'No NVIDIA GPU was found. Speaker Identification needs an NVIDIA GPU and its driver.', noToolkit],
    [{ available: true, gpuName: 'NVIDIA GeForce GTX 1080', driverVersion: '580.10', maxCudaVersion: '13.0', maxCudaMajor: 13, computeCapability: 6.1 },
      tooOld('Speaker Identification'), tooOld('Summaries & Chat')],
    [{ available: true, gpuName: 'NVIDIA GeForce RTX 3060', driverVersion: '472.12', maxCudaVersion: '11.4', maxCudaMajor: 11, computeCapability: 8.6 }, oldDriver, oldDriver],
  ]) {
    const systemCuda = evaluateWindowsSystemCudaBackends({ driver, llamaCudaMajor: 13 });
    const { features } = buildAiAddonStatus({
      userDataDir: '/tmp/avanevis-no-gpu', platform: 'win32', arch: 'x64', manifest: {}, cudaStatus: { windowsCudaMode: 'system', systemCuda }, distributionMode,
    });
    const shown = { platform: 'win32', isStoreBuild: true };
    assert.deepEqual([features.diarization.status, features.summary.status], ['unsupported', 'unsupported']);
    assert.equal(getDiarizationSetupMessage(features.diarization, shown), speakers);
    assert.equal(getSummarySetupMessage(features.summary, shown), summaries);
  }
  assert.equal(getDiarizationSetupMessage({ status: 'unsupported' }, { platform: 'win32' }),
    'Speaker Identification needs an NVIDIA GPU and its driver, or a Mac with Apple Silicon.');
});
