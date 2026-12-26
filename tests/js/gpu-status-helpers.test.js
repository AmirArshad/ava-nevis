'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readAppSource } = require('./renderer-source-helpers');

const {
  STORE_NVIDIA_URLS,
  shouldShowStoreGpuStatusPanel,
  buildStoreGpuStatusViewModel,
  buildBackendGpuGuidance,
} = require('../../src/renderer/gpu-status-helpers');
const {
  evaluateWindowsSystemCudaBackends,
  isTrustedExternalUrl,
} = require('../../src/main-process-helpers');

function makeSystemCuda(overrides = {}) {
  const driver = overrides.driver || { available: false, gpuName: null, driverVersion: null, maxCudaVersion: null, maxCudaMajor: null };
  const cuda12 = overrides.cuda12 || null;
  const cuda13 = overrides.cuda13 || null;
  const cudnn9 = overrides.cudnn9 || { found: false, version: null, binDir: null, dllPath: null, cudaMajor: null, installations: [] };
  const llamaCudaMajor = overrides.llamaCudaMajor === undefined ? 12 : overrides.llamaCudaMajor;
  const evaluated = evaluateWindowsSystemCudaBackends({ driver, cuda12, cuda13, cudnn9, llamaCudaMajor, active: true });
  return {
    active: true,
    platform: 'win32',
    driver,
    cuda12,
    cuda13,
    cudnn9,
    ...evaluated,
    downloadUrls: STORE_NVIDIA_URLS,
  };
}

test('shouldShowStoreGpuStatusPanel shows only for Windows Store builds and stays hidden for direct/other platforms', () => {
  assert.equal(shouldShowStoreGpuStatusPanel({
    platform: 'win32',
    distributionMode: { distributionMode: 'store', isStoreBuild: true, storeChannel: 'microsoft-store' },
  }), true);

  assert.equal(shouldShowStoreGpuStatusPanel({
    platform: 'win32',
    distributionMode: { distributionMode: 'direct', isStoreBuild: false, storeChannel: 'direct' },
  }), false);

  assert.equal(shouldShowStoreGpuStatusPanel({
    platform: 'darwin',
    distributionMode: { distributionMode: 'store', isStoreBuild: true, storeChannel: 'mac-app-store' },
  }), false);

  assert.equal(shouldShowStoreGpuStatusPanel({
    platform: 'linux',
    distributionMode: { distributionMode: 'store', isStoreBuild: true, storeChannel: 'flathub' },
  }), false);
});

test('buildStoreGpuStatusViewModel covers all 6 Store GPU states with plain copy and trusted NVIDIA links', () => {
  // 1. Clean Windows (no GPU)
  const s1 = buildStoreGpuStatusViewModel(makeSystemCuda());
  assert.equal(s1.badgeText, 'CPU only');
  assert.equal(s1.features.find((f) => f.id === 'recordingAndCpu').ready, true);
  assert.equal(s1.features.find((f) => f.id === 'speakrs').ready, false);
  assert.equal(s1.features.find((f) => f.id === 'llamaCpp').ready, false);
  assert.equal(s1.features.some((f) => f.id === 'whisperGpu'), false);
  assert.equal(s1.features.find((f) => f.id === 'parakeetGpu').ready, false);
  assert.equal(s1.guidance.visible, true);

  // 2. Driver only
  const s2 = buildStoreGpuStatusViewModel(makeSystemCuda({
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
  }));
  assert.equal(s2.badgeText, 'Partial GPU');
  assert.equal(s2.features.find((f) => f.id === 'speakrs').ready, true);
  assert.equal(s2.features.find((f) => f.id === 'llamaCpp').ready, false);
  assert.equal(s2.features.find((f) => f.id === 'parakeetGpu').statusText, 'CUDA 13 + cuDNN 9 needed');
  assert.equal(s2.guidance.visible, true);
  assert.match(s2.guidance.title, /CUDA Toolkits/i);
  assert.match(s2.guidance.body, /CUDA 13 Toolkit/);

  // 2b. A driver without CUDA 13 support cannot run Parakeet GPU
  const s2old = buildStoreGpuStatusViewModel(makeSystemCuda({
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '560.94', maxCudaVersion: '12.6', maxCudaMajor: 12 },
  }));
  assert.equal(s2old.features.find((f) => f.id === 'parakeetGpu').statusText, 'Driver update needed');
  assert.equal(s2old.guidance.title, 'Update your NVIDIA driver');

  // 3. CUDA 13 Toolkit without cuDNN 9
  const s3 = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
    cuda13: { major: 13, minor: 1, version: '13.1', binDir: 'C:\\CUDA\\v13.1\\bin' },
  }));
  assert.equal(s3.badgeText, 'Partial GPU');
  assert.equal(s3.features.find((f) => f.id === 'speakrs').ready, true);
  assert.equal(s3.features.find((f) => f.id === 'llamaCpp').ready, true);
  assert.equal(s3.features.find((f) => f.id === 'parakeetGpu').statusText, 'cuDNN 9 needed');
  assert.match(s3.guidance.title, /cuDNN 9/i);

  // 4. CUDA 12 Toolkit only (no CUDA 13, no cuDNN 9): Parakeet GPU needs CUDA 13
  const s4 = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 12,
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 5080', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
    cuda12: { major: 12, minor: 8, version: '12.8', binDir: 'C:\\CUDA\\v12.8\\bin' },
  }));
  assert.equal(s4.badgeText, 'Partial GPU');
  assert.equal(s4.features.find((f) => f.id === 'llamaCpp').ready, true);
  assert.equal(s4.features.find((f) => f.id === 'llamaCpp').statusText, 'Ready (CUDA 12)');
  assert.equal(s4.features.find((f) => f.id === 'parakeetGpu').statusText, 'CUDA 13 + cuDNN 9 needed');
  assert.match(s4.guidance.body, /GPU transcription also needs the CUDA 13 Toolkit and cuDNN 9 for CUDA 13/);
  assert.doesNotMatch(s4.guidance.body, /CUDA 12 Toolkit/);

  // 5. Full CUDA 13 + cuDNN 9 ready
  const s5 = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
    cuda13: { major: 13, minor: 1, version: '13.1', binDir: 'C:\\CUDA\\v13.1\\bin' },
    cudnn9: { found: true, version: '9.10', binDir: 'C:\\CUDNN\\v9.10\\bin\\13.1', cudaMajor: 13, installations: [{ version: '9.10', binDir: 'C:\\CUDNN\\v9.10\\bin\\13.1', cudaMajor: 13 }] },
  }));
  assert.equal(s5.badgeText, 'GPU ready');
  assert.equal(s5.badgeClass, 'enabled');
  assert.equal(s5.guidance.visible, false);
  assert.equal(s5.features.every((f) => f.ready), true);

  // 6. Re-checking state
  const rechecking = buildStoreGpuStatusViewModel(makeSystemCuda(), { isRechecking: true });
  assert.equal(rechecking.badgeText, 'Checking…');
  assert.equal(rechecking.badgeClass, 'installing');
  assert.equal(rechecking.recheckDisabled, true);

  // Every guidance link across every scenario must be explicitly allowlisted and free of "meeting" copy
  assert.equal(s5.features.find((f) => f.id === 'parakeetGpu').statusText, 'Ready (CUDA 13 + cuDNN 9)');
  for (const vm of [s1, s2, s2old, s3, s4, s5]) {
    const serialized = JSON.stringify(vm);
    assert.doesNotMatch(serialized, /\bmeeting\b/i, 'user-facing copy must use recording/audio/Summaries & Chat');
    for (const link of vm.guidance.links || []) {
      assert.equal(isTrustedExternalUrl(link.url), true, `Untrusted NVIDIA guidance link: ${link.url}`);
    }
  }
});

