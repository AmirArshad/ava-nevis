'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isGpuRuntimeActionBusyError, formatGpuRuntimeBusyAlertMessage, resolveGpuSettingsSurface, getUnsupportedGpuSettingsCopy, isLinuxCudaSettingsOffered, isCudaRuntimeSettingsSurface, getLinuxCudaSettingsDescription, getLinuxCudaBrokenRuntimeCopy, getLinuxCudaUninstallConfirmSuffix, shouldShowGpuUninstallButton, shouldShowGpuInstallOrRepairButton, shouldUseGpuRepairButton, shouldShowGpuHomeCta, buildGpuHomeCtaCopy, shouldShowCudaRuntimeWarning, buildDirectGpuSettingsGuidance } = require('../../src/renderer/gpu-settings-helpers');
const { isTrustedExternalUrl } = require('../../src/main-process/url-and-legal-helpers');

test('isGpuRuntimeActionBusyError detects busy runtime messages', () => {
  assert.equal(isGpuRuntimeActionBusyError({ message: 'GPU_RUNTIME_ACTION_BUSY' }), true);
  assert.equal(isGpuRuntimeActionBusyError({ message: 'GPU_RUNTIME_COMPUTE_BUSY' }), true);
  assert.equal(isGpuRuntimeActionBusyError({
    message: 'Local AI work is still running. Wait for transcription to finish before installing or repairing the GPU runtime.',
  }), true);
  assert.equal(isGpuRuntimeActionBusyError({ message: 'Install already in progress' }), true);
  assert.equal(isGpuRuntimeActionBusyError({ message: 'network failed' }), false);
  assert.equal(isGpuRuntimeActionBusyError(null), false);
});

test('formatGpuRuntimeBusyAlertMessage keeps N-queued compute-busy copy', () => {
  const queued = '2 recordings are queued for transcription — finish or cancel them before installing or repairing the GPU runtime.';
  assert.equal(
    formatGpuRuntimeBusyAlertMessage({ code: 'GPU_RUNTIME_COMPUTE_BUSY', message: queued }),
    queued,
  );
  assert.equal(
    formatGpuRuntimeBusyAlertMessage({ code: 'MODEL_DOWNLOAD_COMPUTE_BUSY', message: queued }),
    queued,
  );
  assert.match(
    formatGpuRuntimeBusyAlertMessage({ code: 'GPU_RUNTIME_ACTION_BUSY', message: 'GPU_RUNTIME_ACTION_BUSY' }),
    /Another GPU setup operation is already running/,
  );
});

test('resolveGpuSettingsSurface keeps Windows on the driver-only surface and Linux off it', () => {
  assert.equal(resolveGpuSettingsSurface('darwin', 'arm64'), 'macos-metal');
  assert.equal(resolveGpuSettingsSurface('darwin', 'x64'), 'macos-intel-cpu');
  assert.equal(resolveGpuSettingsSurface('win32', 'x64'), 'windows-driver');
  assert.equal(resolveGpuSettingsSurface('linux', 'x64'), 'unsupported');
  assert.equal(resolveGpuSettingsSurface('freebsd', 'x64'), 'unsupported');
});

test('unsupported GPU settings copy keeps Linux CUDA opt-in until an NVIDIA GPU is present', () => {
  const linux = getUnsupportedGpuSettingsCopy('linux');
  assert.match(linux.description, /No NVIDIA GPU was detected/i);
  assert.match(linux.description, /Transcription uses Parakeet on CPU/);
  assert.doesNotMatch(JSON.stringify(linux), /whisper/i);
  assert.match(linux.description, /best-effort/i);
  assert.equal(linux.statusLabel, 'CPU transcription');
  assert.match(linux.diagnostics, /opt-in/i);
});

test('CUDA settings surface stays off Linux until the main-process probe is not unsupportedPlatform', () => {
  assert.equal(isCudaRuntimeSettingsSurface('win32', null), false);
  assert.equal(isCudaRuntimeSettingsSurface('win32', { statusCode: 'ready' }), false);
  assert.equal(isLinuxCudaSettingsOffered('linux', { statusCode: 'unsupportedPlatform' }), false);
  assert.equal(isCudaRuntimeSettingsSurface('linux', { statusCode: 'unsupportedPlatform' }), false);
  assert.equal(isLinuxCudaSettingsOffered('linux', { statusCode: 'ready' }), true);
  assert.equal(isCudaRuntimeSettingsSurface('linux', { statusCode: 'missingLibraries' }), true);
  assert.equal(isCudaRuntimeSettingsSurface('darwin', { statusCode: 'ready' }), false);
});

