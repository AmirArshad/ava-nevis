'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const gpuSettingsHelpers = require('../../src/renderer/gpu-settings-helpers');
const { isGpuRuntimeActionBusyError, formatGpuRuntimeBusyAlertMessage, resolveGpuSettingsSurface, getUnsupportedGpuSettingsCopy, isLinuxCudaSettingsOffered, isCudaRuntimeSettingsSurface, getLinuxCudaSettingsDescription, getLinuxLegacyCudaRuntimeCopy, getLinuxCudaUninstallConfirmSuffix, shouldShowGpuUninstallButton, buildDirectGpuSettingsGuidance } = gpuSettingsHelpers;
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

test('unsupported GPU settings copy says Linux GPU features need only an NVIDIA GPU and driver', () => {
  const linux = getUnsupportedGpuSettingsCopy('linux');
  assert.match(linux.description, /No NVIDIA GPU was detected/i);
  assert.match(linux.description, /Transcription can use the CPU \(int8\)/);
  assert.doesNotMatch(JSON.stringify(linux), /whisper/i);
  assert.doesNotMatch(JSON.stringify(linux), /CUDA 12|opt-in/i);
  assert.match(linux.description, /best-effort/i);
  assert.equal(linux.statusLabel, 'CPU transcription');
  assert.match(linux.diagnostics, /NVIDIA GPU and driver/i);
});

test('CUDA settings surface appears on Linux only for a leftover managed CUDA 12 tree', () => {
  assert.equal(isCudaRuntimeSettingsSurface('win32', null), false);
  assert.equal(isCudaRuntimeSettingsSurface('win32', { statusCode: 'ready' }), false);
  assert.equal(isLinuxCudaSettingsOffered('linux', { statusCode: 'unsupportedPlatform' }), false);
  assert.equal(isCudaRuntimeSettingsSurface('linux', { statusCode: 'unsupportedPlatform', managedRuntimePresent: false }), false);
  assert.equal(isLinuxCudaSettingsOffered('linux', { statusCode: 'ready' }), true);
  // A probe status alone no longer offers the surface; only a leftover tree does.
  assert.equal(isCudaRuntimeSettingsSurface('linux', { statusCode: 'missingLibraries', managedRuntimePresent: false }), false);
  assert.equal(isCudaRuntimeSettingsSurface('linux', { statusCode: 'missingLibraries', managedRuntimePresent: true }), true);
  assert.equal(isCudaRuntimeSettingsSurface('darwin', { statusCode: 'ready' }), false);
});

test('Linux GPU settings copy distinguishes separate feature requirements and explains the leftover CUDA 12 runtime', () => {
  assert.equal(Object.keys(gpuSettingsHelpers).length, 12);
  assert.match(getLinuxCudaSettingsDescription(), /Tested on CachyOS/i);
  assert.match(getLinuxCudaSettingsDescription(), /Speaker Identification uses your NVIDIA driver directly/);
  assert.match(getLinuxCudaSettingsDescription(), /Summaries & Chat requires a CUDA 13-capable NVIDIA driver/);
  assert.match(getLinuxCudaSettingsDescription(), /Settings > Transcription/);
  assert.doesNotMatch(getLinuxCudaSettingsDescription(), /does not install a CUDA runtime on Linux/);
  const legacyCopy = getLinuxLegacyCudaRuntimeCopy();
  assert.match(legacyCopy, /Speaker Identification does not use it/);
  assert.match(legacyCopy, /run Repair in Summaries & Chat/);
  assert.ok(
    legacyCopy.indexOf('Repair in Summaries & Chat') < legacyCopy.indexOf('uninstall'),
    'Repair guidance must precede Uninstall guidance',
  );
  assert.match(getLinuxCudaUninstallConfirmSuffix(), /Transcription is not affected/);
  assert.match(getLinuxCudaUninstallConfirmSuffix(), /Speaker Identification does not use it/);
  for (const copy of [getLinuxCudaSettingsDescription(), legacyCopy, getLinuxCudaUninstallConfirmSuffix()]) {
    assert.doesNotMatch(copy, /whisper|return to CPU|install it again/i);
  }
});

test('managed CUDA install, repair, Home prompt and runtime warning helpers are retired (H-7)', () => {
  for (const retired of [
    'shouldShowGpuInstallOrRepairButton',
    'shouldUseGpuRepairButton',
    'shouldShowGpuHomeCta',
    'buildGpuHomeCtaCopy',
    'shouldShowCudaRuntimeWarning',
    'getLinuxCudaBrokenRuntimeCopy',
    'isLinuxManagedCudaRuntimeBroken',
  ]) {
    assert.equal(gpuSettingsHelpers[retired], undefined, `${retired} must stay removed`);
  }
  const firstRun = { installed: false, managedRuntimePresent: false, statusCode: 'unsupportedPlatform' };
  assert.equal(shouldShowGpuUninstallButton('linux', firstRun), false);
});

test('Linux leftover managed CUDA keeps Uninstall, with or without a GPU and whatever its status', () => {
  for (const leftover of [
    { installed: false, managedRuntimePresent: true, statusCode: 'deviceUnavailable', deviceAvailable: false, runtimeLoadable: false },
    { installed: false, managedRuntimePresent: true, statusCode: 'runtimeIntegrityFailed' },
    { installed: true, managedRuntimePresent: true, statusCode: 'ready' },
  ]) {
    assert.equal(shouldShowGpuUninstallButton('linux', leftover), true);
  }
});