test('index.html wires store-gpu-panel, recheck button, and loads gpu-status-helpers.js before app.js', () => {
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html'), 'utf8');
  assert.match(indexHtml, /id="store-gpu-panel"/);
  assert.match(indexHtml, /id="recheck-system-cuda-btn"/);
  assert.match(indexHtml, /gpu-status-helpers\.js/);
  assert.ok(indexHtml.indexOf('gpu-status-helpers.js') < indexHtml.indexOf('app.js'));
});

test('buildStoreGpuStatusViewModel surfaces visible recheckError guidance when re-check fails', () => {
  const ready = makeSystemCuda({
    driver: { available: true, gpuName: 'RTX 4070', driverVersion: '566.36', maxCudaVersion: '12.7', maxCudaMajor: 12 },
    cuda12: { major: 12, minor: 8, version: '12.8', binDir: 'C:\\CUDA\\v12.8\\bin' },
    cudnn9: { found: true, version: '9.10', binDir: 'C:\\CUDNN\\v9.10\\bin\\12.8', cudaMajor: 12 },
  });

  const failedVm = buildStoreGpuStatusViewModel(ready, {
    isRechecking: false,
    recheckError: 'Driver probe timed out.',
  });
  assert.equal(failedVm.recheckDisabled, false);
  assert.equal(failedVm.guidance.visible, true);
  assert.match(failedVm.guidance.title, /Could not re-check/i);
  assert.match(failedVm.guidance.body, /Driver probe timed out/i);
});

test('Settings displays the rejected recheck error alongside the last known GPU status', async () => {
  const app = readAppSource();
  const handlers = app.slice(app.indexOf('function renderStoreGpuStatusPanel('), app.indexOf('\nasync function ', app.indexOf('async function recheckStoreSystemCuda(') + 1));
  const elements = {
    'store-gpu-panel': { hidden: true },
    'gpu-status-badge': {},
    'store-gpu-guidance': { hidden: true },
    'store-gpu-guidance-title': {},
    'store-gpu-guidance-body': {},
    'recheck-system-cuda-btn': {},
  };
  const lastStatus = { overallStatus: 'ready' };
  const context = {
    buildStoreGpuStatusViewModel,
    document: { getElementById: (id) => elements[id] || null },
    window: { electronAPI: { recheckSystemCuda: async () => { throw new Error('Probe timed out.'); } } },
    console: { error() {} },
    lastStoreSystemCudaStatus: lastStatus,
    isRecheckingSystemCuda: false,
    gpuStatusChecks: { begin: () => () => true },
  };
  await vm.runInNewContext(`${handlers}
recheckStoreSystemCuda();`, context);
  assert.equal(elements['gpu-status-badge'].textContent, 'GPU ready');
  assert.equal(elements['store-gpu-guidance'].hidden, false);
  assert.match(elements['store-gpu-guidance-body'].textContent, /Probe timed out.*Try selecting Re-check/);
  assert.equal(elements['recheck-system-cuda-btn'].disabled, false);
  assert.equal(context.lastStoreSystemCudaStatus, lastStatus);
});

test('Settings guidance follows the bundled CUDA major when only another Toolkit is installed', () => {
  const status = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, driverVersion: '585.10', maxCudaMajor: 13 },
    cuda12: { major: 12, version: '12.8', binDir: 'cuda12/bin' },
  }));
  assert.equal(status.features.find((feature) => feature.id === 'llamaCpp').statusText, 'CUDA 13 needed');
  assert.match(status.guidance.body, /Install NVIDIA CUDA 13 Toolkit/i);
  assert.doesNotMatch(status.guidance.body, /Summaries & Chat are ready/i);
  assert.ok(status.guidance.links.some((link) => /CUDA 13/i.test(link.label)));
  assert.ok(status.guidance.links.some((link) => /cuDNN 9 for CUDA 13/i.test(link.label)));
  assert.equal(status.guidance.links.some((link) => link.url === STORE_NVIDIA_URLS.cuda12Archive), false);
});

test('Settings guidance keeps Parakeet CUDA 13/cuDNN links when llama.cpp runtime is unverified and avoids duplicate Re-check copy', () => {
  const unverified = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: null,
    driver: { available: true, driverVersion: '585.10', maxCudaMajor: 13 },
    cuda13: { major: 13, version: '13.5', binDir: 'cuda13/bin' },
  }));
  assert.equal(unverified.guidance.visible, true);
  assert.equal(unverified.guidance.title, 'Summaries & Chat runtime unavailable');
  assert.match(unverified.guidance.body, /^Do not uninstall AvaNevis.*both delete your recordings\..*select Repair\..*check the Microsoft Store for updates\. [A-Z]/);
  assert.match(unverified.guidance.body, /cuDNN 9 for CUDA 13/i);
  assert.equal(unverified.guidance.links.some((link) => link.url === STORE_NVIDIA_URLS.cuda12Archive), false);
  assert.ok(unverified.guidance.links.some((link) => link.url === STORE_NVIDIA_URLS.cudnn));

  const bothNeeded = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, driverVersion: '585.10', maxCudaMajor: 13 },
  }));
  assert.equal(bothNeeded.guidance.title, 'Install CUDA 13 Toolkit for GPU features');
  assert.match(bothNeeded.guidance.body, /CUDA 13 Toolkit for Summaries & Chat and GPU transcription/);
  assert.equal((bothNeeded.guidance.body.match(/CUDA 13 Toolkit/g) || []).length, 1);
  const recheckMatches = bothNeeded.guidance.body.match(/Re-check/gi) || [];
  assert.equal(recheckMatches.length, 1, `Expected a single Re-check prompt: ${bothNeeded.guidance.body}`);
  for (const link of [...unverified.guidance.links, ...bothNeeded.guidance.links]) {
    assert.equal(isTrustedExternalUrl(link.url), true, `Untrusted link: ${link.url}`);
  }
});

