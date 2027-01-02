'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { factsOf } = require('./download-facts-fixtures');
const {
  buildOnboardingAddonsStepView,
  buildOnboardingTranscriptionStepView,
} = require('../../src/renderer/onboarding-wizard-step-helpers');

const formatBytes = (bytes) => `${bytes} bytes`;
const CPU = { adapterId: 'cpu-1', device: 'cpu', downloadBytes: 600, downloadFacts: factsOf(600) };
const CUDA = { adapterId: 'cuda-1', device: 'cuda', downloadBytes: 2600, downloadFacts: factsOf(2600) };
const GPU = { hasGPU: true, computeCapability: '8.9', gpuName: 'RTX 4070' };

function transcriptionView(parakeetStatus, extra = {}) {
  return buildOnboardingTranscriptionStepView({
    platform: 'win32', arch: 'x64', gpuInfo: GPU, formatBytes, parakeetStatus: { availableAdapters: [CPU, CUDA], ...parakeetStatus }, ...extra,
  });
}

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
  assert.equal(requirement('diarization', { diarization: { cliPresent: false, error: 'EACCES: speakrs-cli' } }).includes('EACCES'), false);
  assert.match(requirement('diarization', { diarization: { cliPresent: false } }), /components are missing\. Get AvaNevis again/);
  const blocked = { availability: { supported: false, reason: 'sm_61 < sm_75' } };
  assert.equal(requirement('diarization', { diarization: blocked }), 'Needs a Mac with Apple Silicon.');
  assert.equal(requirement('summary', { summary: blocked }), 'Needs a Mac with Apple Silicon.');
  assert.equal(requirement('diarization', linux('470.10')), 'Update the NVIDIA driver to 525.60.13 or newer, then restart AvaNevis.');
  assert.equal(requirement('summary', linux('550.10')), 'Update the NVIDIA driver to 580.65.06 or newer (CUDA 13), then restart AvaNevis.');
  const oldCard = linux('550.10');
  oldCard.gpuInfo = { ...oldCard.gpuInfo, computeCapability: '6.1' };
  assert.doesNotMatch(requirement('summary', oldCard), /^Update/, 'a newer driver does not help an old card');
  assert.equal(addonsView(linux('550.10')).diarization.isEligible, true);
  assert.match(requirement('diarization', { platform: 'win32', arch: 'x64', gpuInfo: { hasGPU: false } }), /needs a compatible NVIDIA GPU and driver/);
  assert.match(requirement('summary', { platform: 'win32', arch: 'x64', gpuInfo: { hasGPU: false } }), /require an NVIDIA GPU and driver/);
  assert.equal(addonsView({ platform: 'win32', arch: 'x64', ...nvidia }).summary.requirementText, '');

  const small = { ...MODEL, fit: { status: 'needs_more_memory' } };
  const full = { ...MODEL, modelId: 'm2', storageFit: { ok: false } };
  const memory = addonsView({ models: [small] }).summary;
  assert.deepEqual([memory.memoryInsufficient, memory.storageInsufficient, memory.showModelPicker, memory.showSetupButton, memory.statusBadge],
    [true, false, false, false, 'Unavailable']);
  assert.match(memory.requirementText, /needs more graphics memory/);
  const storage = addonsView({ models: [small, full] }).summary;
  assert.deepEqual([storage.memoryInsufficient, storage.storageInsufficient, storage.showSetupButton, storage.statusBadge],
    [false, true, false, 'Unavailable']);
  assert.match(addonsView({ models: [full] }).summary.requirementText, /Not enough free disk space/);
});

test('the add-ons step names the model, its download and what the setup button does', () => {
  const read = (view) => [view.selectedModelId, view.selectedModelName, view.buttonLabel, view.showSetupButton, view.downloadNote];
  assert.deepEqual(read(addonsView().summary),
    ['m1', 'Model One', 'Download Summaries & Chat', true, 'Runs on this computer.']);
  const downloadFacts = factsOf(500);
  assert.equal(addonsView({ models: [{ ...MODEL, downloadFacts }] }).summary.downloadFacts, downloadFacts);
  assert.equal(addonsView().summary.downloadFacts, null);
  assert.deepEqual(read(addonsView({ models: [] }).summary),
    [null, '', 'Set up Summaries & Chat', true, 'Runs on this computer.']);
  assert.match(addonsView({ models: [], isStoreBuild: true }).summary.downloadNote, /^Runs/);
  assert.equal(addonsView({ models: [{ ...MODEL, storageFit: { ok: true, requiredBytes: 900 } }] }).summary.downloadNote,
    'Needs about 900 B of free disk space. Runs on this computer.');

  const installed = { ...MODEL, installed: true, setupComplete: true, status: 'ready' };
  const second = { ...installed, modelId: 'm2', modelName: 'Model Two' };
  const ready = addonsView({ models: [installed, second] }).summary;
  assert.deepEqual([ready.isReady, ready.installedModelName, ready.selectedModelReady, ready.showSetupButton], [true, 'Model One', true, false]);
  assert.equal(addonsView({ models: [], summary: { status: 'ready', setupComplete: true, modelName: 'Old' } }).summary.installedModelName, 'Old');
  const storage = { estimatedDownloadBytes: 1_600_000_000, downloadFacts: factsOf(1_600_000_000) };
  assert.equal(addonsView({ diarization: { storage } }).diarization.downloadFacts, storage.downloadFacts);
  assert.equal(addonsView().diarization.downloadFacts, null);
  assert.equal(addonsView({ diarization: { storage } }).diarization.downloadNote, 'Runs on this computer. No account or token is required.');
  assert.equal(addonsView({ diarization: { storage }, isStoreBuild: true }).diarization.downloadNote,
    'Model files only. Runs on this computer. No account or token is required.');
});
