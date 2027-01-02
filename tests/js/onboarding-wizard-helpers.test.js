'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { ROOT, readUtf8, extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource, readStyles } = require('./renderer-source-helpers');

const {
  ONBOARDING_VERSION,
  ONBOARDING_STEP_IDS,
  evaluateOnboardingStartup,
  isSummaryDeviceCheckPending,
  buildOnboardingCompletionPatch,
  shouldShowOnboardingCudaStep,
  computeOnboardingSteps,
  buildOnboardingStepAnnouncement,
  buildOnboardingCudaStepView,
  buildOnboardingAddonsStepView,
  buildOnboardingFinishStepView,
  findOnboardingResumeIndex,
  getOpenOnboardingStep,
  isParakeetCudaEligible,
  selectOnboardingSummaryModel,
  resolveOnboardingFocusTrapAction,
  buildOnboardingStepperView,
} = require('../../src/renderer/onboarding-wizard-helpers');

const { formatBytesRoundedUp } = require('../../src/renderer/formatters');
const formatTestBytes = (bytes) => {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / (1024 ** 3)).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${Math.round(value / (1024 ** 2))} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${Math.round(value)} B`;
};

const STORE_NO_RUNTIME_DOWNLOAD_RE = /\b(wheel|wheels|executable|executables|installer|pip|download[^.\n]{0,40}runtime|runtime[^.\n]{0,30}download)\b/i;

function assertStoreCopyClean(text, label) {
  assert.doesNotMatch(String(text || ''), STORE_NO_RUNTIME_DOWNLOAD_RE, `Store copy must not mention runtime/wheel/executable downloads (${label}): ${text}`);
}

const WIN_DIRECT_ADAPTERS = [
  {
    adapterId: 'parakeet-onnx-win-cpu-v1',
    device: 'cpu',
    executionPrecision: 'int8',
    downloadBytes: 670_600_000,
    bundledRuntime: true,
  },
  {
    adapterId: 'parakeet-onnx-win-cuda-v1',
    device: 'cuda',
    executionPrecision: 'float32',
    downloadBytes: 2_950_000_000,
  },
];

const LINUX_DIRECT_ADAPTERS = [
  {
    adapterId: 'parakeet-onnx-linux-cpu-v1',
    device: 'cpu',
    executionPrecision: 'int8',
    downloadBytes: 670_600_000,
    bundledRuntime: true,
  },
  {
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
    executionPrecision: 'float32',
    downloadBytes: 3_100_000_000,
  },
];

const WIN_STORE_ADAPTERS = [
  {
    adapterId: 'parakeet-onnx-win-cpu-v1',
    device: 'cpu',
    executionPrecision: 'int8',
    downloadBytes: 670_600_000,
    bundledRuntime: true,
  },
  {
    adapterId: 'parakeet-onnx-win-cuda-v1',
    device: 'cuda',
    executionPrecision: 'float32',
    downloadBytes: 2_510_000_000,
    bundledRuntime: true,
  },
];

const SAMPLE_SUMMARY_LIBRARY = {
  defaultModelId: 'qwen35-9b-q4',
  availableBytes: 50 * 1024 ** 3,
  models: [
    {
      modelId: 'gemma4-e4b',
      modelName: 'Gemma 4 E4B',
      tier: 'compact',
      installed: false,
      setupComplete: false,
      status: 'notConfigured',
      modelDownloadBytes: 3_200_000_000,
      runtimeDownloadBytes: 180_000_000,
      additionalDownloadBytes: 3_380_000_000,
      fit: { status: 'fits', blocked: false, label: 'Fits on this GPU' },
      storageFit: { ok: true },
    },
    {
      modelId: 'qwen35-9b-q4',
      modelName: 'Qwen 3.5 9B',
      tier: 'balanced',
      recommended: true,
      installed: false,
      setupComplete: false,
      status: 'notConfigured',
      modelDownloadBytes: 5_600_000_000,
      runtimeDownloadBytes: 180_000_000,
      additionalDownloadBytes: 5_780_000_000,
      fit: { status: 'fits', blocked: false, label: 'Fits on this GPU' },
      storageFit: { ok: true },
    },
    {
      modelId: 'qwen4-35b',
      modelName: 'Qwen 4 35B',
      tier: 'high-capability',
      installed: false,
      setupComplete: false,
      status: 'notConfigured',
      modelDownloadBytes: 22_000_000_000,
      runtimeDownloadBytes: 180_000_000,
      additionalDownloadBytes: 22_180_000_000,
      fit: { status: 'needs_more_memory', blocked: true, reason: 'Needs at least 24 GB VRAM (12 GB detected).' },
      storageFit: { ok: true },
    },
  ],
};

// ============================================================================
// 1. Persistence & Upgrade Rule
// ============================================================================

test('evaluateOnboardingStartup handles fresh install, upgrade rule, completed v1, and transient unknown status', () => {
  assert.equal(ONBOARDING_VERSION, 1);

  // Fresh install (not-installed) -> show wizard
  const fresh = evaluateOnboardingStartup({
    settings: {},
    parakeetStatus: { status: 'not-installed', installed: false },
  });
  assert.equal(fresh.action, 'show-wizard');
  assert.equal(fresh.shouldShow, true);
  assert.equal(fresh.shouldMarkComplete, false);

  // Fresh install on unsupported Mac -> still allow wizard (preferred settings / info)
  const unsupportedFresh = evaluateOnboardingStartup({
    settings: { onboardingCompleted: false, onboardingVersion: 0 },
    parakeetStatus: { status: 'unsupported', installed: false },
  });
  assert.equal(unsupportedFresh.action, 'show-wizard');

  // Upgrade rule: existing install with Parakeet ready -> silently mark complete and NEVER show
  const upgradeReady = evaluateOnboardingStartup({
    settings: {},
    parakeetStatus: { status: 'ready', installed: true },
  });
  assert.equal(upgradeReady.action, 'mark-complete-silently');
  assert.equal(upgradeReady.shouldShow, false);
  assert.equal(upgradeReady.shouldMarkComplete, true);
  assert.equal(upgradeReady.version, ONBOARDING_VERSION);

  // Upgrade rule: existing install with installed=true (even if repair-required) -> silently mark complete
  const upgradeInstalled = evaluateOnboardingStartup({
    settings: { onboardingCompleted: false, onboardingVersion: 0 },
    parakeetStatus: { status: 'repair-required', installed: true },
  });
  assert.equal(upgradeInstalled.action, 'mark-complete-silently');
  assert.equal(upgradeInstalled.shouldShow, false);
  assert.equal(upgradeInstalled.shouldMarkComplete, true);

  // Already completed at current version -> do nothing
  const completed = evaluateOnboardingStartup({
    settings: { onboardingCompleted: true, onboardingVersion: ONBOARDING_VERSION },
    parakeetStatus: { status: 'not-installed', installed: false },
  });
  assert.equal(completed.action, 'none');
  assert.equal(completed.shouldShow, false);
  assert.equal(completed.shouldMarkComplete, false);

  // Transient unknown / checking / missing status -> never falsely complete or nag
  for (const status of [null, undefined, {}, { status: 'unknown' }, { status: 'checking' }]) {
    const transient = evaluateOnboardingStartup({
      settings: {},
      parakeetStatus: status,
    });
    assert.equal(transient.action, 'none');
    assert.equal(transient.shouldShow, false);
    assert.equal(transient.shouldMarkComplete, false);
  }

  assert.deepEqual(buildOnboardingCompletionPatch(), {
    onboardingCompleted: true,
    onboardingVersion: ONBOARDING_VERSION,
    onboardingOpenStep: '',
  });
});

test('a first setup that was cut off goes on, unless it was closed or the app was used since', () => {
  const ready = { status: 'ready', installed: true };
  const qwenStatus = { ready: true };
  const aiStatus = { features: { diarization: { status: 'ready' } }, summaryLibrary: { models: [{ installed: true }] } };
  const start = (settings, extra = {}) => evaluateOnboardingStartup({ settings, parakeetStatus: ready, qwenStatus, aiStatus, ...extra });
  const open = { onboardingOpenStep: 'settings' };
  assert.deepEqual([start(open).action, start(open).openStep], ['show-wizard', 'settings']);
  assert.equal(start({ ...open, onboardingCompleted: true, onboardingVersion: ONBOARDING_VERSION }).action, 'none');
  assert.equal(start({ onboardingOpenStep: 'settings', ...buildOnboardingCompletionPatch() }).action, 'none');
  for (const used of [start(open, { recordingCount: 1 }), start({ ...open, hasRecordedBefore: true })]) {
    assert.equal(used.action, 'mark-complete-silently', 'a person who has recorded is an existing user');
  }
  // Nothing of v0.5.4 is such a mark, and neither is a damaged one.
  for (const onboardingOpenStep of [undefined, null, '', 'other', true, 2, ['settings']]) {
    assert.equal(start({ onboardingOpenStep }).action, 'mark-complete-silently', String(onboardingOpenStep));
  }
  assert.equal(start(open, { hasActiveDownload: true }).action, 'none');
  assert.equal(start(open, { parakeetStatus: { status: 'unknown' } }).action, 'none');
});

test('setup goes on at the open step, also at one that an earlier version had', () => {
  const steps = computeOnboardingSteps();
  const at = (stored) => steps[findOnboardingResumeIndex(steps, getOpenOnboardingStep({ onboardingOpenStep: stored }))].id;
  for (const id of ['languages', 'downloads', 'settings', 'addons', 'finish']) assert.equal(at(id), id);
  for (const earlier of ['cuda', 'transcription']) assert.equal(at(earlier), 'downloads', earlier);
  assert.equal(getOpenOnboardingStep({ onboardingOpenStep: 'nothing' }), '');
});

// ============================================================================
// 2. Dynamic Step Computation & Conditional CUDA / Parakeet Auto-Skip
// ============================================================================

test('the setup has the same five steps on every computer', () => {
  assert.deepEqual(computeOnboardingSteps().map((step) => [step.id, step.title, step.stepNumber]), [
    ['languages', 'Languages', 1], ['downloads', 'What we’ll download and why', 2], ['settings', 'Audio', 3],
    ['addons', 'Add-ons', 4], ['finish', 'Ready to record', 5],
  ]);
});

test('buildOnboardingCudaStepView produces Store-safe guidance and legacy CUDA 12 note', () => {
  const storeView = buildOnboardingCudaStepView({
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: true,
    gpuInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9' },
    systemCuda: {
      overallStatus: 'missing_components',
      driver: { available: true, driverVersion: '581.00', gpuName: 'RTX 4070', computeCapability: '8.9' },
      cuda13: null,
      cudnn9: { found: false },
      backends: {
        speakrs: { ready: true, status: 'ready' },
        llamaCpp: { ready: false, status: 'missing_cuda_toolkit', code: 'MISSING_CUDA_TOOLKIT', cudaMajor: 13 },
        parakeetGpu: { ready: false, status: 'missing_cuda_toolkit', code: 'MISSING_CUDA_13', guidance: 'Install CUDA 13 Toolkit and cuDNN 9.' },
      },
    },
  });
  assert.equal(storeView.showRecheckButton, true);
  assert.equal(storeView.isStoreBuild, true);
  assert.ok(storeView.components.length >= 3);
  assert.ok(storeView.links.some((link) => link.url === 'https://developer.nvidia.com/cuda-downloads'));
  assertStoreCopyClean(storeView.summary, 'store cuda summary');
  assertStoreCopyClean(storeView.guidanceBody, 'store cuda guidance');

  const linuxLegacyView = buildOnboardingCudaStepView({
    platform: 'linux',
    arch: 'x64',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'RTX 3080', computeCapability: '8.6', driverVersion: '580.88.01' },
    cudaInfo: { managedRuntimePresent: true, managedRuntimeBytes: 1_500_000_000 },
  });
  assert.equal(linuxLegacyView.hasLegacyCuda12, true);
  assert.equal(linuxLegacyView.showOpenSettingsLink, true);
  assert.match(linuxLegacyView.legacyCudaNote, /CUDA 12/i);
});

// ============================================================================
// 3. Transcription Step (Parakeet v3) across Platforms & Store Mode
// ============================================================================

// ============================================================================
// 4. Optional AI Add-ons & Inline Summaries Model Picker
// ============================================================================

test('buildOnboardingAddonsStepView enforces independent Linux Speakrs vs Summaries CUDA 13 gates and hardware ceilings', () => {
  // Linux NVIDIA Turing+ with driver 550.54.14: PASSES Speakrs (>= 525.60.13), FAILS Summaries CUDA 13 (< 580.65.06)
  const linuxDriver550 = buildOnboardingAddonsStepView({
    platform: 'linux',
    arch: 'x64',
    isStoreBuild: false,
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.6', driverVersion: '550.54.14' },
    aiStatus: {
      features: {
        diarization: {
          status: 'notConfigured',
          availability: { supported: true, acceleration: 'cuda' },
          storage: { estimatedDownloadBytes: 31_000_000 },
        },
        summary: {
          status: 'notConfigured',
          availability: { supported: false, reason: 'NVIDIA driver 550.54.14 is too old for CUDA 13. Install driver 580.65.06 or newer.' },
        },
      },
      summaryLibrary: SAMPLE_SUMMARY_LIBRARY,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(linuxDriver550.diarization.isEligible, true);
  assert.equal(linuxDriver550.diarization.showSetupButton, true);
  assert.equal(linuxDriver550.summary.isEligible, false);
  assert.equal(linuxDriver550.summary.showSetupButton, false);
  assert.equal(linuxDriver550.summary.showModelPicker, false);
  assert.match(linuxDriver550.summary.requirementText, /^The NVIDIA driver is too old\. Update it/);
  assert.doesNotMatch(linuxDriver550.summary.requirementText, /cpu fallback|cloud/i);

  // CPU-only Windows -> both read-only with NO setup buttons, no CPU/cloud alternatives
  const cpuOnly = buildOnboardingAddonsStepView({
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: false,
    gpuInfo: { hasGPU: false },
    aiStatus: {
      features: {
        diarization: { status: 'notConfigured', availability: { supported: false } },
        summary: { status: 'notConfigured', availability: { supported: false } },
      },
      summaryLibrary: SAMPLE_SUMMARY_LIBRARY,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(cpuOnly.diarization.showSetupButton, false);
  assert.equal(cpuOnly.summary.showSetupButton, false);
  assert.ok(cpuOnly.diarization.requirementText.length > 0);
  assert.ok(cpuOnly.summary.requirementText.length > 0);

  // Pascal GPU (< sm_75) -> both read-only with NO setup buttons
  const pascalGpu = buildOnboardingAddonsStepView({
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, gpuName: 'GTX 1080', computeCapability: '6.1' },
    aiStatus: {
      features: {
        diarization: { status: 'notConfigured', availability: { supported: true, acceleration: 'cuda' } },
        summary: { status: 'notConfigured', availability: { supported: true, acceleration: 'cuda' } },
      },
      summaryLibrary: SAMPLE_SUMMARY_LIBRARY,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(pascalGpu.diarization.showSetupButton, false);
  assert.equal(pascalGpu.summary.showSetupButton, false);

  // Intel macOS -> both read-only with NO setup buttons
  const intelMac = buildOnboardingAddonsStepView({
    platform: 'darwin',
    arch: 'x64',
    aiStatus: {
      features: {
        diarization: { status: 'unsupported' },
        summary: { status: 'unsupported' },
      },
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(intelMac.diarization.showSetupButton, false);
  assert.equal(intelMac.summary.showSetupButton, false);
  assert.match(intelMac.diarization.requirementText, /Apple Silicon/i);
  assert.match(intelMac.summary.requirementText, /Apple Silicon/i);
});

test('buildOnboardingAddonsStepView exposes inline Summaries model picker, disables needs_more_memory, and stays Store-safe', () => {
  // Compatible Windows Store machine with CUDA 13 ready -> inline picker with pure weights copy
  const storeReady = buildOnboardingAddonsStepView({
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: true,
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.9' },
    systemCuda: {
      driver: { available: true, driverVersion: '581.00', computeCapability: '8.9' },
      cuda13: { version: '13.5' },
      backends: {
        speakrs: { ready: true, status: 'ready' },
        llamaCpp: { ready: true, status: 'ready', cudaMajor: 13 },
      },
    },
    aiStatus: {
      features: {
        diarization: { status: 'notConfigured', availability: { supported: true, acceleration: 'cuda' } },
        summary: { status: 'notConfigured', availability: { supported: true, acceleration: 'cuda' } },
      },
      summaryLibrary: SAMPLE_SUMMARY_LIBRARY,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(storeReady.summary.isEligible, true);
  assert.equal(storeReady.summary.showModelPicker, true);
  assert.equal(storeReady.summary.showSetupButton, true);
  assert.equal(storeReady.summary.selectedModelId, 'qwen35-9b-q4');
  assert.equal(storeReady.summary.modelOptions.length, 3);
  const bigModel = storeReady.summary.modelOptions.find((m) => m.modelId === 'qwen4-35b');
  assert.equal(bigModel.disabled, true);
  assert.match(bigModel.disabledReason, /24 GB VRAM/i);
  assertStoreCopyClean(storeReady.summary.downloadNote, 'store summary downloadNote');
  assertStoreCopyClean(storeReady.summary.requirementText, 'store summary requirement');
  assertStoreCopyClean(storeReady.diarization.downloadNote, 'store diarization downloadNote');

  // Selecting an alternative fitting model updates selectedModelId
  const customSelection = buildOnboardingAddonsStepView({
    platform: 'darwin',
    arch: 'arm64',
    selectedSummaryModelId: 'gemma4-e4b',
    aiStatus: {
      features: {
        diarization: { status: 'ready', setupComplete: true, availability: { supported: true, acceleration: 'coreml' } },
        summary: { status: 'notConfigured', availability: { supported: true, acceleration: 'metal' } },
      },
      summaryLibrary: SAMPLE_SUMMARY_LIBRARY,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(customSelection.diarization.isReady, true);
  assert.equal(customSelection.summary.selectedModelId, 'gemma4-e4b');
  assert.equal(customSelection.summary.selectedModelName, 'Gemma 4 E4B');

  // A running download names the model being downloaded, not the current selection.
  const downloadingOther = buildOnboardingAddonsStepView({
    platform: 'darwin',
    arch: 'arm64',
    selectedSummaryModelId: 'qwen35-9b-q4',
    summaryProgress: { active: true, modelId: 'gemma4-e4b', message: 'Downloading…' },
    aiStatus: {
      features: {
        diarization: { status: 'ready', setupComplete: true, availability: { supported: true, acceleration: 'coreml' } },
        summary: { status: 'notConfigured', availability: { supported: true, acceleration: 'metal' } },
      },
      summaryLibrary: SAMPLE_SUMMARY_LIBRARY,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(downloadingOther.summary.isBusy, true);
  assert.equal(downloadingOther.summary.selectedModelName, 'Gemma 4 E4B');
  assert.equal(downloadingOther.summary.downloadingModelId, 'gemma4-e4b');

  // All models needs_more_memory -> read-only memory requirement and NO setup button
  const lowVram = buildOnboardingAddonsStepView({
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, computeCapability: '7.5' },
    aiStatus: {
      features: {
        diarization: { status: 'notConfigured', availability: { supported: true, acceleration: 'cuda' } },
        summary: { status: 'notConfigured', availability: { supported: true, acceleration: 'cuda' } },
      },
      summaryLibrary: {
        defaultModelId: 'gemma4-e4b',
        models: [
          {
            modelId: 'gemma4-e4b',
            modelName: 'Gemma 4 E4B',
            installed: false,
            fit: { status: 'needs_more_memory', blocked: true, reason: 'Needs at least 6 GB VRAM (4 GB detected).' },
          },
        ],
      },
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(lowVram.summary.memoryInsufficient, true);
  assert.equal(lowVram.summary.showSetupButton, false);
  assert.match(lowVram.summary.requirementText, /6 GB VRAM|memory/i);
  assert.equal(selectOnboardingSummaryModel(lowVram.summary.modelOptions), null);
});

// ============================================================================
// 5. Preferred Settings (Opaque Linux Device IDs) & Finish Summary
// ============================================================================

/** The rules inside the reduced-motion blocks, and nothing that comes after them. */
function readReducedMotionRules(css) {
  return css.split(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/).slice(1).map((rest) => {
    let depth = 1;
    let end = 0;
    for (; end < rest.length && depth > 0; end += 1) depth += { '{': 1, '}': -1 }[rest[end]] || 0;
    return rest.slice(0, end);
  }).join('\n');
}

test('the last step says that downloads go on, with a model or an add-on under way', () => {
  const running = buildOnboardingAddonsStepView({
    platform: 'darwin',
    arch: 'arm64',
    aiStatus: { features: { diarization: { status: 'ready', setupComplete: true, availability: { supported: true } },
      summary: { status: 'notConfigured', availability: { supported: true } } } },
    summaryProgress: { active: true, message: 'Downloading…' },
  });
  const going = 'Downloads continue in the background. Check progress in Downloads.';
  const loading = buildOnboardingFinishStepView({ models: [{ name: 'Parakeet v3', state: 'downloading' }, { name: 'TinyASR Persian', state: 'waiting' }] });
  assert.deepEqual([loading.notes, loading.problems], [['Still downloading: Parakeet v3, TinyASR Persian.', going], []]);
  assert.deepEqual(buildOnboardingFinishStepView({ models: [{ state: 'installed', ready: true }], addonsView: running }).notes, [going]);
});

test('the last step says what is recorded, and asks for a microphone only where one is needed', () => {
  const audio = (options) => buildOnboardingFinishStepView(options).audio;
  const prompt = { selectedMicId: '', selectedMicName: 'Select microphone…' };
  const notChosen = 'No microphone chosen. Choose one on the Record page.';
  assert.equal(audio({ ...prompt, defaultCaptureMode: 'mic-and-desktop' }), notChosen);
  assert.equal(audio({ ...prompt, defaultCaptureMode: 'mic-only' }), notChosen);
  assert.equal(audio({ ...prompt, defaultCaptureMode: 'desktop-only' }), 'Desktop audio only');
  // "0" is the ID of a device.
  assert.equal(audio({ selectedMicId: '0', selectedMicName: 'Desk mic', defaultCaptureMode: 'mic-only' }), 'Desk mic');
  assert.equal(audio({ selectedMicId: '0', selectedMicName: 'Desk mic' }), 'Desk mic and desktop audio');
});

test('the last step names the languages and their start, and says when a model is missing', () => {
  const view = buildOnboardingFinishStepView({
    models: [{ state: 'installed', ready: true }, { name: 'TinyASR Persian', state: 'not-installed', ready: false }],
    languageNames: ['English', 'Persian'],
    startSentence: 'New recordings start in English.',
  });
  assert.deepEqual([view.languages, view.start], ['English, Persian', 'New recordings start in English.']);
  const later = 'You can record audio now. Set up transcription on Record or in Settings to transcribe.';
  assert.deepEqual(view.notes, ['Not downloaded: TinyASR Persian.', later]);
  assert.deepEqual(buildOnboardingFinishStepView({ models: [{ state: 'checking', ready: false }] }).notes, [], 'not read yet');

  const failed = buildOnboardingAddonsStepView({ diarizationProgress: { active: true, terminal: true, error: true, message: 'No connection.' } });
  assert.deepEqual(buildOnboardingFinishStepView({ addonsView: failed }).notes,
    ['Speaker Identification setup failed. Try again in Settings > AI Add-ons.']);
});

test('the last step says what waits, what needs repair and what failed, with the reason', () => {
  const later = 'You can record audio now. Set up transcription on Record or in Settings to transcribe.';
  const paused = buildOnboardingFinishStepView({
    isPaused: true,
    models: [{ name: 'Parakeet v3', state: 'not-installed' }, { name: 'TinyASR Persian', state: 'needs-repair' }, { name: 'TinyASR Japanese', state: 'unknown', text: 'AvaNevis could not check TinyASR.' }],
  });
  assert.deepEqual(paused.notes, ['Download paused: Parakeet v3.', 'Needs repair: TinyASR Persian.', 'AvaNevis could not check TinyASR.', later]);
  assert.deepEqual(paused.problems, []);

  const failed = buildOnboardingFinishStepView({
    models: [{ name: 'Parakeet v3', state: 'failed', text: 'Parakeet v3 was not set up. The download server could not be reached.' },
      { name: 'Qwen3-ASR 0.6B', state: 'failed', text: 'Download failed. Check your connection and try again.' }, { name: 'TinyASR Persian', state: 'no-space', text: 'Not enough free space on this computer.' }],
  });
  assert.deepEqual(failed.problems, ['Parakeet v3: The download server could not be reached.', 'Qwen3-ASR 0.6B: Download failed. Check your connection and try again.', 'TinyASR Persian: Not enough free space on this computer.']);
  assert.deepEqual(failed.notes, [later]);
  assert.deepEqual(buildOnboardingFinishStepView({ shortage: 'Not enough free space.' }).problems, ['Not enough free space.']);
  const full = buildOnboardingFinishStepView({
    shortage: 'Not enough free space on this computer. 821.5 MB needed · 41.9 MB free.',
    models: [{ name: 'Parakeet v3', state: 'failed', text: 'There is not enough free space on this computer. Free some space, then try again.' },
      { name: 'TinyASR Persian', state: 'no-space', text: 'Not enough free space on this computer. 92.1 MB needed · 42 MB free.' }, { name: 'TinyASR Arabic', state: 'failed', text: 'The download server could not be reached.' }],
  });
  assert.deepEqual(full.problems, ['TinyASR Arabic: The download server could not be reached.', 'Not enough free space on this computer. 821.5 MB needed · 41.9 MB free.'], 'space is said once, for all of them');
});

test('the stepper shows the count, finished and current segments, and step names for screen readers', () => {
  const steps = computeOnboardingSteps({ platform: 'darwin', arch: 'arm64', parakeetStatus: { status: 'not-installed' } });
  const view = buildOnboardingStepperView(steps, 2);
  assert.equal(view.countText, 'Step 3 of 5');
  assert.deepEqual(view.items.map(({ isDone, isCurrent }) => [isDone, isCurrent]), [
    [true, false], [true, false], [false, true], [false, false], [false, false],
  ]);

  const createElement = (tagName) => ({
    tagName, className: '', textContent: '', children: [], attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    appendChild(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
  });
  const count = createElement('span');
  const stepper = createElement('ol');
  const context = vm.createContext({
    document: {
      createElement,
      getElementById: (id) => ({ 'onboarding-wizard-count': count, 'onboarding-wizard-stepper': stepper })[id] || null,
    },
  });
  vm.runInContext(extractTopLevelFunctionSource(readAppSource(), 'renderOnboardingStepper'), context);
  context.renderOnboardingStepper(view);
  assert.equal(count.textContent, 'Step 3 of 5');
  assert.deepEqual(stepper.children.map((li) => [li.className, li.attributes['aria-current'] || '']), [
    ['is-done', ''], ['is-done', ''], ['', 'step'], ['', ''], ['', ''],
  ]);
  for (const [index, li] of stepper.children.entries()) {
    assert.equal(li.children[0].className, 'sr-only');
    assert.equal(li.children[0].textContent, steps[index].shortLabel);
  }
});

// ============================================================================
// 6. Accessibility: Focus Trap, Esc-as-Skip, Step Announcements
// ============================================================================

test('resolveOnboardingFocusTrapAction wraps Tab / Shift+Tab and maps Escape to skip', () => {
  assert.deepEqual(
    resolveOnboardingFocusTrapAction({ key: 'Escape', shiftKey: false, activeIndex: 1, focusableCount: 4 }),
    { action: 'skip' },
  );
  assert.deepEqual(
    resolveOnboardingFocusTrapAction({ key: 'Tab', shiftKey: false, activeIndex: 3, focusableCount: 4 }),
    { action: 'focus', targetIndex: 0 },
  );
  assert.deepEqual(
    resolveOnboardingFocusTrapAction({ key: 'Tab', shiftKey: true, activeIndex: 0, focusableCount: 4 }),
    { action: 'focus', targetIndex: 3 },
  );
  assert.deepEqual(
    resolveOnboardingFocusTrapAction({ key: 'Tab', shiftKey: false, activeIndex: 1, focusableCount: 4 }),
    { action: 'none' },
  );
  assert.deepEqual(
    resolveOnboardingFocusTrapAction({ key: 'Tab', shiftKey: false, activeIndex: -1, focusableCount: 4 }),
    { action: 'focus', targetIndex: 0 },
  );
  assert.deepEqual(
    resolveOnboardingFocusTrapAction({ key: 'Enter', shiftKey: false, activeIndex: 0, focusableCount: 4 }),
    { action: 'none' },
  );

  const steps = computeOnboardingSteps({ platform: 'darwin', arch: 'arm64', parakeetStatus: { status: 'not-installed' } });
  assert.match(buildOnboardingStepAnnouncement(steps, 0), /^Step 1 of 5:/);
  assert.match(buildOnboardingStepAnnouncement(steps, 2), /^Step 3 of 5:/);
});

// ============================================================================
// 7. Structural & Behavioral Guardrails (HTML / CSS / app.js)
// ============================================================================

test('index.html and styles.css wire an accessible onboarding wizard', () => {
  const html = readUtf8(path.join(ROOT, 'src/renderer/index.html'));
  const css = readStyles();

  // Accessible dialog markup
  // The page behind the window is locked. aria-modal would hide the messages above it from some screen readers.
  assert.match(html, /id="onboarding-wizard-modal"[^>]*role="dialog"/);
  assert.doesNotMatch(html, /id="onboarding-wizard-modal"[^>]*aria-modal/);
  assert.match(html, /aria-labelledby="onboarding-wizard-step-title"/);
  assert.match(html, /aria-describedby="onboarding-wizard-step-desc"/);
  assert.match(html, /id="onboarding-wizard-live"[^>]*aria-live="polite"/);

  // Reduced-motion support in CSS
  assert.match(readReducedMotionRules(css), /#onboarding-wizard-modal|\.onboarding-wizard/);
});


// First get-ai-addon-status reply on a healthy Linux GPU: unsupported only because
// the CUDA probe is still running.
const PENDING_REASON = 'Summaries & Chat needs an NVIDIA Turing-or-newer GPU with driver 580.65.06 or newer.';
const linuxAiStatus = (fitStatus) => ({
  features: { summary: { availability: { supported: false, reason: PENDING_REASON } } },
  summaryLibrary: { models: [{ modelId: 'm', installed: false, fit: { status: fitStatus } }] },
});

test('app.js starts the app only after every top-level binding is initialized', () => {
  const lines = readAppSource().split('\n');
  const startLine = lines.indexOf('init();');
  assert.notEqual(startLine, -1);
  const lateBinding = lines.findIndex((line, index) => index > startLine && /^(let|const|class)\s/.test(line));
  assert.equal(lateBinding, -1, `init() runs before line ${lateBinding + 1} is initialized: ${lines[lateBinding]}`);
});

test('a running Linux CUDA probe is not treated as an unsupported GPU', () => {
  const linux = {
    platform: 'linux',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' },
  };
  const pending = linuxAiStatus('runtime_checking');
  const blocked = linuxAiStatus('unsupported');

  assert.equal(isSummaryDeviceCheckPending(pending), true);
  assert.equal(isSummaryDeviceCheckPending(blocked), false);
  assert.equal(isSummaryDeviceCheckPending(null), false);

  assert.equal(shouldShowOnboardingCudaStep({ ...linux, aiStatus: pending }), false);
  assert.equal(shouldShowOnboardingCudaStep({ ...linux, aiStatus: blocked }), true);

  const view = buildOnboardingCudaStepView({ ...linux, aiStatus: blocked });
  assert.match(view.guidanceTitle, /isn’t available/);
  assert.match(view.guidanceBody, /580\.65\.06/);
  assert.ok(view.links.some((link) => /nvidia\.com/i.test(link.url) && /driver/i.test(link.label)));
});

test('the NVIDIA card is not offered for Parakeet when the Linux driver or GPU cannot run CUDA 13', () => {
  const eligible = (aiStatus) => isParakeetCudaEligible({
    platform: 'linux', arch: 'x64', gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' }, aiStatus,
  });
  assert.equal(eligible(null), true);
  assert.equal(eligible(linuxAiStatus('unsupported')), false);
});

test('a profile that has already been used never gets the first-launch wizard', () => {
  const parakeetStatus = { status: 'not-installed', installed: false };
  const evaluate = (extra) => evaluateOnboardingStartup({ settings: {}, parakeetStatus, ...extra });

  assert.equal(evaluate({}).action, 'show-wizard');
  for (const used of [
    { recordingCount: 1 },
    { settings: { hasRecordedBefore: true } },
    { aiStatus: { features: { diarization: { status: 'ready', setupComplete: true } } } },
    { aiStatus: { summaryLibrary: { models: [{ modelId: 'm', installed: true }] } } },
  ]) {
    const decision = evaluate(used);
    assert.equal(decision.action, 'mark-complete-silently', JSON.stringify(used));
    assert.equal(decision.reason, 'existing-profile');
  }
});

const summaryModel = (modelId, extra = {}) => ({
  modelId, modelName: modelId.toUpperCase(), installed: true, setupComplete: true, status: 'ready', fit: { status: 'fits' }, ...extra,
});
const addonsFor = (models, extra = {}) => buildOnboardingAddonsStepView({
  platform: 'darwin',
  arch: 'arm64',
  aiStatus: {
    features: { summary: { status: 'ready', setupComplete: true, availability: { supported: true } } },
    summaryLibrary: { defaultModelId: models[0].modelId, models },
  },
  formatBytes: formatTestBytes,
  ...extra,
});

test('a Summaries & Chat model that needs repair is not Ready in the first set-up', () => {
  const outdated = summaryModel('old', { runtimeOutdated: true });
  const other = summaryModel('other', { installed: false, setupComplete: false, status: 'notConfigured' });
  const addons = addonsFor([outdated, other], { suggestedSummaryModelId: 'other' });
  const { summary } = addons;
  assert.deepEqual(
    [summary.statusBadge, summary.statusTone, summary.isReady, summary.selectedModelId, summary.showSetupButton, summary.buttonLabel],
    ['Needs repair', 'warning', false, 'old', true, 'Repair Summaries & Chat'],
  );

  // What the person picked stays picked.
  assert.equal(addonsFor([outdated, other], { selectedSummaryModelId: 'other' }).summary.buttonLabel, 'Download Summaries & Chat');
  // Repair that this device cannot take, and the older runtime of a retired model, keep working.
  for (const kept of [{ repairAvailable: false }, { retired: true }]) {
    assert.equal(addonsFor([summaryModel('old', { runtimeOutdated: true, ...kept })]).summary.statusBadge, 'Ready');
  }
});

test('with one model that works and one that needs repair the first set-up is Ready, in either order', () => {
  const outdated = summaryModel('old', { runtimeOutdated: true });
  const usable = summaryModel('new');
  for (const models of [[outdated, usable], [usable, outdated]]) {
    const { summary } = addonsFor(models);
    assert.deepEqual([summary.statusBadge, summary.isReady, summary.installedModelName], ['Ready', true, 'NEW']);
  }
});

test('the add-on step reports blocked storage', () => {
  const addons = buildOnboardingAddonsStepView({
    platform: 'darwin',
    arch: 'arm64',
    aiStatus: {
      features: { summary: { availability: { supported: true } } },
      summaryLibrary: {
        models: [{
          modelId: 'm',
          modelName: 'Model',
          installed: false,
          fit: { status: 'comfortable' },
          storageFit: { requiredBytes: 10, availableBytes: 1, blocked: true, reason: 'Not enough space.' },
        }],
      },
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(addons.summary.modelOptions[0].disabled, true);
});

test('the wizard waits for the device check and never covers a recording or another dialog', async () => {
  const appSource = readAppSource();
  const build = (overrides = {}) => {
    const opened = [];
    const context = vm.createContext({
      ONBOARDING_VERSION,
      evaluateOnboardingStartup,
      buildOnboardingCompletionPatch,
      isSummaryDeviceCheckPending,
      loadSettings: () => ({}),
      saveSettings: () => {},
      parakeetEngineStatus: { status: 'not-installed', installed: false },
      aiAddonStatusSnapshot: null,
      meetings: [],
      onboardingWizardOpen: false,
      recoveryPromptOpen: false,
      recordingState: 'idle',
      isKeyboardShortcutDialogOpen: () => false,
      document: { getElementById: (id) => ({ id }) },
      setTimeout,
      openOnboardingWizard: (options) => { opened.push(options); return true; },
      ...overrides,
    });
    vm.runInContext(extractTopLevelFunctionSource(appSource, 'maybeOpenOnboardingWizard'), context);
    vm.runInContext(extractTopLevelFunctionSource(appSource, 'openOnboardingWizardAfterDeviceCheck'), context);
    return { context, opened };
  };

  for (const busy of [{ recordingState: 'recording' }, { isKeyboardShortcutDialogOpen: () => true }]) {
    const { context, opened } = build(busy);
    assert.equal(context.maybeOpenOnboardingWizard(), false);
    assert.equal(opened.length, 0);
  }

  const { context, opened } = build({ aiAddonStatusSnapshot: linuxAiStatus('runtime_checking') });
  const pending = context.openOnboardingWizardAfterDeviceCheck({ attempts: 1000, delayMs: 1 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(opened.length, 0, 'must not choose steps while the CUDA probe is running');
  context.aiAddonStatusSnapshot = linuxAiStatus('comfortable');
  await pending;
  assert.equal(opened.length, 1);
});

test('evaluateOnboardingStartup skips auto-open when a download is active or user left the Record tab', () => {
  const base = {
    settings: {},
    parakeetStatus: { status: 'not-installed', installed: false },
  };

  const activeDownload = evaluateOnboardingStartup({ ...base, hasActiveDownload: true });
  assert.equal(activeDownload.action, 'none');
  assert.equal(activeDownload.shouldShow, false);
  assert.equal(activeDownload.shouldMarkComplete, false);
  assert.equal(activeDownload.reason, 'download-active');

  for (const activeStatus of ['downloading', 'verifying', 'validating', 'checking-device', 'waiting-for-validation']) {
    const parakeetBusy = evaluateOnboardingStartup({
      settings: {},
      parakeetStatus: { status: activeStatus, installed: false },
    });
    assert.equal(parakeetBusy.action, 'none', activeStatus);
    assert.equal(parakeetBusy.reason, 'download-active', activeStatus);
  }

  for (const tab of ['history', 'chat', 'settings']) {
    const away = evaluateOnboardingStartup({ ...base, activeTab: tab });
    assert.equal(away.action, 'none', tab);
    assert.equal(away.shouldShow, false, tab);
    assert.equal(away.shouldMarkComplete, false, tab);
    assert.equal(away.reason, 'not-on-record-tab', tab);
  }

  // Existing profiles still silently mark complete even if the user switched tabs or started a download.
  const existingOnSettings = evaluateOnboardingStartup({
    ...base,
    recordingCount: 1,
    hasActiveDownload: true,
    activeTab: 'settings',
  });
  assert.equal(existingOnSettings.action, 'mark-complete-silently');
  assert.equal(existingOnSettings.reason, 'existing-profile');
});

test('openOnboardingWizardAfterDeviceCheck short-circuits before polling when completed or recordings exist, and maybeOpenOnboardingWizard skips active downloads or non-Record tabs', async () => {
  const appSource = readAppSource();
  const build = (overrides = {}) => {
    const opened = [];
    const saved = [];
    let pollSleeps = 0;
    const context = vm.createContext({
      ONBOARDING_VERSION,
      evaluateOnboardingStartup,
      buildOnboardingCompletionPatch,
      isSummaryDeviceCheckPending,
      loadSettings: () => ({}),
      saveSettings: (patch) => saved.push(patch),
      parakeetEngineStatus: { status: 'not-installed', installed: false },
      aiAddonStatusSnapshot: null,
      meetings: [],
      onboardingWizardOpen: false,
      recoveryPromptOpen: false,
      recordingState: 'idle',
      isKeyboardShortcutDialogOpen: () => false,
      parakeetEngineOperation: null,
      aiAddonDownloadState: {
        diarization: { active: false, terminal: false },
        summary: { active: false, terminal: false },
      },
      downloadsIndicatorState: { entries: {} },
      cudaMigrationUiState: { busy: false },
      document: {
        getElementById: (id) => ({ id }),
        querySelector: (selector) => (selector === '.tab-pane.active' ? { id: 'record-tab' } : null),
      },
      setTimeout: (fn, ms) => {
        pollSleeps += 1;
        return setTimeout(fn, ms);
      },
      openOnboardingWizard: (options) => { opened.push(options); return true; },
      ...overrides,
    });
    vm.runInContext(extractTopLevelFunctionSource(appSource, 'maybeOpenOnboardingWizard'), context);
    vm.runInContext(extractTopLevelFunctionSource(appSource, 'openOnboardingWizardAfterDeviceCheck'), context);
    return { context, opened, saved, getPollSleeps: () => pollSleeps };
  };

  // Already completed: short-circuits before polling loop (0 sleeps) even while CUDA probe is pending
  const completed = build({
    loadSettings: () => ({ onboardingCompleted: true, onboardingVersion: ONBOARDING_VERSION }),
    aiAddonStatusSnapshot: linuxAiStatus('runtime_checking'),
  });
  assert.equal(await completed.context.openOnboardingWizardAfterDeviceCheck({ attempts: 60, delayMs: 200 }), false);
  assert.equal(completed.getPollSleeps(), 0);
  assert.equal(completed.opened.length, 0);

  // Existing recordings (meetings.length > 0): short-circuits before polling loop and marks complete silently
  const withMeetings = build({
    meetings: [{ id: 'meeting_1' }],
    aiAddonStatusSnapshot: linuxAiStatus('runtime_checking'),
  });
  assert.equal(await withMeetings.context.openOnboardingWizardAfterDeviceCheck({ attempts: 60, delayMs: 200 }), false);
  assert.equal(withMeetings.getPollSleeps(), 0);
  assert.equal(withMeetings.opened.length, 0);
  assert.deepEqual(withMeetings.saved, [buildOnboardingCompletionPatch()]);

  // Active AI / Parakeet downloads skip auto-opening
  for (const activeCase of [
    { parakeetEngineOperation: 'install' },
    { aiAddonDownloadState: { diarization: { active: true, terminal: false }, summary: { active: false, terminal: false } } },
    { aiAddonDownloadState: { diarization: { active: false, terminal: false }, summary: { active: true, terminal: false } } },
    { downloadsIndicatorState: { entries: { summary: { status: 'active' } } } },
    { downloadsIndicatorState: { entries: { parakeet: { status: 'cancelling' } } } },
    { cudaMigrationUiState: { busy: true } },
  ]) {
    const run = build(activeCase);
    assert.equal(run.context.maybeOpenOnboardingWizard(), false, JSON.stringify(activeCase));
    assert.equal(run.opened.length, 0, JSON.stringify(activeCase));
  }

  // Terminal progress or failed indicator entries do NOT block first-launch wizard
  const nonBlocking = build({
    aiAddonDownloadState: { diarization: { active: true, terminal: true }, summary: { active: false, terminal: false } },
    downloadsIndicatorState: { entries: { summary: { status: 'error' } } },
  });
  assert.equal(nonBlocking.context.maybeOpenOnboardingWizard(), true);
  assert.equal(nonBlocking.opened.length, 1);

  // Navigated away from Record tab (querySelector and record-tab classList fallback) skips auto-opening
  for (const docOverride of [
    {
      getElementById: (id) => ({ id }),
      querySelector: (selector) => (selector === '.tab-pane.active' ? { id: 'settings-tab' } : null),
    },
    {
      getElementById: (id) => ({ id }),
      querySelector: (selector) => (selector === '.tab-pane.active' ? { id: 'chat-tab' } : null),
    },
    {
      getElementById: (id) => (id === 'record-tab'
        ? { id, classList: { contains: (cls) => cls !== 'active' } }
        : { id }),
    },
  ]) {
    const away = build({ document: docOverride });
    assert.equal(away.context.maybeOpenOnboardingWizard(), false);
    assert.equal(away.opened.length, 0);
  }
});

test('wizard keeps Escape and focus when a focused control is replaced', () => {
  const appSource = readAppSource();
  assert.match(extractTopLevelFunctionSource(appSource, 'openOnboardingWizard'), /document\.addEventListener\('keydown', handleOnboardingWizardKeydown\)/);
  assert.match(extractTopLevelFunctionSource(appSource, 'closeOnboardingWizard'), /document\.removeEventListener\('keydown', handleOnboardingWizardKeydown\)/);

  const focused = [];
  const makeEl = (props) => ({ tabIndex: 0, isConnected: true, dataset: {}, focus() { focused.push(this); }, ...props });
  const title = makeEl({ id: 'onboarding-wizard-step-title', tabIndex: -1 });
  const cancel = makeEl({});
  const row = makeEl({ dataset: { focusKey: 'language:fa' } });
  const context = vm.createContext({
    document: { getElementById: (id) => (id === title.id ? title : null) },
    getOnboardingModalFocusableElements: () => [cancel, row],
  });
  vm.runInContext(extractTopLevelFunctionSource(appSource, 'restoreOnboardingFocus'), context);

  context.restoreOnboardingFocus({}, makeEl({ isConnected: false }), 'language:fa');
  context.restoreOnboardingFocus({}, makeEl({ isConnected: false }));
  context.restoreOnboardingFocus({}, cancel);
  context.restoreOnboardingFocus({}, title);
  assert.deepEqual(focused, [row, title]);
});

test('Store re-check keeps the CUDA status returned by the bridge', async () => {
  const status = { ready: true, gpuName: 'RTX 4070' };
  const context = vm.createContext({
    onboardingCudaRechecking: false,
    onboardingCudaRecheckError: '',
    lastStoreSystemCudaStatus: null,
    renderOnboardingWizardIfOpen: () => {},
    window: { electronAPI: { recheckSystemCuda: async () => status } },
  });
  vm.runInContext(extractTopLevelFunctionSource(readAppSource(), 'recheckOnboardingSystemCuda'), context);
  await context.recheckOnboardingSystemCuda();
  assert.equal(context.lastStoreSystemCudaStatus, status);
  assert.equal(context.onboardingCudaRecheckError, '');
});

// Findings on existing installs use the real status that main returns, so sizes and free space are real.
const { getStatus: getRealParakeetStatus } = require('../../src/main/parakeet-setup');
const transcriptionEngineHelpers = require('../../src/renderer/transcription-engine-helpers');
const { factsOf } = require('./download-facts-fixtures');
const LINUX_CPU_ID = 'parakeet-onnx-linux-cpu-v1';
const LINUX_CUDA_ID = 'parakeet-onnx-linux-cuda-v1';
const LINUX_GPU = {
  platform: 'linux',
  arch: 'x64',
  gpuInfo: { hasGPU: true, driverVersion: '580.95.05', computeCapability: '8.9' },
};
const realLinuxStatus = (adapterId, overrides = {}) => ({
  ...getRealParakeetStatus({
    userDataDir: path.join(ROOT, 'node_modules', '.no-such-avanevis-profile'),
    platform: 'linux',
    arch: 'x64',
    gpuAvailable: true,
    gpuInfo: LINUX_GPU.gpuInfo,
    adapterId,
  }),
  ...overrides,
});
const adapterOf = (status, adapterId) => status.availableAdapters.find((item) => item.adapterId === adapterId);

test('a wizard Summaries setup that main resolves as failed or cancelled is not shown as done', async () => {
  const appSource = readAppSource();
  const aiHelpers = require('../../src/renderer/ai-addon-ui-helpers');
  // setup-summary-model resolves with the whole add-on status, whether or not the setup worked.
  const sent = [];
  const run = async (setupOutcome, modelStatus, extra = {}) => {
    const pinned = [];
    const cleared = [];
    const progress = {};
    const context = vm.createContext({
      ...aiHelpers,
      onboardingSelectedSummaryModelId: 'qwen35-9b-q4',
      DEFAULT_SUMMARY_PROFILE: 'standard',
      ...extra,
      loadSettings: () => ({}),
      aiAddonDownloadState: { summary: progress },
      setAiAddonProgressState: (_feature, patch) => Object.assign(progress, patch),
      hideAiAddonProgressSoon() {},
      clearDownloadsIndicatorEntry: (id) => cleared.push(id),
      ensureDownloadsIndicatorError: (id, message, modelId) => pinned.push([id, message, modelId]),
      resolveDownloadsIndicatorModelLabel: () => 'Qwen3.5 9B',
      window: {
        aiAddonErrorHelpers: require('../../src/renderer/ai-addon-error-helpers'),
        electronAPI: {
          setupSummaryModel: async (request) => (sent.push(request), {
            features: { diarization: { status: 'notConfigured' }, summary: { status: modelStatus, modelId: 'qwen35-9b-q4' } },
            summaryLibrary: {
              models: [{
                modelId: 'qwen35-9b-q4', installed: modelStatus === 'ready', setupComplete: modelStatus === 'ready', status: modelStatus,
              }],
            },
            setupOutcome,
          }),
        },
      },
    });
    vm.runInContext(['requireAiAddonSetupSuccess', 'describeAiAddonFailure', 'startOnboardingSummarySetup']
      .map((name) => extractTopLevelFunctionSource(appSource, name)).join('\n'), context);
    await context.startOnboardingSummarySetup();
    return { pinned, cleared, progress };
  };

  const message = 'Download failed: could not verify the file. Try again.';
  const failed = await run({ state: 'error', modelId: 'qwen35-9b-q4', message }, 'notConfigured');
  assert.deepEqual(failed.pinned, [['summary', message, 'qwen35-9b-q4']]);
  assert.equal(failed.progress.error, true);
  assert.deepEqual([failed.progress.message, failed.progress.details],
    ['Qwen3.5 9B was not set up. The downloaded files did not pass a check, so they were not used. Try again.', message]);

  const cancelled = await run({ state: 'cancelled', modelId: 'qwen35-9b-q4', message: 'Setup was cancelled.' }, 'notConfigured');
  assert.deepEqual(cancelled.pinned, []);
  assert.deepEqual(cancelled.cleared, ['summary']);
  assert.equal(cancelled.progress.error, false);

  const ready = await run({ state: 'ready', modelId: 'qwen35-9b-q4', message: '' }, 'ready');
  assert.deepEqual({ ...sent.at(-1) }, { modelId: 'qwen35-9b-q4' });
  // A Repair from the first set-up asks for the runtime only, as the model library does.
  await run({ state: 'ready', modelId: 'qwen35-9b-q4', message: '' }, 'ready', {
    summaryLibrary: () => ({ models: [{ modelId: 'qwen35-9b-q4' }] }),
    isSummaryRuntimeOnlyRepair: () => true,
  });
  assert.deepEqual({ ...sent.at(-1) }, { modelId: 'qwen35-9b-q4', runtimeOnlyRepair: true });
  assert.deepEqual(ready.pinned, []);
  assert.equal(ready.progress.terminal, true);
  assert.equal(ready.progress.error, false);
});

test('RTL/Bidi transcript rules', () => {
  const html = readUtf8(path.join(ROOT, 'src/renderer/index.html'));
  const css = readStyles();
  const appSource = readAppSource();

  assert.match(css, /\.history-transcript-text,[\s\S]*?unicode-bidi:\s*plaintext;/);
  assert.match(css, /\.history-transcript-meta,[\s\S]*?direction:\s*ltr;/);

  // History transcript renderer sets dir="ltr" on meta/timestamps, <bdi dir="auto"> on speakers, and dir="auto" on text
  const renderSrc = extractTopLevelFunctionSource(appSource, 'renderHistoryTranscriptMarkdown');
  assert.match(renderSrc, /meta\.setAttribute\('dir', 'ltr'\)/);
  assert.match(renderSrc, /timestamp\.setAttribute\('dir', 'ltr'\)/);
  assert.match(renderSrc, /createElement\('bdi'\)/);
  assert.match(renderSrc, /text\.setAttribute\('dir', 'auto'\)/);

  // setHistorySpeakerLabel updates <bdi> when present
  const speakerSrc = extractTopLevelFunctionSource(appSource, 'setHistorySpeakerLabel');
  assert.match(speakerSrc, /querySelector\('bdi'\)/);
});