test('Settings guidance handles driver_too_old cleanly with and without a Toolkit', () => {
  const oldDriverNoToolkit = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 12,
    driver: { available: true, gpuName: 'NVIDIA GeForce GTX 1080', driverVersion: '512.15', maxCudaVersion: '11.6', maxCudaMajor: 11 },
  }));
  assert.equal(oldDriverNoToolkit.badgeText, 'Driver update needed');
  assert.equal(oldDriverNoToolkit.guidance.visible, true);
  assert.equal(oldDriverNoToolkit.guidance.title, 'Update your NVIDIA driver');
  assert.match(oldDriverNoToolkit.guidance.body, /527\.41/);
  assert.match(oldDriverNoToolkit.guidance.body, /Re-check/i);
  assert.ok(oldDriverNoToolkit.guidance.links.some((link) => link.url === STORE_NVIDIA_URLS.nvidiaDrivers));
  assert.equal(isTrustedExternalUrl(oldDriverNoToolkit.guidance.links[0].url), true);

  // CUDA 13 Store build on a CUDA 11 driver recommends the higher CUDA 13 driver minimum (580.00)
  const oldDriverCuda13 = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '512.15', maxCudaVersion: '11.6', maxCudaMajor: 11 },
  }));
  assert.equal(oldDriverCuda13.badgeText, 'Driver update needed');
  assert.match(oldDriverCuda13.guidance.body, /580\.00/);
  assert.match(oldDriverCuda13.guidance.body, /Re-check/i);

  // CUDA 12 llama.cpp Store build with no Toolkits names each Toolkit once (CUDA 12 for
  // Summaries & Chat, CUDA 13 + cuDNN 9 for Parakeet GPU) and a single Re-check
  const cuda12MissingBoth = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 12,
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
  }));
  const toolkitMatches = cuda12MissingBoth.guidance.body.match(/CUDA 12 Toolkit/gi) || [];
  assert.equal(toolkitMatches.length, 1, `Expected single CUDA 12 Toolkit mention: ${cuda12MissingBoth.guidance.body}`);
  assert.match(cuda12MissingBoth.guidance.body, /side-by-side/i);
  assert.equal((cuda12MissingBoth.guidance.body.match(/Re-check/gi) || []).length, 1);
});

test('buildBackendGpuGuidance returns exact per-backend copy and strictly allowlisted URLs across platforms', () => {
  const allResults = [];

  // Direct Windows
  const winParakeetNoGpu = buildBackendGpuGuidance({
    backend: 'parakeet',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: false },
    cudaInfo: { installed: false },
  });
  assert.match(winParakeetNoGpu.missingComponent, /NVIDIA driver/i);
  assert.equal(winParakeetNoGpu.links[0].url, STORE_NVIDIA_URLS.nvidiaDrivers);
  allResults.push(winParakeetNoGpu);

  const winParakeet = buildBackendGpuGuidance({
    backend: 'parakeet',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true },
    cudaInfo: { installed: false },
  });
  assert.equal(winParakeet.missingComponent, null);
  assert.match(winParakeet.message, /downloads a separate CUDA 13 runtime/);
  assert.match(winParakeet.message, /CPU \(int8\)/);
  allResults.push(winParakeet);

  const winSpeakrs = buildBackendGpuGuidance({
    backend: 'speakrs',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: false },
  });
  assert.match(winSpeakrs.message, /no CUDA Toolkit or cuDNN/i);
  assert.equal(winSpeakrs.links[0].url, STORE_NVIDIA_URLS.nvidiaDrivers);
  allResults.push(winSpeakrs);

  const winSummary = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: false },
  });
  assert.match(winSummary.missingComponent, /NVIDIA GPU and driver/i);
  assert.equal(winSummary.links[0].url, STORE_NVIDIA_URLS.nvidiaDrivers);
  allResults.push(winSummary);

  // Direct Linux
  const linuxParakeet = buildBackendGpuGuidance({
    backend: 'parakeet',
    platform: 'linux',
    gpuInfo: { hasGPU: false },
    cudaInfo: { installed: false },
  });
  assert.match(linuxParakeet.message, /CPU \(int8\)/);
  assert.match(linuxParakeet.message, /CUDA 13/);
  allResults.push(linuxParakeet);

  // Linux Parakeet GPU never depends on the managed CUDA 12 runtime
  const linuxParakeetGpu = buildBackendGpuGuidance({
    backend: 'parakeet',
    platform: 'linux',
    gpuInfo: { hasGPU: true },
    cudaInfo: { installed: false },
  });
  assert.equal(linuxParakeetGpu.missingComponent, null);
  assert.doesNotMatch(JSON.stringify(linuxParakeetGpu), /CUDA 12/);
  allResults.push(linuxParakeetGpu);

  const linuxSpeakrs = buildBackendGpuGuidance({
    backend: 'speakrs',
    platform: 'linux',
    gpuInfo: { hasGPU: true },
    cudaInfo: { installed: false },
  });
  // Linux Speaker ID is driver-only (H-7): no managed CUDA 12 runtime or link.
  assert.equal(linuxSpeakrs.missingComponent, null);
  assert.match(linuxSpeakrs.message, /directly on your NVIDIA driver/i);
  assert.doesNotMatch(JSON.stringify(linuxSpeakrs), /CUDA 12/);
  allResults.push(linuxSpeakrs);

  const linuxSpeakrsNoGpu = buildBackendGpuGuidance({
    backend: 'speakrs',
    platform: 'linux',
    gpuInfo: { hasGPU: false },
    cudaInfo: { installed: false },
  });
  assert.match(linuxSpeakrsNoGpu.message, /CUDA-only.*no CPU fallback/i);
  assert.deepEqual(linuxSpeakrsNoGpu.links.map((l) => l.url), [STORE_NVIDIA_URLS.nvidiaDrivers]);
  assert.doesNotMatch(JSON.stringify(linuxSpeakrsNoGpu), /CUDA 12/);
  allResults.push(linuxSpeakrsNoGpu);

  const linuxSummary = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'linux',
    gpuInfo: { hasGPU: false },
    cudaInfo: { installed: false },
  });
  assert.equal(linuxSummary.missingComponent, 'NVIDIA GPU and driver');
  assert.doesNotMatch(JSON.stringify(linuxSummary), /CUDA 12/);
  allResults.push(linuxSummary);

  // Store Windows
  const storeMissingCudnn = buildBackendGpuGuidance({
    backend: 'parakeet',
    platform: 'win32',
    isStoreBuild: true,
    systemCuda: makeSystemCuda({
      llamaCudaMajor: 13,
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
      cuda13: { major: 13, minor: 1, version: '13.1', binDir: 'C:\\CUDA\\v13.1\\bin' },
    }),
  });
  assert.equal(storeMissingCudnn.missingComponent, 'cuDNN 9 (for CUDA 13)');
  assert.equal(storeMissingCudnn.links[0].url, STORE_NVIDIA_URLS.cudnn);
  allResults.push(storeMissingCudnn);

  const storeCuda13Summary = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'win32',
    isStoreBuild: true,
    systemCuda: makeSystemCuda({
      llamaCudaMajor: 13,
      driver: { available: true, gpuName: 'RTX 5080', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
      cuda12: { major: 12, minor: 8, version: '12.8', binDir: 'C:\\CUDA\\v12.8\\bin' },
    }),
  });
  assert.equal(storeCuda13Summary.missingComponent, 'CUDA 13 Toolkit');
  assert.equal(storeCuda13Summary.links[0].url, STORE_NVIDIA_URLS.cudaToolkit);
  allResults.push(storeCuda13Summary);

  // macOS Apple Silicon & Intel
  const macArm = buildBackendGpuGuidance({ backend: 'parakeet', platform: 'darwin', arch: 'arm64' });
  assert.equal(macArm.missingComponent, null);
  assert.match(macArm.message, /Metal.*MLX.*CoreML/i);
  assert.deepEqual(macArm.links, []);
  allResults.push(macArm);

  const macIntel = buildBackendGpuGuidance({ backend: 'parakeet', platform: 'darwin', arch: 'x64' });
  assert.equal(macIntel.missingComponent, 'Apple Silicon');
  assert.match(macIntel.message, /Apple Silicon.*required/i);
  assert.deepEqual(macIntel.links, []);
  allResults.push(macIntel);

  for (const guidance of allResults) {
    assert.doesNotMatch(JSON.stringify(guidance), /\bmeeting\b/i);
    assert.doesNotMatch(JSON.stringify(guidance), /whisper/i);
    for (const link of guidance.links) {
      assert.equal(isTrustedExternalUrl(link.url), true, `Untrusted URL: ${link.url}`);
    }
  }
});