test('Windows offers no managed CUDA uninstall', () => {
  const leftover = { installed: false, managedRuntimePresent: true, statusCode: 'unsupportedPlatform' };
  assert.equal(shouldShowGpuUninstallButton('win32', { installed: true, managedRuntimePresent: true }), false);
  assert.equal(shouldShowGpuUninstallButton('win32', leftover), false);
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
  assert.equal(cases[1].statusLabel, 'Apple Silicon required');
  assert.match(cases[1].guidanceBody, /Apple Silicon.*required/i);

  assert.equal(cases[2].statusLabel, 'CPU only');
  assert.ok(cases[2].links.length > 0);
  for (const windowsGpu of [cases[3], cases[4], cases[5]]) {
    assert.equal(windowsGpu.statusLabel, 'Driver detected');
    assert.match(windowsGpu.description, /Speaker Identification uses your NVIDIA driver directly/i);
    assert.match(windowsGpu.description, /Settings > Transcription/);
    assert.doesNotMatch(windowsGpu.description, /managed CUDA/i);
  }

  assert.equal(cases[6].statusLabel, 'CPU transcription');
  assert.match(cases[6].guidanceBody, /CUDA-only/i);
  assert.match(cases[6].guidanceBody, /Summaries & Chat requires a CUDA 13-capable NVIDIA driver/);
  assert.equal(cases[6].links.length, 1);
  assert.equal(cases[6].links[0].label, 'Download NVIDIA drivers');
  for (const linuxGpu of [cases[7], cases[8], cases[9]]) {
    assert.equal(linuxGpu.statusLabel, 'Driver detected');
    assert.match(linuxGpu.description, /RTX 4070 detected/);
    assert.match(linuxGpu.description, /Speaker Identification uses your NVIDIA driver directly/i);
    assert.deepEqual(linuxGpu.links, []);
  }
  assert.equal(cases[7].guidanceTitle, '');
  assert.equal(cases[8].guidanceTitle, 'Older CUDA 12 runtime still installed');
  assert.match(cases[8].guidanceBody, /run Repair in Summaries & Chat/);
  assert.equal(cases[9].guidanceTitle, 'Older CUDA 12 runtime still installed');
  for (const item of cases) {
    assert.doesNotMatch(JSON.stringify(item), /managed CUDA 12 runtime installed|CUDA 12 Ready|Repair Needed/);
  }

  for (const item of cases) {
    assert.doesNotMatch(JSON.stringify(item), /\bmeeting\b/i);
    assert.doesNotMatch(JSON.stringify(item), /whisper/i);
    for (const link of item.links) {
      assert.equal(isTrustedExternalUrl(link.url), true, `Untrusted URL: ${link.url}`);
    }
  }
});

test('H-8 buildDirectGpuSettingsGuidance handles pre-Turing GPUs and Windows system CUDA 13 detection', () => {
  const winPreTuring = buildDirectGpuSettingsGuidance({
    platform: 'win32',
    arch: 'x64',
    gpuInfo: { hasGPU: true, gpuName: 'GeForce GTX 1080', computeCapability: '6.1' },
  });
  assert.equal(winPreTuring.statusLabel, 'CPU only');
  assert.match(winPreTuring.guidanceTitle, /not supported by CUDA 13/i);
  assert.match(winPreTuring.guidanceBody, /CPU \(int8\)/);
  assert.deepEqual(winPreTuring.links, []);

  const linuxPreTuring = buildDirectGpuSettingsGuidance({
    platform: 'linux',
    arch: 'x64',
    gpuInfo: { hasGPU: true, gpuName: 'GeForce GTX 1080', computeCapability: '6.1' },
  });
  assert.equal(linuxPreTuring.statusLabel, 'CPU transcription');
  assert.match(linuxPreTuring.guidanceBody, /CPU \(int8\)/);
  assert.match(linuxPreTuring.guidanceBody, /Speaker Identification and Summaries & Chat require a Turing or newer NVIDIA GPU/i);

  const winSystemCuda13 = buildDirectGpuSettingsGuidance({
    platform: 'win32',
    arch: 'x64',
    gpuInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9' },
    systemCuda: {
      cuda13: { version: '13.5', binDir: 'C:\\CUDA\\v13.5\\bin' },
      backends: { parakeetGpu: { ready: true }, llamaCpp: { ready: true } },
    },
  });
  assert.equal(winSystemCuda13.statusLabel, 'CUDA 13 Ready');
  assert.equal(
    winSystemCuda13.description,
    'Speaker Identification uses your NVIDIA driver directly. GPU transcription and Summaries & Chat download their own CUDA 13 files when you set them up.',
  );

  const winDriverTooOld = buildDirectGpuSettingsGuidance({
    platform: 'win32',
    arch: 'x64',
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9' },
    systemCuda: {
      driver: { available: true, driverVersion: '520.56', maxCudaMajor: 11 },
      backends: {
        speakrs: { status: 'driver_too_old' },
        llamaCpp: { status: 'driver_too_old', guidance: 'Update your NVIDIA driver to 580.00 or newer, then select Re-check.' },
        parakeetGpu: { status: 'driver_too_old', guidance: 'Update your NVIDIA driver to 580.00 or newer, then select Re-check.' },
      },
    },
  });
  assert.equal(winDriverTooOld.statusLabel, 'Driver update needed');
  assert.equal(winDriverTooOld.guidanceTitle, 'Update your NVIDIA driver');
  assert.equal(
    winDriverTooOld.guidanceBody,
    'Install NVIDIA driver 580.00 or newer for CUDA 13 features, then restart AvaNevis.',
  );
  assert.equal(winDriverTooOld.links[0].label, 'Download NVIDIA drivers');
});
