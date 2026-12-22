'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildOnboardingAddonsStepView,
  buildOnboardingTranscriptionStepView,
} = require('../../src/renderer/onboarding-wizard-step-helpers');

const formatBytes = (bytes) => `${bytes} bytes`;
const CPU = { adapterId: 'cpu-1', device: 'cpu', downloadBytes: 600 };
const CUDA = { adapterId: 'cuda-1', device: 'cuda', downloadBytes: 2600 };
const GPU = { hasGPU: true, computeCapability: '8.9', gpuName: 'RTX 4070' };

function transcriptionView(parakeetStatus, extra = {}) {
  return buildOnboardingTranscriptionStepView({
    platform: 'win32', arch: 'x64', gpuInfo: GPU, formatBytes, parakeetStatus: { availableAdapters: [CPU, CUDA], ...parakeetStatus }, ...extra,
  });
}

test('the transcription step names its state, badge and buttons for each engine status', () => {
  const macAdapter = { adapterId: 'mlx-1', device: 'metal', downloadBytes: 700 };
  const mac = { platform: 'darwin', arch: 'arm64', gpuInfo: null };
  // status, extra input, state, badge, tone, canSetup, canCancel, setup button, setup operation, progress visible
  const table = [
    ['not-installed', {}, 'not-installed', 'Not set up', 'muted', true, false, 'Set up Parakeet', 'install', false],
    ['ready', {}, 'ready', 'Ready', 'ready', false, false, 'Set up Parakeet', 'install', false],
    ['corrupt', {}, 'corrupt', 'Repair required', 'warning', true, false, 'Repair Parakeet', 'repair', false],
    ['unknown', {}, 'unknown', 'Not set up', 'muted', false, false, 'Set up Parakeet', 'install', false],
    ['not-installed', { operation: 'install' }, 'downloading', undefined, 'active', false, true, 'Set up Parakeet', 'install', true],
    ['corrupt', { operation: 'repair', progress: { phase: 'validating' } }, 'validating', undefined, 'active', false, true, 'Set up Parakeet', 'install', true],
    ['not-installed', { operation: 'install', cancelRequested: true }, 'downloading', undefined, 'active', false, false, 'Set up Parakeet', 'install', true],
  ];
  for (const [status, extra, state, badge, tone, canSetup, canCancel, label, operation, busy] of table) {
    for (const machine of [{}, { ...mac, adapter: macAdapter }]) {
      const { adapter, ...platform } = machine;
      const view = transcriptionView({ status, ...(adapter ? { availableAdapters: [adapter] } : {}) }, { ...platform, ...extra });
      const name = `${platform.platform || 'win32'} ${status} ${JSON.stringify(extra)}`;
      assert.equal(view.state, state, name);
      if (badge) assert.equal(view.statusBadge, badge, name);
      else assert.ok(!['Ready', 'Not set up', 'Repair required'].includes(view.statusBadge), name);
      assert.equal(view.statusTone, tone, name);
      assert.deepEqual([view.canSetup, view.canCancel], [canSetup, canCancel], name);
      assert.deepEqual([view.setupButtonLabel, view.setupOperation], [label, operation], name);
      assert.equal(view.cancelButtonLabel, extra.cancelRequested ? 'Cancelling…' : 'Cancel', name);
      assert.equal(view.progress.visible, busy, name);
      assert.equal(view.progress.indeterminate, busy, name);
    }
  }
  const percent = transcriptionView({ status: 'not-installed' }, { operation: 'install', progress: { phase: 'downloading', percent: 40 } });
  assert.deepEqual([percent.progress.percent, percent.progress.indeterminate], [40, false]);
  assert.match(percent.progress.text, /^Downloading Parakeet v3 model and runtime…$/);
  const macProgress = transcriptionView({ status: 'not-installed' }, { ...mac, operation: 'install', progress: { phase: 'downloading', percent: 40 } });
  assert.deepEqual([macProgress.progress.percent, macProgress.progress.indeterminate, macProgress.progress.text],
    [40, false, percent.progress.text]);
  assert.match(percent.consentNote, /^Transcription runs on this device/);
  const lost = transcriptionView({ status: 'device-unavailable', adapterId: 'cuda-1' });
  assert.notEqual(lost.statusBadge, 'Repair required');
  assert.equal(transcriptionView({ status: 'ready' }, { setupBlocked: true }).consentNote.startsWith('Wait'), false);
});