test('Store GPU status does not mark cuDNN 9 component as success when only CUDA 12 cuDNN 9 is installed', () => {
  const vm = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.5', maxCudaMajor: 13 },
    cuda13: { major: 13, minor: 5, version: '13.5', binDir: 'C:\\CUDA\\v13.5\\bin' },
    cudnn9: {
      found: true,
      version: '9.10',
      binDir: 'C:\\CUDNN\\v9.10\\bin\\12.8',
      cudaMajor: 12,
      installations: [{ version: '9.10', binDir: 'C:\\CUDNN\\v9.10\\bin\\12.8', cudaMajor: 12 }],
    },
  }));
  const cudnnComponent = vm.components.find((item) => item.id === 'cudnn9');
  assert.equal(cudnnComponent.tone, 'warning');
  assert.equal(vm.features.find((item) => item.id === 'parakeetGpu').ready, false);
});

test('H-8 UI guidance: unsupported pre-Turing GPU (< sm_75) explains CPU transcription path across Store, Direct Windows, and Linux', () => {
  const preTuringStore = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, gpuName: 'GeForce GTX 1080', driverVersion: '585.10', computeCapability: '6.1', maxCudaVersion: '13.5', maxCudaMajor: 13 },
    cuda13: { major: 13, minor: 5, version: '13.5', binDir: 'C:\\CUDA\\v13.5\\bin' },
  }));
  assert.equal(preTuringStore.badgeText, 'CPU only');
  assert.equal(preTuringStore.features.find((f) => f.id === 'recordingAndCpu').ready, true);
  assert.equal(preTuringStore.features.find((f) => f.id === 'parakeetGpu').statusText, 'Turing+ GPU needed');
  assert.equal(preTuringStore.features.find((f) => f.id === 'speakrs').statusText, 'Turing+ GPU needed');
  assert.equal(preTuringStore.features.find((f) => f.id === 'llamaCpp').statusText, 'Turing+ GPU needed');
  assert.equal(preTuringStore.guidance.visible, true);
  assert.match(preTuringStore.guidance.title, /not supported by CUDA 13/i);
  assert.match(preTuringStore.guidance.body, /CPU \(int8\)/);

  const preTuringDirectWin = buildBackendGpuGuidance({
    backend: 'parakeet',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'GeForce GTX 1080', computeCapability: '6.1' },
  });
  assert.equal(preTuringDirectWin.action, 'cpu_only');
  assert.match(preTuringDirectWin.message, /CPU \(int8\)/);

  const preTuringLinux = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'linux',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'GeForce GTX 1080', computeCapability: '6.1' },
  });
  assert.equal(preTuringLinux.action, 'cpu_only');
  assert.match(preTuringLinux.message, /CPU \(int8\)/);
  assert.match(preTuringLinux.message, /Speaker Identification and Summaries & Chat require a Turing or newer NVIDIA GPU/i);

  // Store unverified flat cuDNN 9 (cudaMajor: null) is NOT treated as CUDA 13 ready
  const flatNullVm = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaMajor: 13 },
    cuda13: { major: 13, minor: 5, version: '13.5', binDir: 'C:\\CUDA\\v13.5\\bin' },
    cudnn9: { found: true, version: '9', binDir: 'C:\\flat\\bin', cudaMajor: null, installations: [{ version: '9', binDir: 'C:\\flat\\bin', cudaMajor: null }] },
  }));
  assert.equal(flatNullVm.components.find((item) => item.id === 'cudnn9').tone, 'warning');
  assert.equal(flatNullVm.features.find((item) => item.id === 'parakeetGpu').ready, false);

  // Cold-cache Store view model reports Not Checked rather than CPU Only
  const coldVm = buildStoreGpuStatusViewModel(null);
  assert.equal(coldVm.badgeText, 'Not checked');

  // Direct Windows driver_too_old surfaces update guidance for Speakrs and Summaries too
  const oldDriverSystemCuda = makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, gpuName: 'RTX 4070', driverVersion: '515.00', computeCapability: '8.9', maxCudaMajor: 11 },
  });
  const directSpeakrsOld = buildBackendGpuGuidance({
    backend: 'speakrs',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9', systemCuda: oldDriverSystemCuda },
  });
  assert.equal(directSpeakrsOld.action, 'update_driver_and_recheck');
  assert.equal(directSpeakrsOld.links[0].url, STORE_NVIDIA_URLS.nvidiaDrivers);

  const directSummaryOld = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9', systemCuda: oldDriverSystemCuda },
  });
  assert.equal(directSummaryOld.action, 'update_driver_and_recheck');
  assert.equal(directSummaryOld.links[0].url, STORE_NVIDIA_URLS.nvidiaDrivers);

  // Direct Windows Parakeet GPU still requires in-app download even when system CUDA 13 + cuDNN 9 exists
  const readySystemCuda = makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', computeCapability: '8.9', maxCudaMajor: 13 },
    cuda13: { major: 13, minor: 5, version: '13.5', binDir: 'C:\\CUDA\\v13.5\\bin' },
    cudnn9: { found: true, version: '9.28.1.4', binDir: 'C:\\CUDNN\\bin\\13.5', cudaMajor: 13, installations: [{ version: '9.28.1.4', binDir: 'C:\\CUDNN\\bin\\13.5', cudaMajor: 13 }] },
  });
  const directParakeetWithSysCuda = buildBackendGpuGuidance({
    backend: 'parakeet',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9', systemCuda: readySystemCuda },
  });
  assert.equal(directParakeetWithSysCuda.action, 'download_in_app');
  assert.match(directParakeetWithSysCuda.message, /Settings > Transcription/i);
});