test('Linux CUDA settings copy names Speaker ID and Summaries & Chat, not transcription', () => {
  assert.match(getLinuxCudaSettingsDescription(), /Tested on CachyOS/i);
  assert.match(getLinuxCudaSettingsDescription(), /Speaker ID and Summaries & Chat/);
  assert.match(getLinuxCudaSettingsDescription(), /Transcription does not use this runtime/);
  assert.match(getLinuxCudaBrokenRuntimeCopy(), /repair or uninstall/i);
  assert.match(getLinuxCudaUninstallConfirmSuffix(), /Transcription is not affected/);
  for (const copy of [getLinuxCudaSettingsDescription(), getLinuxCudaBrokenRuntimeCopy(), getLinuxCudaUninstallConfirmSuffix()]) {
    assert.doesNotMatch(copy, /whisper|return to CPU/i);
  }
});

test('Linux broken managed CUDA keeps Repair and Uninstall together', () => {
  const integrityFailure = {
    installed: false,
    managedRuntimePresent: true,
    statusCode: 'runtimeIntegrityFailed',
    deviceAvailable: false,
    runtimeLoadable: false,
  };
  const missingLibraries = {
    installed: false,
    managedRuntimePresent: true,
    statusCode: 'missingLibraries',
    missingLibraries: ['libcublas.so.12'],
    deviceAvailable: false,
    runtimeLoadable: false,
  };

  for (const cudaInfo of [integrityFailure, missingLibraries]) {
    assert.equal(shouldShowGpuUninstallButton('linux', cudaInfo), true);
    assert.equal(shouldShowGpuInstallOrRepairButton(cudaInfo), true);
    assert.equal(shouldUseGpuRepairButton('linux', cudaInfo), true);
    assert.equal(shouldShowCudaRuntimeWarning({
      platform: 'linux',
      gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' },
      cudaInfo,
    }), true);
  }

  const firstInstall = {
    installed: false,
    managedRuntimePresent: false,
    statusCode: 'missingLibraries',
  };
  assert.equal(shouldShowGpuUninstallButton('linux', firstInstall), false);
  assert.equal(shouldShowGpuInstallOrRepairButton(firstInstall), true);
  assert.equal(shouldUseGpuRepairButton('linux', firstInstall), false);
});

test('Linux leftover managed CUDA keeps Uninstall after the GPU disappears', () => {
  const leftover = {
    installed: false,
    managedRuntimePresent: true,
    statusCode: 'deviceUnavailable',
    deviceAvailable: false,
    runtimeLoadable: false,
  };
  assert.equal(shouldShowGpuUninstallButton('linux', leftover), true);
  assert.equal(shouldShowGpuInstallOrRepairButton(leftover), true);
  assert.equal(shouldUseGpuRepairButton('linux', leftover), true);
  assert.equal(shouldShowCudaRuntimeWarning({
    platform: 'linux',
    gpuInfo: { hasGPU: false, gpuName: null },
    cudaInfo: leftover,
  }), true);
  assert.equal(shouldShowGpuHomeCta({
    platform: 'linux',
    gpuInfo: { hasGPU: false, gpuName: null },
    cudaInfo: leftover,
  }), false);
  assert.equal(shouldShowGpuHomeCta({
    platform: 'linux',
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' },
    cudaInfo: leftover,
  }), true);
});