test('the transcription step says why a device cannot transcribe', () => {
  const intel = transcriptionView({ status: 'not-installed' }, { platform: 'darwin', arch: 'x64' });
  assert.match(intel.unsupportedMessage, /requires Apple Silicon/);
  const other = transcriptionView({ status: 'unsupported', message: 'No engine for this PC.' });
  assert.equal(other.unsupportedMessage, 'No engine for this PC.');
  assert.match(transcriptionView({ status: 'unsupported' }).unsupportedMessage, /not supported on this device/);
  for (const view of [intel, other]) {
    assert.deepEqual([view.state, view.canSetup, view.statusBadge, view.showVariantPicker], ['unsupported', false, 'Unsupported', false]);
  }
});

test('the transcription step describes each variant, its size and what is downloaded', () => {
  const ready13 = { driver: { available: true, driverVersion: '581.00' }, cuda13: { version: '13.1' }, backends: { parakeetGpu: { ready: true } } };
  const store = { isStoreBuild: true, systemCuda: ready13 };
  const read = (view) => [view.selectedDevice, view.variantTitle, view.variantDetail, view.downloadBytes, view.downloadSummary, view.consentNote];
  const local = 'Transcription runs on this device. No audio is uploaded.';
  const cpuDetail = 'Model download only. The CPU runtime is included with AvaNevis.';
  assert.deepEqual(read(transcriptionView({ status: 'not-installed' })),
    ['cpu', 'CPU (int8)', cpuDetail, 600, 'Download size: 600 bytes', `Select Set up Parakeet to download the model. ${local}`]);
  assert.deepEqual(read(transcriptionView({ status: 'not-installed' }, { selectedAdapterId: 'cuda-1' })),
    ['cuda', 'NVIDIA GPU (CUDA 13)', 'Includes the Parakeet model and a separate CUDA 13 runtime.', 2600, 'Download size: 2600 bytes',
      `Select Set up Parakeet to download the model and CUDA 13 runtime. ${local}`]);
  assert.deepEqual(read(transcriptionView({ status: 'not-installed' }, store)),
    ['cpu', 'CPU (int8)', 'Model weights only. The CPU runtime is included with AvaNevis.', 600, 'Model weights only: 600 bytes',
      `Select Set up Parakeet to download the model weights. ${local}`]);
  assert.match(transcriptionView({ status: 'not-installed' }, { ...store, selectedAdapterId: 'cuda-1' }).variantDetail, /installed on this PC/);
  assert.match(transcriptionView({ status: 'corrupt' }).consentNote, /^Select Repair Parakeet/);

  const picker = transcriptionView({ status: 'not-installed' }, { selectedAdapterId: 'cuda-1' });
  assert.deepEqual(picker.variants.map((item) => [item.adapterId, item.sizeLabel, item.selected]),
    [['cpu-1', '600 bytes', false], ['cuda-1', '2600 bytes', true]]);
  assert.deepEqual(transcriptionView({ status: 'not-installed' }).variants.map((item) => item.selected), [true, false]);
  assert.deepEqual(transcriptionView({ status: 'not-installed' }, { gpuInfo: null }).variants, []);

  const unsized = { status: 'not-installed', availableAdapters: [{ ...CPU, downloadBytes: null }, { ...CUDA, downloadBytes: null }] };
  assert.deepEqual(transcriptionView(unsized).variants.map((item) => item.sizeLabel), ['Model weights', 'GPU download']);
  assert.equal(transcriptionView(unsized).downloadSummary, 'Model download');
  assert.equal(transcriptionView(unsized, { selectedAdapterId: 'cuda-1' }).downloadSummary, 'Model and CUDA 13 runtime');
  assert.equal(transcriptionView(unsized, store).downloadSummary, 'Model weights only');
  // The status size counts only for the device it was read for.
  assert.equal(transcriptionView({ ...unsized, device: 'cuda', downloadBytes: 9 }).downloadBytes, null);
  assert.equal(transcriptionView({ ...unsized, device: 'cpu', downloadBytes: 9 }).downloadBytes, 9);

  const macView = (adapter) => transcriptionView({ status: 'not-installed', availableAdapters: [adapter] }, { platform: 'darwin', arch: 'arm64', gpuInfo: null });
  assert.equal(macView({ adapterId: 'mlx-1', device: 'mps', downloadBytes: 700 }).downloadSummary, 'Download size: 700 bytes');
  assert.equal(macView({ adapterId: 'mlx-1', device: 'metal' }).downloadSummary, 'Model download');
  assert.equal(transcriptionView({ status: 'not-installed', adapterId: 'saved-1', requiredFreeBytes: 50, availableAdapters: [] }).downloadSummary,
    'Model download. Requires about 50 bytes free disk space.');
});

