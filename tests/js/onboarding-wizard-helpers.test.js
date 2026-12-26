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
  buildOnboardingTranscriptionStepView,
  buildOnboardingQwenStepView,
  buildOnboardingSettingsStepView,
  buildOnboardingAddonsStepView,
  buildOnboardingFinishStepView,
  selectOnboardingSummaryModel,
  resolveOnboardingFocusTrapAction,
  buildOnboardingStepperView,
  isOnboardingSetupPrimary,
} = require('../../src/renderer/onboarding-wizard-helpers');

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
  });
});

// ============================================================================
// 2. Dynamic Step Computation & Conditional CUDA / Parakeet Auto-Skip
// ============================================================================

test('computeOnboardingSteps auto-skips CUDA step on Apple Silicon, CPU-only, and CUDA-13-ready machines', () => {
  // Apple Silicon fresh install -> skips CUDA step
  const macSteps = computeOnboardingSteps({
    platform: 'darwin',
    arch: 'arm64',
    parakeetStatus: { status: 'not-installed' },
    gpuInfo: { hasGPU: false },
  });
  assert.deepEqual(macSteps.map((s) => s.id), ['languages', 'transcription', 'settings', 'addons', 'finish']);

  // CPU-only Windows without NVIDIA GPU -> skips CUDA step
  const cpuWinSteps = computeOnboardingSteps({
    platform: 'win32',
    arch: 'x64',
    parakeetStatus: { status: 'not-installed' },
    gpuInfo: { hasGPU: false },
  });
  assert.deepEqual(cpuWinSteps.map((s) => s.id), ['languages', 'transcription', 'settings', 'addons', 'finish']);

  // Windows Direct NVIDIA GPU already CUDA 13 ready -> skips CUDA step
  const readyNvidiaSteps = computeOnboardingSteps({
    platform: 'win32',
    arch: 'x64',
    parakeetStatus: { status: 'not-installed' },
    gpuInfo: { hasGPU: true, computeCapability: '8.6', gpuName: 'RTX 3080' },
    systemCuda: {
      overallStatus: 'ready',
      driver: { available: true, driverVersion: '581.00', computeCapability: '8.6' },
      backends: {
        speakrs: { ready: true, status: 'ready' },
        llamaCpp: { ready: true, status: 'ready' },
        parakeetGpu: { ready: true, status: 'ready' },
      },
    },
  });
  assert.deepEqual(readyNvidiaSteps.map((s) => s.id), ['languages', 'transcription', 'settings', 'addons', 'finish']);

  // Windows Store NVIDIA GPU missing CUDA 13 Toolkit/cuDNN -> includes CUDA step FIRST
  const storeMissingCudaSteps = computeOnboardingSteps({
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: true,
    parakeetStatus: { status: 'not-installed' },
    gpuInfo: { hasGPU: true, computeCapability: '8.9', gpuName: 'RTX 4070' },
    systemCuda: {
      overallStatus: 'missing_components',
      driver: { available: true, driverVersion: '581.00', gpuName: 'RTX 4070', computeCapability: '8.9' },
      backends: {
        speakrs: { ready: true, status: 'ready' },
        llamaCpp: { ready: false, status: 'missing_cuda_toolkit', code: 'MISSING_CUDA_TOOLKIT', cudaMajor: 13 },
        parakeetGpu: { ready: false, status: 'missing_cuda_toolkit', code: 'MISSING_CUDA_13' },
      },
    },
  });
  assert.deepEqual(storeMissingCudaSteps.map((s) => s.id), ['languages', 'cuda', 'transcription', 'settings', 'addons', 'finish']);

  // Linux Direct NVIDIA with old driver (550 < 580.65.06) -> includes CUDA step FIRST
  const linuxOldDriverSteps = computeOnboardingSteps({
    platform: 'linux',
    arch: 'x64',
    parakeetStatus: { status: 'not-installed' },
    gpuInfo: { hasGPU: true, computeCapability: '8.6', driverVersion: '550.54.14', gpuName: 'RTX 3060' },
  });
  assert.deepEqual(linuxOldDriverSteps.map((s) => s.id), ['languages', 'cuda', 'transcription', 'settings', 'addons', 'finish']);

  // Linux Direct with legacy managed CUDA 12 tree -> includes CUDA step FIRST
  const linuxLegacySteps = computeOnboardingSteps({
    platform: 'linux',
    arch: 'x64',
    parakeetStatus: { status: 'not-installed' },
    gpuInfo: { hasGPU: true, computeCapability: '8.6', driverVersion: '580.88.01' },
    cudaInfo: { managedRuntimePresent: true, managedRuntimeBytes: 1_500_000_000 },
  });
  assert.deepEqual(linuxLegacySteps.map((s) => s.id), ['languages', 'cuda', 'transcription', 'settings', 'addons', 'finish']);

  // First-launch skips Parakeet step when Parakeet is already ready; rerun keeps it visible for review
  const firstLaunchReadyParakeet = computeOnboardingSteps({
    mode: 'first-launch',
    platform: 'darwin',
    arch: 'arm64',
    parakeetStatus: { status: 'ready', installed: true },
  });
  assert.deepEqual(firstLaunchReadyParakeet.map((s) => s.id), ['languages', 'settings', 'addons', 'finish']);

  const rerunReadyParakeet = computeOnboardingSteps({
    mode: 'rerun',
    platform: 'darwin',
    arch: 'arm64',
    parakeetStatus: { status: 'ready', installed: true },
  });
  assert.deepEqual(rerunReadyParakeet.map((s) => s.id), ['languages', 'transcription', 'settings', 'addons', 'finish']);

  assert.equal(shouldShowOnboardingCudaStep({ platform: 'darwin', arch: 'arm64', gpuInfo: { hasGPU: true } }), false);
  assert.deepEqual(ONBOARDING_STEP_IDS, ['languages', 'cuda', 'transcription', 'settings', 'addons', 'finish']);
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

test('buildOnboardingTranscriptionStepView covers Windows Direct, Linux Direct, Windows Store, macOS arm64, and macOS x64', () => {
  // Windows Direct with eligible NVIDIA GPU: CPU default + explicit opt-in CUDA 13 radio choice
  const winDirectGpu = buildOnboardingTranscriptionStepView({
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, computeCapability: '8.6', gpuName: 'RTX 3080' },
    parakeetStatus: {
      status: 'not-installed',
      device: 'cpu',
      downloadBytes: 670_600_000,
      bundledRuntime: true,
      availableAdapters: WIN_DIRECT_ADAPTERS,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(winDirectGpu.showVariantPicker, true);
  assert.equal(winDirectGpu.selectedAdapterId, 'parakeet-onnx-win-cpu-v1');
  assert.equal(winDirectGpu.selectedDevice, 'cpu');
  assert.equal(winDirectGpu.variants.length, 2);
  assert.equal(winDirectGpu.variants[0].device, 'cpu');
  assert.equal(winDirectGpu.variants[1].device, 'cuda');
  assert.deepEqual(winDirectGpu.variants.map((item) => item.badge), ['Recommended', 'Optional']);
  assert.equal(winDirectGpu.canSetup, true);

  // Explicit opt-in to CUDA selects CUDA adapter
  const winDirectCudaOptIn = buildOnboardingTranscriptionStepView({
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, computeCapability: '8.6', gpuName: 'RTX 3080' },
    selectedAdapterId: 'parakeet-onnx-win-cuda-v1',
    parakeetStatus: {
      status: 'not-installed',
      device: 'cpu',
      downloadBytes: 670_600_000,
      availableAdapters: WIN_DIRECT_ADAPTERS,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(winDirectCudaOptIn.selectedAdapterId, 'parakeet-onnx-win-cuda-v1');
  assert.equal(winDirectCudaOptIn.selectedDevice, 'cuda');

  // Windows Direct CPU-only (no NVIDIA GPU): CPU only, no CUDA picker
  const winDirectCpuOnly = buildOnboardingTranscriptionStepView({
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: false,
    gpuInfo: { hasGPU: false },
    parakeetStatus: {
      status: 'not-installed',
      device: 'cpu',
      downloadBytes: 670_600_000,
      bundledRuntime: true,
      availableAdapters: WIN_DIRECT_ADAPTERS,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(winDirectCpuOnly.showVariantPicker, false);
  assert.equal(winDirectCpuOnly.selectedDevice, 'cpu');
  assert.equal(winDirectCpuOnly.canSetup, true);

  // Linux Direct with eligible NVIDIA GPU (driver >= 580.65.06): CPU default + explicit CUDA 13 opt-in
  const linuxDirectGpu = buildOnboardingTranscriptionStepView({
    platform: 'linux',
    arch: 'x64',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, computeCapability: '8.6', driverVersion: '580.88.01' },
    parakeetStatus: {
      status: 'not-installed',
      device: 'cpu',
      downloadBytes: 670_600_000,
      bundledRuntime: true,
      availableAdapters: LINUX_DIRECT_ADAPTERS,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(linuxDirectGpu.showVariantPicker, true);
  assert.equal(linuxDirectGpu.selectedDevice, 'cpu');
  assert.equal(linuxDirectGpu.variants[1].adapterId, 'parakeet-onnx-linux-cuda-v1');

  // Linux Direct with driver 550 (below CUDA 13 580.65.06 floor): CPU only, no CUDA opt-in
  const linuxOldDriver = buildOnboardingTranscriptionStepView({
    platform: 'linux',
    arch: 'x64',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, computeCapability: '8.6', driverVersion: '550.54.14' },
    parakeetStatus: {
      status: 'not-installed',
      device: 'cpu',
      downloadBytes: 670_600_000,
      bundledRuntime: true,
      availableAdapters: LINUX_DIRECT_ADAPTERS,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(linuxOldDriver.showVariantPicker, false);
  assert.equal(linuxOldDriver.selectedDevice, 'cpu');

  // Windows Store WITHOUT verified CUDA 13 + cuDNN 9: weights only, no CUDA choice, Store-safe copy
  const winStoreNoCuda = buildOnboardingTranscriptionStepView({
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.9' },
    systemCuda: {
      driver: { available: true, driverVersion: '581.00', computeCapability: '8.9' },
      backends: { parakeetGpu: { ready: false, status: 'missing_cudnn' } },
    },
    parakeetStatus: {
      status: 'not-installed',
      device: 'cpu',
      downloadBytes: 670_600_000,
      bundledRuntime: true,
      availableAdapters: WIN_STORE_ADAPTERS,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(winStoreNoCuda.showVariantPicker, false);
  assert.equal(winStoreNoCuda.selectedDevice, 'cpu');
  assert.ok(winStoreNoCuda.gpuNote, 'shows read-only Store CUDA note when NVIDIA GPU present');
  assertStoreCopyClean(winStoreNoCuda.variantDetail, 'store cpu detail');
  assertStoreCopyClean(winStoreNoCuda.downloadSummary, 'store cpu downloadSummary');
  assertStoreCopyClean(winStoreNoCuda.consentNote, 'store cpu consentNote');
  assertStoreCopyClean(winStoreNoCuda.gpuNote, 'store cpu gpuNote');

  // Windows Store WITH verified CUDA 13 + cuDNN 9: offers CUDA 13 weights opt-in, Store-safe copy
  const winStoreCudaReady = buildOnboardingTranscriptionStepView({
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.9' },
    systemCuda: {
      driver: { available: true, driverVersion: '581.00', computeCapability: '8.9' },
      cuda13: { version: '13.5' },
      cudnn9: { found: true, cudaMajor: 13 },
      backends: { parakeetGpu: { ready: true, status: 'ready' } },
    },
    parakeetStatus: {
      status: 'not-installed',
      device: 'cpu',
      downloadBytes: 670_600_000,
      bundledRuntime: true,
      availableAdapters: WIN_STORE_ADAPTERS,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(winStoreCudaReady.showVariantPicker, true);
  assert.equal(winStoreCudaReady.selectedDevice, 'cpu');
  for (const variant of winStoreCudaReady.variants) {
    assertStoreCopyClean(variant.detail, `store variant ${variant.device}`);
  }
  assertStoreCopyClean(winStoreCudaReady.consentNote, 'store cuda consentNote');

  // macOS Apple Silicon (arm64): MLX Metal
  const macArm = buildOnboardingTranscriptionStepView({
    platform: 'darwin',
    arch: 'arm64',
    parakeetStatus: {
      status: 'not-installed',
      device: 'metal',
      downloadBytes: 1_240_000_000,
      downloadFacts: factsOf(1_240_000_000),
      bundledRuntime: true,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(macArm.showVariantPicker, false);
  assert.match(macArm.variantTitle, /Apple Silicon|MLX/i);
  assert.equal(macArm.canSetup, true);
  assert.equal(macArm.downloadFacts.totalBytes, 1_240_000_000);

  // macOS Intel (x64): unsupported read-only, no setup button
  const macIntel = buildOnboardingTranscriptionStepView({
    platform: 'darwin',
    arch: 'x64',
    parakeetStatus: { status: 'unsupported' },
    formatBytes: formatTestBytes,
  });
  assert.equal(macIntel.isUnsupported, true);
  assert.equal(macIntel.canSetup, false);
  assert.match(macIntel.unsupportedMessage, /Apple Silicon/i);
});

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
          availability: { supported: false, reason: 'Summaries & Chat requires NVIDIA driver 580.65.06 or newer for CUDA 13.' },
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
  assert.match(linuxDriver550.summary.requirementText, /580\.65\.06|CUDA 13/i);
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

test('buildOnboardingSettingsStepView preserves opaque Linux device IDs without parseInt', () => {
  const opaqueId = 'pulse-source:alsa_input.usb-046d_C920-02.analog-stereo';
  const view = buildOnboardingSettingsStepView({
    devices: [
      { id: opaqueId, name: 'USB Mic' },
      { id: '0', name: 'Built-in Mic' },
    ],
    selectedMicId: opaqueId,
    defaultCaptureMode: 'mic-only',
    language: 'fr',
  });
  assert.equal(view.selectedMicId, opaqueId);
  assert.equal(typeof view.selectedMicId, 'string');
  assert.equal(view.micOptions[0].id, opaqueId);
  assert.equal(view.micOptions[1].id, '0');
  assert.equal(view.defaultCaptureMode, 'mic-only');
  assert.equal('language' in view, false);
  assert.equal(view.canTestMic, true);
  assert.equal('languageNote' in view, false);

  const desktopOnly = buildOnboardingSettingsStepView({
    devices: [{ id: opaqueId, name: 'USB Mic' }],
    selectedMicId: opaqueId,
    defaultCaptureMode: 'desktop-only',
    language: 'auto',
  });
  assert.equal(desktopOnly.canTestMic, false);
});

test('buildOnboardingFinishStepView summarizes ready, background downloads, and audio preferences', () => {
  const view = buildOnboardingFinishStepView({
    transcriptionView: buildOnboardingTranscriptionStepView({
      ...LINUX_GPU, parakeetStatus: realLinuxStatus(LINUX_CPU_ID, { status: 'not-installed' }), operation: 'install',
    }),
    addonsView: buildOnboardingAddonsStepView({
      platform: 'darwin',
      arch: 'arm64',
      aiStatus: {
        features: {
          diarization: { status: 'ready', setupComplete: true, availability: { supported: true } },
          summary: { status: 'notConfigured', availability: { supported: true } },
        },
      },
      summaryProgress: { active: true, message: 'Downloading…' },
    }),
    selectedMicName: 'Studio USB Mic',
    defaultCaptureMode: 'mic-and-desktop',
    language: 'auto',
  });
  assert.equal(view.hasBackgroundDownloads, true);
  assert.match(view.backgroundDownloadsNote, /Downloads|top bar|continue/i);
  assert.ok(view.items.some((item) => item.id === 'transcription' && item.tone === 'active'));
  assert.ok(view.items.some((item) => item.id === 'diarization' && item.tone === 'ready'));
  assert.ok(view.items.some((item) => item.id === 'summary' && item.tone === 'active'));
  assert.ok(view.items.some((item) => item.id === 'audio' && item.detail.includes('Studio USB Mic')));
});

test('Finish repeats the states of the earlier steps', () => {
  const transcription = (parakeetStatus, extra = {}) => {
    const transcriptionView = buildOnboardingTranscriptionStepView({
      ...LINUX_GPU, parakeetStatus: realLinuxStatus(LINUX_CPU_ID, parakeetStatus), ...extra,
    });
    const item = buildOnboardingFinishStepView({ transcriptionView }).items.find(({ id }) => id === 'transcription');
    return { item, transcriptionView };
  };
  const repair = transcription({ status: 'repair-required', installed: true });
  assert.equal(repair.item.status, repair.transcriptionView.statusBadge);
  assert.equal(repair.item.tone, 'warning');
  assert.match(repair.item.detail, /Repair Parakeet v3 in Settings > Transcription/);

  const failed = transcription({ status: 'not-installed' }, { error: 'The download failed.' });
  assert.equal(failed.item.status, 'Setup failed');
  assert.equal(failed.item.tone, 'warning');

  const fresh = transcription({ status: 'not-installed' });
  assert.equal(fresh.item.status, fresh.transcriptionView.statusBadge);
  assert.equal(fresh.item.tone, 'muted');
  assert.deepEqual([fresh.item.label, fresh.item.detail],
    ['Transcription', 'You can record now and set up transcription later in Settings > Transcription.']);
  const finish = (options) => buildOnboardingFinishStepView({ transcriptionView: fresh.transcriptionView, ...options }).items;
  const labelOf = (options) => finish(options).find(({ id }) => id === 'transcription').label;
  assert.equal(labelOf({ selectedEngine: 'parakeet' }), 'Transcription (Parakeet v3)');
  const qwenView = { statusBadge: 'Not set up', selectedShortLabel: '1.7B' };
  assert.equal(labelOf({ qwenView }), 'Transcription');
  assert.equal(labelOf({ qwenView, selectedEngine: 'qwen3-asr' }), 'Transcription (Qwen3-ASR 1.7B)');
  assert.equal(labelOf({ qwenView: { ...qwenView, statusBadge: 'Repair needed' } }), 'Transcription (Qwen3-ASR 1.7B)');
  assert.equal(labelOf({
    transcriptionView: transcription({ status: 'ready' }).transcriptionView, qwenView: { ...qwenView, statusBadge: 'Ready', anyReady: true },
  }), 'Transcription (Parakeet v3 & Qwen3-ASR)');
  const languages = finish({ recordingLanguages: ['fa', 'en'] })[0];
  assert.deepEqual([languages.id, languages.status, languages.detail], ['languages', '', 'English, Persian']);
  assert.equal(finish({})[0].detail, 'None picked');
  assert.equal(transcription({ status: 'ready' }).item.tone, 'ready');

  const addonsView = buildOnboardingAddonsStepView({
    platform: 'linux',
    arch: 'x64',
    aiStatus: { features: {
      diarization: { availability: { supported: false, reason: 'Needs a supported GPU.' } },
      summary: { availability: { supported: false, reason: 'Needs driver 580 or newer.' } },
    } },
  });
  const items = buildOnboardingFinishStepView({ addonsView }).items;
  for (const id of ['diarization', 'summary']) {
    const item = items.find((entry) => entry.id === id);
    assert.equal(item.status, 'Unavailable');
    assert.equal(item.status, addonsView[id].statusBadge);
    assert.equal(item.detail, addonsView[id].requirementText);
  }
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

test('each wizard step has one primary button', () => {
  const view = (parakeetStatus, extra = {}) => buildOnboardingTranscriptionStepView({
    ...LINUX_GPU, parakeetStatus: realLinuxStatus(LINUX_CPU_ID, parakeetStatus), ...extra,
  });
  assert.equal(isOnboardingSetupPrimary('transcription', view({ status: 'not-installed' })), true);
  assert.equal(isOnboardingSetupPrimary('transcription', view({ status: 'repair-required', installed: true })), true);
  assert.equal(isOnboardingSetupPrimary('transcription', view({ status: 'ready' })), false);
  assert.equal(isOnboardingSetupPrimary('transcription', view({ status: 'not-installed' }, { operation: 'install' })), false);
  assert.equal(isOnboardingSetupPrimary('addons', view({ status: 'not-installed' })), false);

  const html = readUtf8(path.join(ROOT, 'src/renderer/index.html'));
  for (const id of ['onboarding-diarization-setup-btn', 'onboarding-summary-setup-btn']) {
    assert.match(html, new RegExp(`<button(?=[^>]*id="${id}")(?=[^>]*btn-secondary)(?![^>]*btn-primary)[^>]*>`));
  }
  // The download action sits below the model list it applies to.
  assert.ok(html.indexOf('id="onboarding-summary-action-row"') > html.indexOf('id="onboarding-summary-model-picker"'));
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

test('index.html, styles.css, and app.js wire accessible onboarding wizard without forbidden identifiers or auto-downloads', () => {
  const html = readUtf8(path.join(ROOT, 'src/renderer/index.html'));
  const css = readStyles();
  const appSource = readAppSource();

  // Forbidden legacy identifiers must never appear
  assert.doesNotMatch(html, /id="ftue-modal"|showFirstTimeSetup/);
  assert.doesNotMatch(appSource, /showFirstTimeSetup|ftue-modal/);

  // Accessible dialog markup & Settings trigger
  assert.match(html, /id="onboarding-wizard-modal"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(html, /aria-labelledby="onboarding-wizard-step-title"/);
  assert.match(html, /aria-describedby="onboarding-wizard-step-desc"/);
  assert.match(html, /id="onboarding-wizard-live"[^>]*aria-live="polite"/);
  assert.match(html, /id="settings-rerun-onboarding-btn"/);
  assert.match(html, /Run setup again/);
  assert.match(html, /src="onboarding-wizard-helpers\.js"/);

  // Reduced-motion support in CSS
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?#onboarding-wizard-modal|\.onboarding-wizard/);

  // app.js exposes onboarding lifecycle without cancelling background downloads on close
  assert.match(appSource, /function maybeOpenOnboardingWizard\(/);
  assert.match(appSource, /function openOnboardingWizard\(/);
  assert.match(appSource, /function closeOnboardingWizard\(/);
  assert.match(appSource, /settings-rerun-onboarding-btn/);

  // Extract closeOnboardingWizard and verify closing marks completion and NEVER cancels downloads
  const closeStart = appSource.indexOf('function closeOnboardingWizard(');
  assert.notEqual(closeStart, -1);
  const closeOpen = appSource.indexOf('{', appSource.indexOf(') {', closeStart));
  let depth = 0;
  let closeSrc = '';
  for (let i = closeOpen; i < appSource.length; i += 1) {
    if (appSource[i] === '{') depth += 1;
    else if (appSource[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        closeSrc = appSource.slice(closeStart, i + 1);
        break;
      }
    }
  }
  assert.ok(closeSrc.length > 0, 'closeOnboardingWizard body extracted');
  assert.doesNotMatch(
    closeSrc,
    /cancelParakeetSetup|cancelTranscriptionEngineSetup|cancelDiarizationSetup|cancelSummaryModelSetup/,
    'Closing onboarding wizard must NEVER cancel running downloads',
  );
  assert.match(closeSrc, /stopMicPreflight/, 'Closing onboarding wizard stops mic preflight cleanly');

  // Verify openOnboardingWizard never starts any download on mount
  const openStart = appSource.indexOf('function openOnboardingWizard(');
  assert.notEqual(openStart, -1);
  const openOpen = appSource.indexOf('{', appSource.indexOf(') {', openStart));
  depth = 0;
  let openSrc = '';
  for (let i = openOpen; i < appSource.length; i += 1) {
    if (appSource[i] === '{') depth += 1;
    else if (appSource[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        openSrc = appSource.slice(openStart, i + 1);
        break;
      }
    }
  }
  assert.ok(openSrc.length > 0, 'openOnboardingWizard body extracted');
  assert.doesNotMatch(
    openSrc,
    /setupTranscriptionEngine|setupDiarization|setupSummaryModel|setupParakeetEngine/,
    'Opening onboarding wizard must NEVER auto-start any download',
  );
});

test('maybeOpenOnboardingWizard behavioral test: fresh install opens without starting downloads; upgrade marks complete silently', () => {
  const appSource = readAppSource();
  const start = appSource.indexOf('function maybeOpenOnboardingWizard(');
  assert.notEqual(start, -1);
  const open = appSource.indexOf('{', start);
  let depth = 0;
  let fnSrc = '';
  for (let i = open; i < appSource.length; i += 1) {
    if (appSource[i] === '{') depth += 1;
    else if (appSource[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        fnSrc = appSource.slice(start, i + 1);
        break;
      }
    }
  }

  const runCheck = ({ settings, parakeetStatus, hasModal = true }) => {
    const saved = [];
    const opened = [];
    const downloads = [];
    const context = {
      ONBOARDING_VERSION,
      evaluateOnboardingStartup,
      buildOnboardingCompletionPatch,
      loadSettings: () => settings,
      saveSettings: (patch) => saved.push(patch),
      parakeetEngineStatus: parakeetStatus,
      onboardingWizardOpen: false,
      recoveryPromptOpen: false,
      document: {
        getElementById: (id) => (hasModal && id === 'onboarding-wizard-modal' ? { id } : null),
      },
      openOnboardingWizard: (opts) => opened.push(opts),
      setupParakeetEngine: () => downloads.push('parakeet'),
      window: {
        electronAPI: {
          setupTranscriptionEngine: () => downloads.push('parakeet'),
          setupDiarization: () => downloads.push('diarization'),
          setupSummaryModel: () => downloads.push('summary'),
        },
      },
    };
    vm.createContext(context);
    vm.runInContext(fnSrc, context);
    const result = context.maybeOpenOnboardingWizard();
    return { result, saved, opened, downloads };
  };

  // Fresh install opens wizard, zero downloads started
  const fresh = runCheck({ settings: {}, parakeetStatus: { status: 'not-installed', installed: false } });
  assert.equal(fresh.opened.length, 1);
  assert.deepEqual(fresh.downloads, []);
  assert.deepEqual(fresh.saved, []);

  // Upgrade with Parakeet ready -> silently marks complete, does NOT open
  const upgrade = runCheck({ settings: {}, parakeetStatus: { status: 'ready', installed: true } });
  assert.equal(upgrade.opened.length, 0);
  assert.deepEqual(upgrade.saved, [{ onboardingCompleted: true, onboardingVersion: ONBOARDING_VERSION }]);
  assert.deepEqual(upgrade.downloads, []);

  // Missing modal in minimal DOM -> returns cleanly without opening
  const noModal = runCheck({ settings: {}, parakeetStatus: { status: 'not-installed' }, hasModal: false });
  assert.equal(noModal.opened.length, 0);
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

test('GPU transcription is not offered when the Linux driver or GPU cannot run CUDA 13', () => {
  const adapters = [
    ...LINUX_DIRECT_ADAPTERS.filter((adapter) => adapter.device === 'cpu'),
    { adapterId: 'parakeet-onnx-linux-cuda-v1', device: 'cuda', executionPrecision: 'float32', downloadBytes: 2_950_000_000 },
  ];
  const build = (aiStatus) => JSON.stringify(buildOnboardingTranscriptionStepView({
    platform: 'linux',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' },
    parakeetStatus: { status: 'not-installed', availableAdapters: adapters },
    aiStatus,
    formatBytes: formatTestBytes,
  }));
  assert.match(build(null), /parakeet-onnx-linux-cuda-v1/);
  assert.doesNotMatch(build(linuxAiStatus('unsupported')), /parakeet-onnx-linux-cuda-v1/);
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

test('the add-on and finish steps report blocked storage and unavailable hardware', () => {
  const unavailable = { supported: false, reason: 'Needs a supported GPU.' };
  const finish = buildOnboardingFinishStepView({
    addonsView: buildOnboardingAddonsStepView({
      platform: 'linux',
      arch: 'x64',
      aiStatus: { features: { diarization: { availability: unavailable }, summary: { availability: unavailable } } },
    }),
  });
  for (const id of ['diarization', 'summary']) {
    assert.equal(finish.items.find((item) => item.id === id).status, 'Unavailable');
  }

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
  assert.deepEqual(withMeetings.saved, [{ onboardingCompleted: true, onboardingVersion: ONBOARDING_VERSION }]);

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
  const makeEl = (props) => ({ tabIndex: 0, isConnected: true, focus() { focused.push(this); }, ...props });
  const title = makeEl({ id: 'onboarding-wizard-step-title', tabIndex: -1 });
  const cancel = makeEl({ type: 'button' });
  const radio = makeEl({ type: 'radio', name: 'adapter', value: 'gpu' });
  const context = vm.createContext({
    document: { getElementById: (id) => (id === title.id ? title : null) },
    getOnboardingModalFocusableElements: () => [cancel, radio],
  });
  vm.runInContext(extractTopLevelFunctionSource(appSource, 'restoreOnboardingFocus'), context);

  context.restoreOnboardingFocus({}, makeEl({ type: 'radio', name: 'adapter', value: 'gpu', isConnected: false }));
  context.restoreOnboardingFocus({}, makeEl({ type: 'button', isConnected: false }));
  context.restoreOnboardingFocus({}, cancel);
  context.restoreOnboardingFocus({}, title);
  assert.deepEqual(focused, [radio, title]);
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

test('a wizard re-run keeps an existing GPU install on its own adapter in every state', () => {
  for (const [status, badge] of [
    ['ready', 'Ready'],
    ['repair-required', 'Repair needed'],
    ['corrupt', 'Repair needed'],
  ]) {
    const parakeetStatus = realLinuxStatus(LINUX_CUDA_ID, { status, installed: true });
    assert.equal(parakeetStatus.adapterId, LINUX_CUDA_ID);
    const cuda = adapterOf(parakeetStatus, LINUX_CUDA_ID);
    // A picker choice left over from an earlier visit must not move the install either.
    for (const selectedAdapterId of ['', LINUX_CPU_ID]) {
      const view = buildOnboardingTranscriptionStepView({
        ...LINUX_GPU, parakeetStatus, selectedAdapterId, savedAdapterId: LINUX_CUDA_ID, formatBytes: formatTestBytes,
      });
      assert.equal(view.selectedAdapterId, LINUX_CUDA_ID, status);
      assert.equal(view.selectedDevice, 'cuda', status);
      assert.match(view.variantTitle, /Graphics card \(NVIDIA CUDA 13\)/, status);
      assert.equal(view.statusBadge, badge, status);
      assert.equal(view.showVariantPicker, false, status);
      assert.equal(view.canSetup, status !== 'ready', status);
      assert.equal(view.downloadBytes, cuda.downloadBytes, status);
      assert.deepEqual(view.downloadFacts, cuda.downloadFacts || null, status);
      assert.ok(view.downloadSummary.includes(formatTestBytes(cuda.requiredFreeBytes)), status);
      if (status !== 'ready') assert.equal(view.setupOperation, 'repair', status);
    }
  }
});

test('a GPU install whose device is unavailable offers GPU Repair and never turns into a CPU setup', () => {
  // The GPU check fails too, so the picker could not offer CUDA for a new install.
  const view = buildOnboardingTranscriptionStepView({
    platform: 'linux',
    arch: 'x64',
    gpuInfo: { hasGPU: false },
    parakeetStatus: realLinuxStatus(LINUX_CUDA_ID, { status: 'device-unavailable', installed: true }),
    savedAdapterId: LINUX_CUDA_ID,
    formatBytes: formatTestBytes,
  });
  assert.equal(view.selectedAdapterId, LINUX_CUDA_ID);
  assert.equal(view.selectedDevice, 'cuda');
  assert.equal(view.setupOperation, 'repair');
  assert.notEqual(view.statusBadge, 'Ready');
});

test('a new install defaults to CPU, honours a saved or picked GPU, and shows download size and free space together', () => {
  const parakeetStatus = realLinuxStatus(LINUX_CPU_ID);
  assert.equal(parakeetStatus.status, 'not-installed');
  // Facts of the written shape where this status has none.
  for (const adapter of parakeetStatus.availableAdapters) adapter.downloadFacts ??= factsOf(adapter.downloadBytes);
  const build = (extra) => buildOnboardingTranscriptionStepView({
    ...LINUX_GPU, parakeetStatus, formatBytes: formatTestBytes, ...extra,
  });
  const expectAdapter = (view, adapterId) => {
    const adapter = adapterOf(parakeetStatus, adapterId);
    assert.equal(view.selectedAdapterId, adapterId);
    assert.equal(view.setupOperation, 'install');
    assert.deepEqual(view.downloadFacts, adapter.downloadFacts);
    assert.equal(view.downloadSummary, `Needs about ${formatTestBytes(adapter.requiredFreeBytes)} of free disk space.`);
  };
  assert.notEqual(adapterOf(parakeetStatus, LINUX_CPU_ID).requiredFreeBytes, adapterOf(parakeetStatus, LINUX_CUDA_ID).requiredFreeBytes);
  expectAdapter(build({}), LINUX_CPU_ID);
  expectAdapter(build({ savedAdapterId: LINUX_CUDA_ID }), LINUX_CUDA_ID);
  expectAdapter(build({ selectedAdapterId: LINUX_CUDA_ID }), LINUX_CUDA_ID);
  expectAdapter(build({ savedAdapterId: LINUX_CUDA_ID, selectedAdapterId: LINUX_CPU_ID }), LINUX_CPU_ID);
  // A saved GPU choice this device cannot run is not offered.
  expectAdapter(build({ savedAdapterId: LINUX_CUDA_ID, gpuInfo: { hasGPU: false } }), LINUX_CPU_ID);

  const blocked = build({ setupBlocked: true });
  assert.equal(blocked.setupDisabled, true);
  assert.match(blocked.consentNote, /Wait for the NVIDIA graphics \(CUDA 13\) upgrade to finish/);

  const macStatus = getRealParakeetStatus({
    userDataDir: path.join(ROOT, 'node_modules', '.no-such-avanevis-profile'), platform: 'darwin', arch: 'arm64', osRelease: '24.0.0',
  });
  const mac = buildOnboardingTranscriptionStepView({ platform: 'darwin', arch: 'arm64', parakeetStatus: macStatus, formatBytes: formatTestBytes });
  assert.ok(mac.downloadSummary.includes(`Needs about ${formatTestBytes(macStatus.availableAdapters[0].requiredFreeBytes)} of free disk space.`), mac.downloadSummary);
});

test('the wizard shows the free space a Summaries model needs before its setup button', () => {
  const library = {
    ...SAMPLE_SUMMARY_LIBRARY,
    models: SAMPLE_SUMMARY_LIBRARY.models.map((model) => ({ ...model, storageFit: { ok: true, requiredBytes: model.additionalDownloadBytes * 2 } })),
  };
  const view = buildOnboardingAddonsStepView({
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.9', driverVersion: '581.00' },
    aiStatus: {
      features: {
        diarization: { status: 'notConfigured', availability: { supported: true, acceleration: 'cuda' } },
        summary: { status: 'notConfigured', availability: { supported: true, acceleration: 'cuda' } },
      },
      summaryLibrary: library,
    },
    formatBytes: formatTestBytes,
  });
  assert.equal(view.summary.showSetupButton, true);
  assert.ok(view.summary.downloadNote.includes(`Needs about ${formatTestBytes(11_560_000_000)} of free disk space.`), view.summary.downloadNote);
});

test('wizard Repair of a GPU install saves and sets up the GPU adapter it shows, never CPU', async () => {
  const appSource = readAppSource();
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {} },
        setAttribute() {}, removeAttribute() {}, replaceChildren() {},
      });
    }
    return elements.get(id);
  };
  const setups = [];
  const context = vm.createContext({
    document: { getElementById },
    buildOnboardingTranscriptionStepView,
    formatBytes: formatTestBytes,
    onboardingSelectedParakeetAdapterId: '',
    transcriptionEnginePreferences: transcriptionEngineHelpers.updateTranscriptionEnginePreferences({}, {
      parakeet: { adapterId: LINUX_CUDA_ID, device: 'cuda' },
    }),
    cudaMigrationUiState: { busy: false },
    parakeetEngineSettingsBusy: false,
    parakeetEngineOperation: null,
    parakeetSetupProgress: null,
    parakeetSetupCancelRequested: false,
    downloadsIndicatorState: { entries: {} },
    ensureParakeetSetupProgressListener() {},
    // The nodes of the download block have their own tests, on the real page.
    syncWizardDownloadFacts() {},
    setupParakeetEngine: async (operation, options) => {
      const { adapterId, device } = context.transcriptionEnginePreferences.parakeet;
      setups.push([operation, adapterId, device, options.skipConfirm]);
    },
  });
  context.persistTranscriptionEnginePreferences = (updates) => {
    context.transcriptionEnginePreferences = transcriptionEngineHelpers
      .updateTranscriptionEnginePreferences(context.transcriptionEnginePreferences, updates);
  };
  vm.runInContext([
    'getUntrackedParakeetSetup', 'getParakeetSetupActivity', 'isParakeetActionBlocked', 'setOnboardingBadge', 'getOnboardingTranscriptionView', 'renderOnboardingEngineCards', 'renderOnboardingParakeetVariants',
    'renderOnboardingParakeetDrawer', 'renderOnboardingQwenVariants', 'renderOnboardingQwenDrawer', 'renderOnboardingTranscriptionStep', 'startOnboardingParakeetSetup',
  ].map((name) => extractTopLevelFunctionSource(appSource, name)).join('\n'), context);

  const parakeetStatus = realLinuxStatus(LINUX_CUDA_ID, { status: 'repair-required', installed: true });
  const renderStep = () => context.renderOnboardingTranscriptionStep(
    context.getOnboardingTranscriptionView({ ...LINUX_GPU, parakeetStatus }),
  );
  renderStep();
  assert.equal(getElementById('onboarding-parakeet-setup-btn').textContent, 'Repair Parakeet v3');
  await context.startOnboardingParakeetSetup();
  assert.deepEqual(setups, [['repair', LINUX_CUDA_ID, 'cuda', true]]);

  // While an upgrade runs the button is disabled and a late click starts nothing.
  context.cudaMigrationUiState.busy = true;
  renderStep();
  assert.equal(getElementById('onboarding-parakeet-setup-btn').disabled, true);
  await context.startOnboardingParakeetSetup();
  assert.equal(setups.length, 1);
});

test('a wizard Summaries setup that main resolves as failed or cancelled is not shown as done', async () => {
  const appSource = readAppSource();
  const aiHelpers = require('../../src/renderer/ai-addon-ui-helpers');
  // setup-summary-model resolves with the whole add-on status, whether or not the setup worked.
  const run = async (setupOutcome, modelStatus) => {
    const pinned = [];
    const cleared = [];
    const progress = {};
    const context = vm.createContext({
      ...aiHelpers,
      onboardingSelectedSummaryModelId: 'qwen35-9b-q4',
      DEFAULT_SUMMARY_PROFILE: 'standard',
      loadSettings: () => ({}),
      aiAddonDownloadState: { summary: progress },
      setAiAddonProgressState: (_feature, patch) => Object.assign(progress, patch),
      hideAiAddonProgressSoon() {},
      clearDownloadsIndicatorEntry: (id) => cleared.push(id),
      ensureDownloadsIndicatorError: (id, message, modelId) => pinned.push([id, message, modelId]),
      window: {
        electronAPI: {
          setupSummaryModel: async () => ({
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
    vm.runInContext(['requireAiAddonSetupSuccess', 'startOnboardingSummarySetup']
      .map((name) => extractTopLevelFunctionSource(appSource, name)).join('\n'), context);
    await context.startOnboardingSummarySetup();
    return { pinned, cleared, progress };
  };

  const message = 'The model download did not match its checksum.';
  const failed = await run({ state: 'error', modelId: 'qwen35-9b-q4', message }, 'notConfigured');
  assert.deepEqual(failed.pinned, [['summary', message, 'qwen35-9b-q4']]);
  assert.equal(failed.progress.error, true);
  assert.equal(failed.progress.message, message);

  const cancelled = await run({ state: 'cancelled', modelId: 'qwen35-9b-q4', message: 'Setup was cancelled.' }, 'notConfigured');
  assert.deepEqual(cancelled.pinned, []);
  assert.deepEqual(cancelled.cleared, ['summary']);
  assert.equal(cancelled.progress.error, false);

  const ready = await run({ state: 'ready', modelId: 'qwen35-9b-q4', message: '' }, 'ready');
  assert.deepEqual(ready.pinned, []);
  assert.equal(ready.progress.terminal, true);
  assert.equal(ready.progress.error, false);
});

test('Slice 4: collapsible onboarding Qwen3-ASR step, primary button rule, Finish summary, and startup skip', () => {
  const qwenStatus = {
    engine: 'qwen3-asr',
    status: 'not-installed',
    supported: true,
    device: 'cpu',
    recommendedModelId: 'qwen3-asr-0.6b',
    models: [
      {
        id: 'qwen3-asr-0.6b',
        installed: false,
        ready: false,
        downloadBytes: 670_000_000,
        fit: { status: 'fits', hardBlocked: false },
      },
      {
        id: 'qwen3-asr-1.7b',
        installed: false,
        ready: false,
        downloadBytes: 1_600_000_000,
        fit: { status: 'needs_more_memory', hardBlocked: true, reason: 'This device needs more available memory to run 1.7B. Choose 0.6B instead.' },
      },
    ],
  };

  const qwenView = buildOnboardingQwenStepView({
    qwenStatus,
    selectedModelId: 'qwen3-asr-1.7b',
    formatBytes: formatTestBytes,
  });
  // Hard-blocked 1.7B falls back to recommended 0.6B
  assert.equal(qwenView.selectedModelId, 'qwen3-asr-0.6b');
  assert.equal(qwenView.selectedShortLabel, '0.6B');
  assert.equal(qwenView.canSetup, true);
  assert.equal(qwenView.variants[0].fitBadge, 'Recommended');
  assert.equal(qwenView.variants[1].fitBadge, 'Needs more memory');
  assert.equal(qwenView.variants[1].disabled, true);
  for (const [device, name] of [['metal', 'Apple Silicon'], ['cuda', 'graphics card'], ['cpu', 'processor (CPU)']]) {
    const { downloadSummary } = buildOnboardingQwenStepView({ qwenStatus: { ...qwenStatus, device }, formatBytes: formatTestBytes });
    assert.ok(downloadSummary.startsWith(`Runs on ${name}`), downloadSummary);
  }

  const parakeetView = buildOnboardingTranscriptionStepView({
    platform: 'win32',
    arch: 'x64',
    parakeetStatus: { status: 'not-installed', availableAdapters: WIN_DIRECT_ADAPTERS },
    formatBytes: formatTestBytes,
  });
  // Both drawers collapsed -> Next is primary (isOnboardingSetupPrimary = false)
  assert.equal(isOnboardingSetupPrimary('transcription', parakeetView, { expandedEngineId: null, qwenView }), false);
  // Expanded Qwen drawer with canSetup -> Set up Qwen3-ASR is primary
  assert.equal(isOnboardingSetupPrimary('transcription', parakeetView, { expandedEngineId: 'qwen3-asr', qwenView }), true);
  // Expanded Parakeet drawer with canSetup -> Set up Parakeet is primary
  assert.equal(isOnboardingSetupPrimary('transcription', parakeetView, { expandedEngineId: 'parakeet', qwenView }), true);

  // The audio step no longer asks for a language
  const settingsView = buildOnboardingSettingsStepView({
    activeEngine: 'qwen3-asr',
    language: 'fa',
  });
  assert.equal('language' in settingsView, false);
  assert.equal('languageNote' in settingsView, false);

  // Finish step names Qwen3-ASR and variant
  const finish = buildOnboardingFinishStepView({
    transcriptionView: parakeetView,
    qwenView: { ...qwenView, isBusy: true },
    selectedEngine: 'qwen3-asr',
    language: 'fa',
  });
  const transcriptionItem = finish.items.find((item) => item.id === 'transcription');
  assert.equal(transcriptionItem.label, 'Transcription (Qwen3-ASR 0.6B)');
  assert.equal(finish.hasBackgroundDownloads, true);

  // Startup silently completes onboarding when Qwen3-ASR is already ready
  const startup = evaluateOnboardingStartup({
    settings: {},
    parakeetStatus: { status: 'not-installed', installed: false },
    qwenStatus: { ready: true, installed: true },
  });
  assert.equal(startup.action, 'mark-complete-silently');
  assert.equal(startup.reason, 'qwen3-asr-already-installed');
});

test('Slice 4: collapsible onboarding markup, Settings switcher, vocabulary cap, and RTL/Bidi transcript rules', () => {
  const html = readUtf8(path.join(ROOT, 'src/renderer/index.html'));
  const css = readStyles();
  const appSource = readAppSource();

  // Both onboarding drawers start collapsed with inert and aria-expanded="false"
  assert.match(html, /id="onboarding-parakeet-trigger"[^>]*aria-expanded="false"/);
  assert.match(html, /id="onboarding-qwen-trigger"[^>]*aria-expanded="false"/);
  assert.match(html, /id="onboarding-parakeet-drawer"[^>]*inert/);
  assert.match(html, /id="onboarding-qwen-drawer"[^>]*inert/);

  // Settings 2-tab switcher, persistent active engine badge, and 1000-char vocabulary
  assert.match(html, /id="transcription-active-engine-badge"/);
  assert.match(html, /id="settings-parakeet-tab"[^>]*role="tab"|role="tab"[^>]*id="settings-parakeet-tab"/);
  assert.match(html, /id="settings-qwen-tab"[^>]*role="tab"|role="tab"[^>]*id="settings-qwen-tab"/);
  assert.match(html, /id="qwen-custom-vocabulary"[^>]*maxlength="1000"[^>]*dir="auto"[^>]*spellcheck="false"/);
  assert.match(html, /id="qwen-vocabulary-count"[^>]*dir="ltr">0 \/ 1000<\/span>/);
  const vocabulary = html.match(/<details\b([^>]*\bid="qwen-vocabulary-field"[^>]*)>([\s\S]*?)<\/details>/);
  assert.ok(vocabulary, 'Vocabulary uses a native keyboard-accessible disclosure');
  assert.doesNotMatch(vocabulary[1], /\bopen\b/, 'Vocabulary starts collapsed');
  assert.match(vocabulary[2], /^\s*<summary>Custom vocabulary.*?<\/summary>/);
  assert.match(vocabulary[2], /<label[^>]*for="qwen-custom-vocabulary"[\s\S]*<textarea id="qwen-custom-vocabulary"/);
  assert.match(css, /\.transcription-model-actions\s*\{\s*grid-column: 2;\s*grid-row: 1 \/ 3;/);
  assert.match(css, /#onboarding-qwen-variants\s*\{[^}]*repeat\(auto-fit,/);

  // Accordion motion, reduced-motion, and scoped RTL/Bidi CSS
  assert.match(css, /\.onboarding-engine-drawer\s*\{[\s\S]*?grid-template-rows:\s*0fr;/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.onboarding-engine-drawer/);
  assert.match(css, /\.history-transcript-text,[\s\S]*?unicode-bidi:\s*plaintext;/);
  assert.match(css, /\.history-transcript-meta,[\s\S]*?direction:\s*ltr;/);

  // Focus trap excludes descendants of [inert]
  const focusSrc = extractTopLevelFunctionSource(appSource, 'getOnboardingModalFocusableElements');
  assert.match(focusSrc, /node\.inert|hasAttribute\('inert'\)/);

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