test('Windows offers no managed CUDA install, repair, uninstall or Home prompt', () => {
  const leftover = { installed: false, managedRuntimePresent: true, statusCode: 'unsupportedPlatform' };
  const gpuInfo = { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' };
  assert.equal(shouldShowGpuUninstallButton('win32', { installed: true, managedRuntimePresent: true }), false);
  assert.equal(shouldShowGpuUninstallButton('win32', leftover), false);
  assert.equal(shouldUseGpuRepairButton('win32', leftover), false);
  assert.equal(shouldShowGpuHomeCta({ platform: 'win32', gpuInfo, cudaInfo: leftover }), false);
  assert.equal(shouldShowGpuHomeCta({ platform: 'win32', gpuInfo, cudaInfo: { installed: false, managedRuntimePresent: false } }), false);
  assert.equal(shouldShowCudaRuntimeWarning({ platform: 'win32', gpuInfo, cudaInfo: leftover }), false);
  assert.equal(shouldShowGpuInstallOrRepairButton({ installed: false }), true);
  assert.equal(shouldShowGpuInstallOrRepairButton({ installed: true }), false);
});

test('buildGpuHomeCtaCopy clarifies AvaNevis managed CUDA 12 runtime and updates repair copy', () => {
  const freshInstall = buildGpuHomeCtaCopy({
    platform: 'linux',
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' },
    cudaInfo: { installed: false, managedRuntimePresent: false, statusCode: 'runtimeUnavailable' },
  });
  assert.equal(freshInstall.title, 'Set up AvaNevis GPU runtime');
  assert.match(freshInstall.subtitle, /RTX 4070 detected/);
  assert.match(freshInstall.subtitle, /managed CUDA 12 libraries/i);
  assert.match(freshInstall.subtitle, /Speaker ID and Summaries & Chat/);
  assert.doesNotMatch(JSON.stringify(freshInstall), /whisper/i);
  assert.doesNotMatch(freshInstall.title, /^Install CUDA/i);

  const repair = buildGpuHomeCtaCopy({
    platform: 'linux',
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' },
    cudaInfo: { installed: false, managedRuntimePresent: true, statusCode: 'runtimeIntegrityFailed' },
  });
  assert.equal(repair.title, 'Repair GPU runtime compatibility');
  assert.equal(repair.ariaLabel, 'Repair GPU runtime compatibility');
  assert.match(repair.subtitle, /repair or uninstall the managed CUDA runtime/i);
});

test('shouldShowCudaRuntimeWarning stays hidden on fresh direct opt-in installs without managed CUDA', () => {
  assert.equal(shouldShowCudaRuntimeWarning({
    platform: 'linux',
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' },
    cudaInfo: {
      installed: false,
      managedRuntimePresent: false,
      deviceAvailable: true,
      runtimeLoadable: false,
      statusCode: 'runtimeUnavailable',
    },
  }), false);

  assert.equal(shouldShowCudaRuntimeWarning({
    platform: 'linux',
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' },
    cudaInfo: {
      installed: false,
      managedRuntimePresent: false,
      deviceAvailable: true,
      runtimeLoadable: false,
      statusCode: 'unsupportedRuntimeMajor',
    },
  }), true);

  assert.equal(shouldShowCudaRuntimeWarning({
    platform: 'linux',
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070' },
    cudaInfo: {
      installed: false,
      managedRuntimePresent: false,
      repairRecommendedAfterQuit: true,
      deviceAvailable: true,
      runtimeLoadable: false,
      statusCode: 'runtimeUnavailable',
    },
  }), true);
});

test('buildDirectGpuSettingsGuidance returns per-platform wording and allowlisted NVIDIA links', () => {
  const cases = [
    buildDirectGpuSettingsGuidance({ platform: 'darwin', arch: 'arm64' }),
    buildDirectGpuSettingsGuidance({ platform: 'darwin', arch: 'x64' }),
    buildDirectGpuSettingsGuidance({ platform: 'win32', gpuInfo: { hasGPU: false }, cudaInfo: { installed: false } }),
    buildDirectGpuSettingsGuidance({ platform: 'win32', gpuInfo: { hasGPU: true, gpuName: 'RTX 4070' }, cudaInfo: { installed: false, managedRuntimePresent: false } }),
    buildDirectGpuSettingsGuidance({ platform: 'win32', gpuInfo: { hasGPU: true, gpuName: 'RTX 4070' }, cudaInfo: { installed: false, managedRuntimePresent: true, statusCode: 'unsupportedPlatform' } }),
    buildDirectGpuSettingsGuidance({ platform: 'win32', gpuInfo: { hasGPU: true, gpuName: 'RTX 4070' }, cudaInfo: null }),
    buildDirectGpuSettingsGuidance({ platform: 'linux', gpuInfo: { hasGPU: false }, cudaInfo: { installed: false } }),
    buildDirectGpuSettingsGuidance({ platform: 'linux', gpuInfo: { hasGPU: true, gpuName: 'RTX 4070' }, cudaInfo: { installed: false, managedRuntimePresent: false } }),
    buildDirectGpuSettingsGuidance({ platform: 'linux', gpuInfo: { hasGPU: true, gpuName: 'RTX 4070' }, cudaInfo: { installed: false, managedRuntimePresent: true } }),
    buildDirectGpuSettingsGuidance({ platform: 'linux', gpuInfo: { hasGPU: true, gpuName: 'RTX 4070' }, cudaInfo: { installed: true, managedRuntimePresent: true } }),
  ];

  assert.equal(cases[0].statusLabel, 'Apple Silicon (Built-in)');
  assert.match(cases[0].description, /Metal.*MLX.*CoreML/i);
  assert.equal(cases[1].statusLabel, 'CPU Only');
  assert.match(cases[1].guidanceBody, /Apple Silicon is required/i);

  assert.equal(cases[2].statusLabel, 'CPU Only');
  assert.ok(cases[2].links.length > 0);
  for (const windowsGpu of [cases[3], cases[4], cases[5]]) {
    assert.equal(windowsGpu.statusLabel, 'Driver Detected');
    assert.match(windowsGpu.description, /use your NVIDIA driver directly/i);
    assert.match(windowsGpu.description, /Settings > Transcription/);
    assert.doesNotMatch(windowsGpu.description, /managed CUDA/i);
  }

  assert.equal(cases[6].statusLabel, 'CPU transcription');
  assert.match(cases[6].guidanceBody, /CUDA-only/i);
  assert.equal(cases[8].statusLabel, 'Repair Needed');
  assert.equal(cases[9].statusLabel, 'CUDA 12 Ready');

  for (const item of cases) {
    assert.doesNotMatch(JSON.stringify(item), /\bmeeting\b/i);
    assert.doesNotMatch(JSON.stringify(item), /whisper/i);
    for (const link of item.links) {
      assert.equal(isTrustedExternalUrl(link.url), true, `Untrusted URL: ${link.url}`);
    }
  }
});