test('the transcription step explains why the GPU is not offered', () => {
  const cpuNote = ' CPU transcription is available after downloading the Parakeet model.';
  const old = { hasGPU: true, computeCapability: '6.1' };
  const linuxOld = { platform: 'linux', gpuInfo: { ...GPU, driverVersion: '550.10' } };
  const windowsOld = { systemCuda: { driver: { available: true }, backends: { parakeetGpu: { status: 'driver_too_old' } } } };
  const note = (extra, status = 'not-installed') => transcriptionView({ status, adapterId: 'cpu-1' }, extra).gpuNote;
  assert.equal(note({}), '');
  assert.equal(note({ gpuInfo: null }), '');
  assert.equal(note({ gpuInfo: old }), `GPU transcription requires a Turing or newer NVIDIA GPU.${cpuNote}`);
  assert.equal(note({ gpuInfo: old }, 'ready'), 'GPU transcription requires a Turing or newer NVIDIA GPU.');
  assert.equal(note(windowsOld), `GPU transcription requires NVIDIA driver 580.00 or newer for CUDA 13.${cpuNote}`);
  assert.match(note(linuxOld), /^GPU transcription requires NVIDIA driver 580\.\d+(\.\d+)? or newer for CUDA 13\./);
  assert.notEqual(note(linuxOld), note(windowsOld));
  assert.equal(note({ isStoreBuild: true, systemCuda: { driver: { available: true } } }),
    `GPU transcription requires the CUDA 13 Toolkit and cuDNN 9 for CUDA 13 on this PC.${cpuNote}`);
});

const MODEL = { modelId: 'm1', modelName: 'Model One', additionalDownloadBytes: 500, modelDownloadBytes: 300, recommended: true };

function addonsView({ diarization = {}, summary = {}, models = [MODEL], ...extra } = {}) {
  const supported = { supported: true };
  return buildOnboardingAddonsStepView({
    platform: 'darwin', arch: 'arm64', formatBytes, ...extra,
    aiStatus: {
      features: {
        diarization: diarization && { status: 'notConfigured', availability: supported, ...diarization },
        summary: summary && { status: 'notConfigured', availability: supported, ...summary },
      },
      summaryLibrary: { models },
    },
  });
}