test('Direct Windows driver_too_old takes precedence over availability.supported === false and preserves feature-specific minimums', () => {
  const oldDriverSystemCuda = {
    overallStatus: 'driver_too_old',
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '520.56', computeCapability: '8.9', maxCudaVersion: '11.8', maxCudaMajor: 11 },
    backends: {
      speakrs: {
        ready: false,
        status: 'driver_too_old',
        reason: 'Driver 520.56 is older than 527.41 required for Speaker Identification.',
        guidance: 'Update your NVIDIA driver to 580.00 or newer for Speaker Identification and CUDA 13 features, then restart AvaNevis.',
      },
      llamaCpp: {
        ready: false,
        status: 'driver_too_old',
        cudaMajor: 13,
        reason: 'Driver 520.56 supports up to CUDA 11.8, but CUDA 13 requires driver 580.00 or newer.',
        guidance: 'Update your NVIDIA driver to 580.00 or newer, then select Re-check.',
      },
      parakeetGpu: {
        ready: false,
        status: 'driver_too_old',
        reason: 'Driver 520.56 does not support CUDA 13 (580.00+ required).',
      },
    },
  };

  // Speakrs with hasGPU: true AND availability.supported: false must request driver update (527.41+), not missing GPU
  const speakrsOutdated = buildBackendGpuGuidance({
    backend: 'speakrs',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9', systemCuda: oldDriverSystemCuda },
    availability: { supported: false, reason: 'Installed NVIDIA driver 520.56 is older than 527.41 required for Speaker Identification.' },
  });
  assert.equal(speakrsOutdated.title, 'Update your NVIDIA driver');
  assert.equal(speakrsOutdated.action, 'update_driver_and_recheck');
  assert.equal(speakrsOutdated.missingComponent, 'NVIDIA driver');
  assert.match(speakrsOutdated.message, /527\.41/);
  assert.match(speakrsOutdated.message, /restart AvaNevis/);
  assert.doesNotMatch(speakrsOutdated.message, /Re-check|PTX JIT/i);
  assert.equal(speakrsOutdated.links[0].label, 'Download NVIDIA drivers');
  assert.equal(speakrsOutdated.links[0].url, STORE_NVIDIA_URLS.nvidiaDrivers);

  // Summaries & Chat with hasGPU: true AND availability.supported: false must request driver update (580.00+)
  const summaryOutdated = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9', systemCuda: oldDriverSystemCuda },
    availability: { supported: false, reason: 'Installed NVIDIA driver 520.56 is too old for CUDA 13 Summaries & Chat (580.00+ required).' },
  });
  assert.equal(summaryOutdated.title, 'Update your NVIDIA driver');
  assert.equal(summaryOutdated.action, 'update_driver_and_recheck');
  assert.equal(summaryOutdated.missingComponent, 'NVIDIA driver');
  assert.match(summaryOutdated.message, /580\.00/);
  assert.match(summaryOutdated.message, /restart AvaNevis/);
  assert.doesNotMatch(summaryOutdated.message, /Re-check/i);

  // Precedence: pre-Turing GPU (< 7.5) beats driver_too_old
  const preTuringWithOldDriver = buildBackendGpuGuidance({
    backend: 'speakrs',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'GeForce GTX 1080', computeCapability: '6.1', systemCuda: oldDriverSystemCuda },
    availability: { supported: false },
  });
  assert.equal(preTuringWithOldDriver.title, 'GPU not supported by CUDA 13');
  assert.equal(preTuringWithOldDriver.action, 'cpu_only');

  // Precedence: missing GPU beats driver_too_old
  const missingGpuWithStaleSystemCuda = buildBackendGpuGuidance({
    backend: 'speakrs',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: false, systemCuda: oldDriverSystemCuda },
    availability: { supported: false },
  });
  assert.equal(missingGpuWithStaleSystemCuda.title, 'NVIDIA GPU and driver required for Speaker Identification');
  assert.equal(missingGpuWithStaleSystemCuda.action, 'cpu_only');
  assert.doesNotMatch(missingGpuWithStaleSystemCuda.message, /PTX JIT/i);

  // Remaining availability.supported === false when driver is NOT too old
  const speakrsUnavailable = buildBackendGpuGuidance({
    backend: 'speakrs',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9' },
    availability: { supported: false },
  });
  assert.equal(speakrsUnavailable.title, 'NVIDIA GPU and driver required for Speaker Identification');
  assert.doesNotMatch(speakrsUnavailable.message, /PTX JIT/i);

  // Direct Windows Speaker ID ready copy is plain English
  const speakrsReady = buildBackendGpuGuidance({
    backend: 'speakrs',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9' },
    availability: { supported: true },
  });
  assert.equal(speakrsReady.title, 'Speaker Identification GPU ready');
  assert.equal(speakrsReady.message, 'Speaker Identification uses your NVIDIA driver directly. No CUDA Toolkit or cuDNN installation is required.');
});

