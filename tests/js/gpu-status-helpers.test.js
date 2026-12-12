'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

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
  assert.equal(s1.badgeText, 'CPU Only');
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
  assert.match(s4.guidance.body, /Parakeet GPU requires CUDA 13 Toolkit plus cuDNN 9 \(for CUDA 13\)/);
  assert.doesNotMatch(s4.guidance.body, /CUDA 12 Toolkit/);

  // 5. Full CUDA 13 + cuDNN 9 ready
  const s5 = buildStoreGpuStatusViewModel(makeSystemCuda({
    llamaCudaMajor: 13,
    driver: { available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
    cuda13: { major: 13, minor: 1, version: '13.1', binDir: 'C:\\CUDA\\v13.1\\bin' },
    cudnn9: { found: true, version: '9.10', binDir: 'C:\\CUDNN\\v9.10\\bin\\13.1', cudaMajor: 13, installations: [{ version: '9.10', binDir: 'C:\\CUDNN\\v9.10\\bin\\13.1', cudaMajor: 13 }] },
  }));
  assert.equal(s5.badgeText, 'GPU Ready');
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
  const app = fs.readFileSync(path.join(__dirname, '../../src/renderer/app.js'), 'utf8');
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
  };
  await vm.runInNewContext(`${handlers}
recheckStoreSystemCuda();`, context);
  assert.equal(elements['gpu-status-badge'].textContent, 'GPU Ready');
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
  assert.ok(status.guidance.links.some((link) => /cuDNN 9 \(for CUDA 13\)/i.test(link.label)));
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
  assert.match(unverified.guidance.body, /Reinstall AvaNevis/i);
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
  assert.equal(oldDriverNoToolkit.badgeText, 'Driver Update Needed');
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
  assert.equal(oldDriverCuda13.badgeText, 'Driver Update Needed');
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
  assert.match(winParakeet.message, /pinned CUDA 13 runtime/);
  assert.match(winParakeet.message, /Parakeet ONNX CPU \(int8\)/i);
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
  assert.match(linuxParakeet.message, /Parakeet ONNX CPU \(int8\)/i);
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
  assert.equal(preTuringStore.badgeText, 'CPU Only');
  assert.equal(preTuringStore.features.find((f) => f.id === 'recordingAndCpu').ready, true);
  assert.equal(preTuringStore.features.find((f) => f.id === 'parakeetGpu').statusText, 'Turing+ GPU needed');
  assert.equal(preTuringStore.features.find((f) => f.id === 'speakrs').statusText, 'Turing+ GPU needed');
  assert.equal(preTuringStore.features.find((f) => f.id === 'llamaCpp').statusText, 'Turing+ GPU needed');
  assert.equal(preTuringStore.guidance.visible, true);
  assert.match(preTuringStore.guidance.title, /not supported by CUDA 13/i);
  assert.match(preTuringStore.guidance.body, /Parakeet ONNX CPU \(int8\)/i);

  const preTuringDirectWin = buildBackendGpuGuidance({
    backend: 'parakeet',
    platform: 'win32',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'GeForce GTX 1080', computeCapability: '6.1' },
  });
  assert.equal(preTuringDirectWin.action, 'cpu_only');
  assert.match(preTuringDirectWin.message, /CPU \(Parakeet ONNX int8\)/i);

  const preTuringLinux = buildBackendGpuGuidance({
    backend: 'summary',
    platform: 'linux',
    isStoreBuild: false,
    gpuInfo: { hasGPU: true, gpuName: 'GeForce GTX 1080', computeCapability: '6.1' },
  });
  assert.equal(preTuringLinux.action, 'cpu_only');
  assert.match(preTuringLinux.message, /CPU \(Parakeet ONNX int8\)/i);
  assert.match(preTuringLinux.message, /Speaker ID and Summaries & Chat require a Turing or newer NVIDIA GPU/i);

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
  assert.equal(coldVm.badgeText, 'Not Checked');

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