test('the add-ons step gives each add-on its badge, buttons and progress, and blocks the other one while busy', () => {
  const progress = { active: true, percent: 41.6, message: 'Working…' };
  const waiting = { active: true };
  const states = [
    // progress, feature status, badge, tone, [setup, cancel shown], percent, text, cancelling
    [null, {}, 'Optional', 'muted', [true, false], null, /^Setting up/],
    [null, { status: 'ready', setupComplete: true }, 'Ready', 'ready', [false, false], null, /^Setting up/],
    [null, { status: 'validating' }, 'Setting up', 'active', [false, true], null, /^Setting up/],
    [waiting, {}, 'Setting up', 'active', [false, true], null, /^Setting up/],
    [progress, {}, 'Setting up', 'active', [false, true], 42, /^Working…$/],
    [{ ...progress, cancelling: true }, {}, 'Setting up', 'active', [false, true], 42, /^Working…$/],
    [{ ...progress, terminal: true }, {}, 'Optional', 'muted', [true, false], 42, /^Working…$/],
  ];
  for (const [progressInput, status, badge, tone, buttons, percent, text] of states) {
    for (const [own, other, key] of [['diarization', 'summary', 'diarizationProgress'], ['summary', 'diarization', 'summaryProgress']]) {
      const view = addonsView({ [own]: status, [key]: progressInput, models: own === 'summary' && status.setupComplete ? [] : [MODEL] });
      const name = `${own} ${JSON.stringify([progressInput, status])}`;
      const busy = tone === 'active';
      const cancelling = Boolean(progressInput?.cancelling);
      assert.deepEqual([view[own].statusBadge, view[own].statusTone], [badge, tone], name);
      assert.deepEqual([view[own].showSetupButton, view[own].showCancelButton], buttons, name);
      assert.deepEqual([view[own].cancelDisabled, view[own].cancelButtonLabel], [cancelling, cancelling ? 'Cancelling…' : 'Cancel'], name);
      assert.equal(view[own].progress.percent, percent, name);
      assert.match(view[own].progress.text, text, name);
      assert.deepEqual([view.anyAddonBusy, view[other].setupDisabled, view[own].setupDisabled], [busy, busy, false], name);
    }
  }
  const failed = { error: true, message: 'Download failed.' };
  const both = addonsView({ diarizationProgress: failed, summaryProgress: failed });
  assert.deepEqual([both.diarization.errorText, both.summary.errorText], ['Download failed.', 'Download failed.']);
  const fine = addonsView({ diarizationProgress: { message: 'ok' }, summaryProgress: { message: 'ok' } });
  assert.deepEqual([fine.diarization.errorText, fine.summary.errorText], ['', '']);
});

test('the add-ons step gives the first reason an add-on is not available', () => {
  const nvidia = { hasNvidiaGpu: true, gpuInfo: GPU };
  const linux = (driverVersion) => ({ platform: 'linux', arch: 'x64', hasNvidiaGpu: true, gpuInfo: { ...GPU, driverVersion } });
  const requirement = (own, input) => {
    const view = addonsView(input);
    assert.equal(view[own].isEligible, false, JSON.stringify(input));
    assert.equal(view[own].statusBadge, 'Unavailable');
    assert.equal(view[own].showSetupButton, false);
    return view[own].requirementText;
  };
  assert.equal(requirement('diarization', { diarization: { cliPresent: false, cliMissingMessage: 'Reinstall it.' } }), 'Reinstall it.');
  assert.equal(requirement('diarization', { diarization: { cliPresent: false, error: 'Broken.' } }), 'Broken.');
  assert.match(requirement('diarization', { diarization: { cliPresent: false } }), /Reinstall AvaNevis/);
  const blocked = { availability: { supported: false, reason: ' No GPU here. ' } };
  assert.equal(requirement('diarization', { diarization: blocked }), 'No GPU here.');
  assert.equal(requirement('summary', { summary: blocked }), 'No GPU here.');
  assert.match(requirement('diarization', linux('470.10')), /on Linux requires an NVIDIA GPU .* and driver \S+ or newer\./);
  assert.match(requirement('summary', linux('550.10')), /on Linux requires an NVIDIA GPU .* and driver \S+ or newer for CUDA 13\./);
  assert.equal(addonsView(linux('550.10')).diarization.isEligible, true);
  assert.match(requirement('diarization', { platform: 'win32', arch: 'x64', gpuInfo: { hasGPU: false } }), /needs a compatible NVIDIA GPU and driver/);
  assert.match(requirement('summary', { platform: 'win32', arch: 'x64', gpuInfo: { hasGPU: false } }), /require an NVIDIA GPU and driver/);
  assert.equal(addonsView({ platform: 'win32', arch: 'x64', ...nvidia }).summary.requirementText, '');

  const small = { ...MODEL, fit: { status: 'needs_more_memory' } };
  const full = { ...MODEL, modelId: 'm2', storageFit: { ok: false } };
  const memory = addonsView({ models: [small] }).summary;
  assert.deepEqual([memory.memoryInsufficient, memory.storageInsufficient, memory.showModelPicker, memory.showSetupButton, memory.statusBadge],
    [true, false, false, false, 'Unavailable']);
  assert.match(memory.requirementText, /needs more GPU or unified memory/);
  const storage = addonsView({ models: [small, full] }).summary;
  assert.deepEqual([storage.memoryInsufficient, storage.storageInsufficient, storage.showSetupButton, storage.statusBadge],
    [false, true, false, 'Unavailable']);
  assert.match(addonsView({ models: [full] }).summary.requirementText, /Not enough free disk space/);
});