test('Store summary guidance and view model reconcile CUDA major defaults (absent -> 13, explicit 12 -> 12, explicit 13 -> 13) and split driver component', () => {
  // Absent cudaMajor defaults to 13 (ready and missing toolkit checks)
  const absentReady = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'win32',
    isStoreBuild: true,
    systemCuda: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
      cuda13: { major: 13, minor: 1, version: '13.1' },
      backends: { llamaCpp: { ready: true, status: 'ready' } },
    },
  });
  assert.match(absentReady.message, /CUDA 13 Toolkit/);

  const absentMissing = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'win32',
    isStoreBuild: true,
    systemCuda: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
      cuda12: { major: 12, minor: 8, version: '12.8' },
      cuda13: null,
      backends: { llamaCpp: { ready: false, status: 'missing_cuda_toolkit', code: 'MISSING_CUDA_TOOLKIT' } },
    },
  });
  assert.equal(absentMissing.missingComponent, 'CUDA 13 Toolkit');
  assert.equal(absentMissing.links[0].label, 'Download CUDA 13 Toolkit');
  assert.equal(absentMissing.links[0].url, STORE_NVIDIA_URLS.cudaToolkit);

  // CUDA 13 present + unverified llamaCpp does NOT falsely fall back to missing CUDA 12
  const cuda13Unverified = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'win32',
    isStoreBuild: true,
    systemCuda: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
      cuda12: null,
      cuda13: { major: 13, minor: 1, version: '13.1' },
      backends: { llamaCpp: { ready: false, status: 'runtime_unavailable', code: 'LLAMA_CUDA_RUNTIME_UNVERIFIED', cudaMajor: 13 } },
    },
  });
  assert.equal(cuda13Unverified.title, 'Summaries & Chat runtime unavailable');
  assert.equal(cuda13Unverified.missingComponent, 'CUDA 13 Toolkit');

  // Explicit CUDA 12 remains supported and points to CUDA 12 archive
  const explicitCuda12 = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'win32',
    isStoreBuild: true,
    systemCuda: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
      cuda12: null,
      cuda13: { major: 13, minor: 1, version: '13.1' },
      backends: { llamaCpp: { ready: false, status: 'missing_cuda_toolkit', code: 'MISSING_CUDA_TOOLKIT', cudaMajor: 12 } },
    },
  });
  assert.equal(explicitCuda12.missingComponent, 'CUDA 12 Toolkit');
  assert.equal(explicitCuda12.links[0].url, STORE_NVIDIA_URLS.cuda12Archive);

  // Store view model splits NVIDIA Driver into primary GPU name + secondary detail and omits detail for others
  const vm = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
    cuda12: { major: 12, minor: 8, version: '12.8', binDir: 'C:\\CUDA\\v12.8\\bin' },
  }));
  const driverComp = vm.components.find((c) => c.id === 'driver');
  const toolkitComp = vm.components.find((c) => c.id === 'cudaToolkit');
  const cudnnComp = vm.components.find((c) => c.id === 'cudnn9');
  assert.equal(driverComp.value, 'NVIDIA GeForce RTX 4070');
  assert.equal(driverComp.detail, 'Driver 585.10 · Supports CUDA 13.1');
  assert.equal(toolkitComp.detail, undefined);
  assert.equal(cudnnComp.detail, undefined);
  assert.deepEqual(
    vm.guidance.links.map((l) => l.label),
    ['Download CUDA 13 Toolkit', 'Download cuDNN 9 for CUDA 13'],
  );
});