test('the add-ons step names the model, its size and what the setup button does', () => {
  const read = (view) => [view.selectedModelId, view.selectedModelName, view.buttonLabel, view.showSetupButton, view.downloadNote];
  assert.deepEqual(read(addonsView().summary),
    ['m1', 'Model One', 'Download Model One', true, 'Download size: 500 bytes. Runs on this device.']);
  assert.match(addonsView({ isStoreBuild: true }).summary.downloadNote, /^Model weights only: 300 bytes\./);
  assert.deepEqual(read(addonsView({ models: [] }).summary),
    [null, '', 'Set up Summaries & Chat', true, 'Download size is not known yet. Runs on this device.']);
  assert.match(addonsView({ models: [], isStoreBuild: true }).summary.downloadNote, /^Model weights only\. Runs/);
  assert.match(addonsView({ models: [], summary: { storage: { estimatedDownloadBytes: 77 } } }).summary.downloadNote, /^Download size: 77 bytes\./);
  assert.match(addonsView({ models: [{ ...MODEL, storageFit: { ok: true, requiredBytes: 900 } }] }).summary.downloadNote, /Requires about 900 bytes free/);

  const installed = { ...MODEL, installed: true, setupComplete: true, status: 'ready' };
  const second = { ...installed, modelId: 'm2', modelName: 'Model Two' };
  const ready = addonsView({ models: [installed, second] }).summary;
  assert.deepEqual([ready.isReady, ready.installedModelName, ready.selectedModelReady, ready.showSetupButton], [true, 'Model One', true, false]);
  assert.equal(addonsView({ models: [], summary: { status: 'ready', setupComplete: true, modelName: 'Old' } }).summary.installedModelName, 'Old');
  const sized = { diarization: { downloadSizeLabel: '1.6 GB', storage: { estimatedDownloadBytes: 1_600_000_000 } } };
  const size = addonsView(sized).diarization.downloadSizeLabel;
  assert.ok(size);
  assert.equal(addonsView(sized).diarization.downloadNote, `Download size: ${size}. Runs on this device. No account or token is required.`);
  assert.equal(addonsView({ ...sized, isStoreBuild: true }).diarization.downloadNote,
    `Model weights only: ${size}. Runs on this device. No account or token is required.`);
  assert.match(addonsView().diarization.downloadNote, /Runs on this device\. No account or token is required\.$/);
  assert.match(addonsView({ isStoreBuild: true }).diarization.downloadNote, /^Model weights only/);
});