test('Store GPU view model gives each overall state its own badge, tones and guidance', () => {
  const driver = { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1' };
  const cudnn13 = { found: true, version: '9.5', cudaMajor: 13, installations: [{ cudaMajor: 13 }] };
  const cudnn12 = { found: true, version: '9.5', cudaMajor: 12, installations: [{ cudaMajor: 12 }] };
  const llama = (extra) => ({ llamaCpp: { ready: false, ...extra } });
  const missing = llama({ code: 'MISSING_CUDA_TOOLKIT', cudaMajor: 13, guidance: 'Install CUDA 13, then select Re-check.' });
  // state, options, badge, [driver, toolkit, cuDNN tones], [speakrs, summaries, Parakeet status], guidance title, links
  const table = [
    ['cold cache', null, {}, ['Not checked', ''], ['muted', 'muted', 'muted'],
      ['NVIDIA GPU needed', 'NVIDIA GPU needed', 'NVIDIA GPU needed'], 'Running in CPU mode', ['Download NVIDIA drivers']],
    ['no driver', {}, {}, ['CPU only', ''], ['muted', 'muted', 'muted'],
      ['NVIDIA GPU needed', 'NVIDIA GPU needed', 'NVIDIA GPU needed'], 'Running in CPU mode', ['Download NVIDIA drivers']],
    ['checking', { driver }, { isRechecking: true }, ['Checking…', 'installing'], ['success', 'warning', 'warning'],
      ['NVIDIA GPU needed', 'Runtime unavailable', 'Not ready'], 'Install CUDA 13 Toolkit and cuDNN 9', ['Download CUDA 13 Toolkit', 'Download cuDNN 9 for CUDA 13']],
    ['driver only', { driver }, {}, ['Setup needed', 'disabled'], ['success', 'warning', 'warning'],
      ['NVIDIA GPU needed', 'Runtime unavailable', 'Not ready'], 'Install CUDA 13 Toolkit and cuDNN 9', ['Download CUDA 13 Toolkit', 'Download cuDNN 9 for CUDA 13']],
    ['driver only, CUDA 12 summaries', { driver, backends: llama({ cudaMajor: 12 }) }, {}, ['Setup needed', 'disabled'], ['success', 'warning', 'warning'],
      ['NVIDIA GPU needed', 'Runtime unavailable', 'Not ready'], 'Install CUDA Toolkits and cuDNN 9',
      ['CUDA 12 Toolkit Archive', 'Download CUDA 13 Toolkit', 'Download cuDNN 9 for CUDA 13']],
    ['ready', { driver, overallStatus: 'ready', cuda13: { version: '13.1' }, cudnn9: cudnn13,
      backends: { speakrs: { ready: true }, llamaCpp: { ready: true }, parakeetGpu: { ready: true } } }, {}, ['GPU ready', 'enabled'],
    ['success', 'success', 'success'], ['Ready', 'Ready (CUDA 13)', 'Ready (CUDA 13 + cuDNN 9)'], '', []],
    ['old GPU', { driver: { ...driver, computeCapability: 6.1 }, overallStatus: 'partial' }, {}, ['CPU only', 'disabled'], ['success', 'warning', 'warning'],
      ['NVIDIA GPU needed', 'Runtime unavailable', 'Not ready'], 'GPU not supported by CUDA 13', []],
    ['old GPU per backend', { driver, overallStatus: 'unsupported_gpu', backends: { speakrs: { status: 'unsupported_gpu' },
      llamaCpp: { status: 'unsupported_gpu' }, parakeetGpu: { status: 'unsupported_gpu' } } }, {}, ['CPU only', 'disabled'], ['success', 'warning', 'warning'],
    ['Turing+ GPU needed', 'Turing+ GPU needed', 'Turing+ GPU needed'], 'GPU not supported by CUDA 13', []],
    ['old driver', { driver, overallStatus: 'driver_too_old', cuda13: { version: '13.1' }, backends: { speakrs: { status: 'driver_too_old' },
      llamaCpp: { status: 'driver_too_old' }, parakeetGpu: { status: 'driver_too_old' } } }, {}, ['Driver update needed', 'disabled'], ['warning', 'warning', 'warning'],
    ['Driver update needed', 'Driver update needed', 'Driver update needed'], 'Update your NVIDIA driver', ['Download NVIDIA drivers']],
    ['partial, no cuDNN', { driver, overallStatus: 'partial', cuda13: { version: '13.1' }, cudnn9: cudnn12,
      backends: { speakrs: { ready: true }, llamaCpp: { ready: true }, parakeetGpu: { status: 'missing_cudnn' } } }, {}, ['Partial GPU', 'disabled'],
    ['success', 'success', 'warning'], ['Ready', 'Ready (CUDA 13)', 'cuDNN 9 needed'], 'Install cuDNN 9 for GPU transcription', ['Download cuDNN 9 for CUDA 13']],
    ['partial, cuDNN but no Toolkit', { driver, overallStatus: 'partial', cuda12: { version: '12.8' }, cudnn9: cudnn13,
      backends: { speakrs: { ready: true }, llamaCpp: { ready: true, cudaMajor: 12 }, parakeetGpu: { status: 'missing_cuda_toolkit', code: 'MISSING_CUDA_13' } } }, {},
    ['Partial GPU', 'disabled'], ['success', 'success', 'success'], ['Ready', 'Ready (CUDA 12)', 'CUDA 13 needed'],
    'Install CUDA 13 Toolkit for GPU transcription', ['Download CUDA 13 Toolkit']],
    ['partial, neither', { driver, overallStatus: 'partial', cuda12: { version: '12.8' },
      backends: { speakrs: { ready: true }, llamaCpp: { ready: true, cudaMajor: 12 }, parakeetGpu: { status: 'incompatible_cuda_major' } } }, {},
    ['Partial GPU', 'disabled'], ['success', 'success', 'warning'], ['Ready', 'Ready (CUDA 12)', 'CUDA 13 + cuDNN 9 needed'],
    'Install CUDA 13 Toolkit and cuDNN 9 for GPU transcription', ['Download CUDA 13 Toolkit', 'Download cuDNN 9 for CUDA 13']],
    ['summaries miss CUDA 13', { driver, backends: missing }, {}, ['Setup needed', 'disabled'], ['success', 'warning', 'warning'],
      ['NVIDIA GPU needed', 'CUDA 13 needed', 'Not ready'], 'Install CUDA 13 Toolkit for GPU features', ['Download CUDA 13 Toolkit']],
  ];
  for (const [name, data, options, badge, tones, statuses, title, links] of table) {
    const view = buildStoreGpuStatusViewModel(data, options);
    assert.deepEqual([view.badgeText, view.badgeClass], badge, name);
    assert.deepEqual(view.components.map((item) => item.tone), tones, name);
    assert.deepEqual(view.features.slice(1).map((item) => item.statusText), statuses, name);
    assert.equal(view.guidance.title, title, name);
    assert.deepEqual(view.guidance.links.map((link) => link.label), links, name);
    assert.equal(view.recheckDisabled, options.isRechecking === true, name);
    assert.equal(view.recheckButtonLabel, options.isRechecking ? 'Re-checking…' : 'Re-check system CUDA', name);
    // Speaker Identification and Summaries & Chat: ready, fixable on this GPU, or not for this PC.
    const fixable = Boolean(data?.driver) && title !== 'GPU not supported by CUDA 13';
    for (const feature of view.features.slice(1, 3)) {
      assert.equal(feature.tone, feature.ready ? 'success' : (fixable ? 'warning' : 'muted'), `${name} ${feature.id}`);
    }
  }
  const notReady = (cudaMajor) => buildStoreGpuStatusViewModel({ driver, backends: llama({ cudaMajor }) }).guidance.body;
  assert.match(notReady(13), /Summaries & Chat need the CUDA 13 Toolkit/);
  assert.match(notReady(12), /Summaries & Chat need the CUDA 12 Toolkit/);
});

test('Store GPU guidance joins the Summaries & Chat and Parakeet advice without repeating itself', () => {
  const driver = { available: true, gpuName: 'RTX 4070' };
  const toolkit = (cudaMajor, guidance) => ({ code: 'MISSING_CUDA_TOOLKIT', cudaMajor, guidance });
  const parakeetGpu = { status: 'missing_cuda_toolkit', guidance: 'Parakeet needs CUDA 13.' };
  const cudnn9 = { found: true, cudaMajor: 13 };
  const body = (data) => buildStoreGpuStatusViewModel({ driver, ...data }).guidance.body;
  const alone = 'Install CUDA 12, then select Re-check.';
  const cases = [
    [{ backends: { llamaCpp: toolkit(12, alone) } }, alone],
    [{ backends: { llamaCpp: toolkit(12, alone), parakeetGpu } },
      'Install CUDA 12. Parakeet needs CUDA 13. CUDA 12 and CUDA 13 Toolkits can be installed side-by-side.'],
    [{ backends: { llamaCpp: toolkit(12, alone), parakeetGpu: { ...parakeetGpu, ready: true } } }, alone],
    [{ cudnn9, backends: { llamaCpp: toolkit(13, ''), parakeetGpu } },
      'Install NVIDIA CUDA 13 Toolkit for Summaries & Chat and GPU transcription, then select Re-check.'],
    [{ backends: { llamaCpp: toolkit(13, ''), parakeetGpu } },
      'Install NVIDIA CUDA 13 Toolkit for Summaries & Chat and GPU transcription, and add cuDNN 9 (for CUDA 13) for Parakeet v3 GPU, then select Re-check.'],
    [{ backends: { llamaCpp: { code: 'LLAMA_CUDA_RUNTIME_UNVERIFIED', guidance: 'Update the app. Select Re-check after installing.' }, parakeetGpu } },
      'Update the app. Parakeet needs CUDA 13.'],
    [{ backends: { llamaCpp: { code: 'LLAMA_CUDA_RUNTIME_UNVERIFIED', guidance: 'Update the app. Select Re-check after installing.' }, parakeetGpu: { ...parakeetGpu, ready: true } } },
      'Update the app. Select Re-check after installing.'],
  ];
  for (const [data, expected] of cases) assert.equal(body(data), expected);
  // The major of an installation list wins over the single value.
  const listed = buildStoreGpuStatusViewModel({ driver, cudnn9: { found: true, cudaMajor: 13, installations: [{ cudaMajor: 12 }] } });
  assert.equal(listed.components[2].tone, 'warning');
});

test('Store backend guidance names exactly what each feature is missing', () => {
  const driver = { available: true, gpuName: 'RTX 4070' };
  const cuda12 = { version: '12.8' };
  const cuda13 = { version: '13.1' };
  const cudnn13 = { found: true, cudaMajor: 13 };
  const guide = (backend, systemCuda) => buildBackendGpuGuidance({ backend, platform: 'win32', isStoreBuild: true, systemCuda: { driver, ...systemCuda } });
  const entry = (name, value) => ({ backends: { [name]: value } });
  const table = [
    ['summary', {}, 'CUDA 13 Toolkit', 'Install CUDA 13 Toolkit for Summaries & Chat', 'Download CUDA 13 Toolkit'],
    ['summary', entry('llamaCpp', { cudaMajor: 12 }), 'CUDA 12 Toolkit', 'Install CUDA 12 Toolkit for Summaries & Chat', 'CUDA 12 Toolkit Archive'],
    ['summary', { cuda12, ...entry('llamaCpp', { cudaMajor: 12 }) }, 'CUDA 12 Toolkit', 'Summaries & Chat runtime unavailable', 'CUDA 12 Toolkit Archive'],
    ['summary', { cuda13, ...entry('llamaCpp', { ready: true }) }, null, 'Summaries & Chat GPU ready', undefined],
    ['parakeet', { cuda13 }, 'CUDA 13 Toolkit and cuDNN 9 (for CUDA 13)', 'Install CUDA 13 Toolkit and cuDNN 9 for Parakeet v3 GPU', 'Download CUDA 13 Toolkit'],
    ['parakeet', { cudnn9: cudnn13 }, 'CUDA 13 Toolkit', 'Install CUDA 13 Toolkit for Parakeet v3 GPU', 'Download CUDA 13 Toolkit'],
    ['parakeet', { cudnn9: { ...cudnn13, installations: [{ cudaMajor: 12 }] } }, 'CUDA 13 Toolkit and cuDNN 9 (for CUDA 13)',
      'Install CUDA 13 Toolkit and cuDNN 9 for Parakeet v3 GPU', 'Download CUDA 13 Toolkit'],
    ['parakeet', entry('parakeetGpu', { code: 'CUDA_13_REQUIRED' }), 'CUDA 13 Toolkit', 'Install CUDA 13 Toolkit for Parakeet v3 GPU', 'Download CUDA 13 Toolkit'],
    ['parakeet', entry('parakeetGpu', { status: 'missing_cudnn' }), 'cuDNN 9 (for CUDA 13)', 'Install cuDNN 9 (for CUDA 13) for Parakeet v3 GPU', 'Download cuDNN 9 for CUDA 13'],
    ['parakeet', entry('parakeetGpu', { status: 'driver_too_old' }), 'NVIDIA driver', 'Update your NVIDIA driver', 'Download NVIDIA drivers'],
    ['speakrs', entry('speakrs', { ready: true }), null, 'Speaker Identification GPU ready', undefined],
    ['speakrs', {}, 'NVIDIA driver', 'NVIDIA driver required for Speaker Identification', 'Download NVIDIA drivers'],
    ['speakrs', entry('speakrs', { status: 'unsupported_gpu' }), 'Turing or newer NVIDIA GPU', 'GPU not supported by CUDA 13', undefined],
  ];
  for (const [backend, systemCuda, missingComponent, title, link] of table) {
    const label = `${backend} ${JSON.stringify(systemCuda)}`;
    const guidance = guide(backend, systemCuda);
    assert.equal(guidance.missingComponent, missingComponent, label);
    assert.equal(guidance.title, title, label);
    assert.equal(guidance.links[0]?.label, link, label);
  }
  assert.equal(guide('summary', {}).message, 'Install NVIDIA CUDA 13 Toolkit for Summaries & Chat, then select Re-check.');
  assert.equal(guide('summary', entry('llamaCpp', { cudaMajor: 12 })).message, 'Install NVIDIA CUDA 12 Toolkit for Summaries & Chat, then select Re-check.');
  assert.equal(guide('parakeet', {}).links.length, 2);
  assert.match(guide('parakeet', {}).message, /Toolkit and cuDNN 9/);
  assert.equal(guide('parakeet', { cudnn9: cudnn13 }).links.length, 1);
  assert.match(guide('parakeet', { cudnn9: cudnn13 }).message, /requires CUDA 13 Toolkit\./);
});

test('an unknown backend or platform falls back to the unsupported guidance', () => {
  for (const platform of ['win32', 'linux', 'freebsd']) {
    const guidance = buildBackendGpuGuidance({ backend: 'something-new', platform, gpuInfo: { hasGPU: true } });
    assert.equal(guidance.title, 'GPU acceleration unsupported', platform);
  }
  const summary = buildBackendGpuGuidance({ backend: 'summary', platform: 'win32', gpuInfo: { hasGPU: true }, availability: { supported: false } });
  assert.equal(summary.action, 'cpu_only');
  assert.equal(summary.title, 'NVIDIA GPU and driver required for Summaries & Chat');
});
