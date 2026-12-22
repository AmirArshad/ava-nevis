'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CUDA_13_MIN_COMPUTE_CAPABILITY,
  CUDA_SINGLE_MAJOR,
  GPU_CHANNELS,
  GPU_FEATURES,
  resolveAllFeatureGpuRuntimes,
  resolveFeatureGpuRuntime,
} = require('../../src/main-process/gpu-runtime-resolver');
const {
  detectWindowsSystemCuda,
  evaluateWindowsSystemCudaBackends,
} = require('../../src/main-process/system-cuda-detector');
const { readCudnnPeCudaMajor } = require('../../src/main-process/store-llama-cuda');
const { buildSummaryRuntimeEnv } = require('../../src/ai-addon/manifest-store');
const {
  buildAiAddonStatus,
  getDiarizationAvailability,
  getSummaryAvailability,
} = require('../../src/ai-addon-state');
const {
  getStatus: getParakeetStatus,
  resolveDefaultParakeetAdapterId,
} = require('../../src/main/parakeet-setup');
const { createGpuRuntimeService } = require('../../src/main/gpu-runtime-service');
const catalog = require('../../src/main/transcription-engine-catalog');
const { isTrustedExternalUrl } = require('../../src/main-process/url-and-legal-helpers');

function makePeWithImports(importNames, { delayed = false } = {}) {
  const bytes = Buffer.alloc(0x800);
  bytes.write('MZ', 0, 'latin1');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write('PE\0\0', 0x80, 'latin1');
  bytes.writeUInt16LE(0x8664, 0x84); // AMD64
  bytes.writeUInt16LE(1, 0x86); // 1 section
  bytes.writeUInt16LE(0xf0, 0x94); // OptionalHeader size
  bytes.writeUInt16LE(0x20b, 0x98); // PE32+
  bytes.writeUInt32LE(16, 0x98 + 108); // DataDirectory count

  const descriptorSize = delayed ? 32 : 20;
  const nameOffset = delayed ? 4 : 12;
  const dirIndex = delayed ? 13 : 1;
  const dirEntry = 0x98 + 112 + dirIndex * 8;
  const tableSize = (importNames.length + 1) * descriptorSize;
  bytes.writeUInt32LE(0x1000, dirEntry);
  bytes.writeUInt32LE(tableSize, dirEntry + 4);

  const section = 0x98 + 0xf0;
  bytes.writeUInt32LE(0x500, section + 8); // VirtualSize
  bytes.writeUInt32LE(0x1000, section + 12); // VirtualAddress
  bytes.writeUInt32LE(0x500, section + 16); // SizeOfRawData
  bytes.writeUInt32LE(0x200, section + 20); // PointerToRawData

  let nameCursor = 0x380;
  importNames.forEach((name, idx) => {
    const descOffset = 0x200 + idx * descriptorSize;
    if (delayed) bytes.writeUInt32LE(1, descOffset); // rvaBased attribute
    bytes.writeUInt32LE(0x1000 + (nameCursor - 0x200), descOffset + nameOffset);
    bytes.write(name, nameCursor, 'latin1');
    bytes[nameCursor + name.length] = 0;
    nameCursor += name.length + 1;
  });
  return bytes;
}

function makeWinSystemCuda(state) {
  const cuda12 = { major: 12, minor: 8, version: '12.8', binDir: 'C:\\CUDA\\v12.8\\bin' };
  const cuda13 = { major: 13, minor: 5, version: '13.5', binDir: 'C:\\CUDA\\v13.5\\bin' };
  const cudnn13 = {
    found: true,
    version: '9.28.1.4',
    binDir: 'C:\\CUDNN\\v9.28\\bin\\13.5',
    cudaMajor: 13,
    installations: [{ version: '9.28.1.4', binDir: 'C:\\CUDNN\\v9.28\\bin\\13.5', cudaMajor: 13 }],
  };
  const noCudnn = { found: false, version: null, binDir: null, dllPath: null, cudaMajor: null, installations: [] };

  const scenarios = {
    none: {
      driver: { available: false, gpuName: null, driverVersion: null, computeCapability: null, maxCudaMajor: null },
      cuda12: null, cuda13: null, cudnn9: noCudnn, llamaCudaMajor: 13,
    },
    cuda13: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', computeCapability: '8.9', maxCudaMajor: 13 },
      cuda12: null, cuda13, cudnn9: cudnn13, llamaCudaMajor: 13,
    },
    cuda13_without_cudnn: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', computeCapability: '8.9', maxCudaMajor: 13 },
      cuda12: null, cuda13, cudnn9: noCudnn, llamaCudaMajor: 13,
    },
    cuda12_only: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', computeCapability: '8.9', maxCudaMajor: 13 },
      cuda12, cuda13: null, cudnn9: noCudnn, llamaCudaMajor: 13,
    },
    driver_too_old: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '520.00', computeCapability: '8.9', maxCudaMajor: 11 },
      cuda12: null, cuda13, cudnn9: cudnn13, llamaCudaMajor: 13,
    },
    driver_cuda12_only: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '560.94', computeCapability: '8.9', maxCudaMajor: 12 },
      cuda12: null, cuda13, cudnn9: cudnn13, llamaCudaMajor: 13,
    },
    unsupported_gpu: {
      driver: { available: true, gpuName: 'GeForce GTX 1080', driverVersion: '585.10', computeCapability: '6.1', maxCudaMajor: 13 },
      cuda12: null, cuda13, cudnn9: cudnn13, llamaCudaMajor: 13,
    },
    driver_only: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', computeCapability: '8.9', maxCudaMajor: 13 },
      cuda12: null, cuda13: null, cudnn9: noCudnn, llamaCudaMajor: 13,
    },
  };
  const cfg = scenarios[state];
  const evaluated = evaluateWindowsSystemCudaBackends({ ...cfg, active: true });
  return { active: true, platform: 'win32', ...cfg, ...evaluated };
}

test('Table-driven Windows resolver matrix: {none, 13, 13 without cuDNN, 12 only, driver too old, unsupported GPU, existing managed, cold cache} x channel x feature', () => {
  assert.equal(CUDA_SINGLE_MAJOR, 13);
  assert.equal(CUDA_13_MIN_COMPUTE_CAPABILITY, 7.5);

  const cases = [
    // [state, channel, feature, existingManaged, expectedReady, expectedStatus, expectedSource, expectedAction]
    // 1. No GPU
    ['none', 'direct', 'parakeetGpu', false, false, 'no_gpu', 'none', 'cpu_only'],
    ['none', 'store', 'parakeetGpu', false, false, 'no_gpu', 'none', 'cpu_only'],
    ['none', 'direct', 'summaries', false, false, 'no_gpu', 'none', 'cpu_only'],
    ['none', 'store', 'summaries', false, false, 'no_gpu', 'none', 'cpu_only'],
    ['none', 'direct', 'diarization', false, false, 'no_gpu', 'none', 'cpu_only'],
    ['none', 'store', 'diarization', false, false, 'no_gpu', 'none', 'cpu_only'],

    // 2. Full system CUDA 13 + cuDNN 9
    // Store runs directly on system CUDA 13 (llama.cpp + onnxruntime-gpu are bundled in MSIX).
    // Direct builds bundle only CPU Parakeet and download isolated pinned CUDA 13 runtimes in app.
    ['cuda13', 'direct', 'parakeetGpu', false, false, 'download_available', 'none', 'download_in_app'],
    ['cuda13', 'store', 'parakeetGpu', false, true, 'ready', 'system_cuda_13', 'none'],
    ['cuda13', 'direct', 'summaries', false, false, 'download_available', 'none', 'download_in_app'],
    ['cuda13', 'store', 'summaries', false, true, 'ready', 'system_cuda_13', 'none'],
    ['cuda13', 'direct', 'diarization', false, true, 'ready', 'driver', 'none'],
    ['cuda13', 'store', 'diarization', false, true, 'ready', 'driver', 'none'],

    // 3. System CUDA 13 without cuDNN 9
    ['cuda13_without_cudnn', 'direct', 'parakeetGpu', false, false, 'download_available', 'none', 'download_in_app'],
    ['cuda13_without_cudnn', 'store', 'parakeetGpu', false, false, 'missing_components', 'none', 'install_nvidia_and_recheck'],
    ['cuda13_without_cudnn', 'direct', 'summaries', false, false, 'download_available', 'none', 'download_in_app'],
    ['cuda13_without_cudnn', 'store', 'summaries', false, true, 'ready', 'system_cuda_13', 'none'],
    ['cuda13_without_cudnn', 'direct', 'diarization', false, true, 'ready', 'driver', 'none'],
    ['cuda13_without_cudnn', 'store', 'diarization', false, true, 'ready', 'driver', 'none'],

    // 4. CUDA 12 only (fail closed for CUDA 13 features)
    ['cuda12_only', 'direct', 'parakeetGpu', false, false, 'incompatible_cuda_major', 'none', 'download_in_app'],
    ['cuda12_only', 'store', 'parakeetGpu', false, false, 'incompatible_cuda_major', 'none', 'install_nvidia_and_recheck'],
    ['cuda12_only', 'direct', 'summaries', false, false, 'incompatible_cuda_major', 'none', 'download_in_app'],
    ['cuda12_only', 'store', 'summaries', false, false, 'incompatible_cuda_major', 'none', 'install_nvidia_and_recheck'],
    ['cuda12_only', 'direct', 'diarization', false, true, 'ready', 'driver', 'none'],
    ['cuda12_only', 'store', 'diarization', false, true, 'ready', 'driver', 'none'],

    // 5. Driver too old for everything (< 527.41)
    ['driver_too_old', 'direct', 'parakeetGpu', false, false, 'driver_too_old', 'none', 'update_driver_and_recheck'],
    ['driver_too_old', 'store', 'parakeetGpu', false, false, 'driver_too_old', 'none', 'update_driver_and_recheck'],
    ['driver_too_old', 'direct', 'summaries', false, false, 'driver_too_old', 'none', 'update_driver_and_recheck'],
    ['driver_too_old', 'store', 'summaries', false, false, 'driver_too_old', 'none', 'update_driver_and_recheck'],
    ['driver_too_old', 'direct', 'diarization', false, false, 'driver_too_old', 'none', 'update_driver_and_recheck'],
    ['driver_too_old', 'store', 'diarization', false, false, 'driver_too_old', 'none', 'update_driver_and_recheck'],

    // 5b. Driver supports CUDA 12 only: Speakrs works, CUDA 13 features need driver update
    ['driver_cuda12_only', 'direct', 'diarization', false, true, 'ready', 'driver', 'none'],
    ['driver_cuda12_only', 'store', 'diarization', false, true, 'ready', 'driver', 'none'],
    ['driver_cuda12_only', 'direct', 'summaries', false, false, 'driver_too_old', 'none', 'update_driver_and_recheck'],
    ['driver_cuda12_only', 'store', 'parakeetGpu', false, false, 'driver_too_old', 'none', 'update_driver_and_recheck'],

    // 6. Unsupported GPU (< sm_75, pre-Turing)
    ['unsupported_gpu', 'direct', 'parakeetGpu', false, false, 'unsupported_gpu', 'none', 'cpu_only'],
    ['unsupported_gpu', 'store', 'parakeetGpu', false, false, 'unsupported_gpu', 'none', 'cpu_only'],
    ['unsupported_gpu', 'direct', 'summaries', false, false, 'unsupported_gpu', 'none', 'cpu_only'],
    ['unsupported_gpu', 'store', 'summaries', false, false, 'unsupported_gpu', 'none', 'cpu_only'],
    ['unsupported_gpu', 'direct', 'diarization', false, false, 'unsupported_gpu', 'none', 'cpu_only'],
    ['unsupported_gpu', 'store', 'diarization', false, false, 'unsupported_gpu', 'none', 'cpu_only'],

    // 7. Existing managed CUDA 13 runtime in Direct mode (single source: binDirs stays empty)
    ['driver_only', 'direct', 'parakeetGpu', true, true, 'ready', 'managed_cuda_13', 'none'],
    ['driver_only', 'direct', 'summaries', true, true, 'ready', 'managed_cuda_13', 'none'],
    ['cuda13', 'direct', 'parakeetGpu', true, true, 'ready', 'managed_cuda_13', 'none'],
    ['cuda13', 'direct', 'summaries', true, true, 'ready', 'managed_cuda_13', 'none'],
  ];

  for (const [state, channel, feature, existingManaged, expectedReady, expectedStatus, expectedSource, expectedAction] of cases) {
    const systemCuda = makeWinSystemCuda(state);
    const result = resolveFeatureGpuRuntime({
      platform: 'win32',
      arch: 'x64',
      channel,
      feature,
      systemCuda,
      existingManaged,
    });
    assert.equal(result.ready, expectedReady, `${state}/${channel}/${feature} ready`);
    assert.equal(result.status, expectedStatus, `${state}/${channel}/${feature} status`);
    assert.equal(result.source, expectedSource, `${state}/${channel}/${feature} source`);
    assert.equal(result.action, expectedAction, `${state}/${channel}/${feature} action`);
    if (expectedSource === 'system_cuda_13') {
      assert.ok(result.binDirs.length > 0, `${state}/${channel}/${feature} system source must provide binDirs`);
    } else {
      assert.deepEqual(result.binDirs, [], `${state}/${channel}/${feature} non-system source must not mix binDirs`);
    }
    for (const link of result.links) {
      assert.equal(isTrustedExternalUrl(link.url), true, `Untrusted link: ${link.url}`);
    }
    if (state === 'unsupported_gpu') {
      assert.match(result.guidance, /CPU.*int8/i);
    }
  }

  // Cold-cache (systemCuda === null) fails closed in Store mode for all features
  for (const feature of GPU_FEATURES) {
    const cold = resolveFeatureGpuRuntime({
      platform: 'win32',
      arch: 'x64',
      channel: 'store',
      feature,
      systemCuda: null,
    });
    assert.equal(cold.ready, false);
    assert.equal(cold.status, 'not_checked');
    assert.equal(cold.action, 'recheck');
  }
});

test('the Store message for Parakeet GPU names what is missing and links to it', () => {
  const links = { cuda: 'https://developer.nvidia.com/cuda-downloads', cudnn: 'https://developer.nvidia.com/cudnn-downloads' };
  const noFolder = (part) => ({ ...part, binDir: null, ...(part.installations ? { installations: [] } : {}) });
  const full = makeWinSystemCuda('cuda13');
  for (const [name, systemCuda, missing, urls] of [
    ['no cuDNN', makeWinSystemCuda('cuda13_without_cudnn'), 'cuDNN 9 (for CUDA 13)', [links.cudnn]],
    ['nothing', makeWinSystemCuda('driver_only'), 'CUDA 13 Toolkit and cuDNN 9 (for CUDA 13)', [links.cuda, links.cudnn]],
    ['no Toolkit', { ...full, cuda13: null, backends: {} }, 'CUDA 13 Toolkit', [links.cuda]],
    ['a Toolkit without its folder', { ...full, cuda13: noFolder(full.cuda13), backends: {} }, 'CUDA 13 Toolkit', [links.cuda]],
    ['cuDNN without its folder', { ...full, cudnn9: noFolder(full.cudnn9), backends: {} }, 'cuDNN 9 (for CUDA 13)', [links.cudnn]],
  ]) {
    const result = resolveFeatureGpuRuntime({ platform: 'win32', arch: 'x64', channel: 'store', feature: 'parakeetGpu', systemCuda });
    assert.deepEqual([result.ready, result.missingPiece, result.links.map((link) => link.url)], [false, missing, urls], name);
    assert.equal(result.reason, `${missing} was not detected.`, name);
  }
});

test('Table-driven Linux and macOS resolver matrix preserves Linux Speaker Identification driver-only and CUDA 13 Summaries invariants', () => {
  const linuxStates = {
    none: { statusCode: 'noDevice', deviceAvailable: false },
    ready: { statusCode: 'ready', deviceAvailable: true, gpuName: 'RTX 4070', driverVersion: '585.10.00', computeCapability: '8.9' },
    driver_cuda12: { statusCode: 'driverTooOld', deviceAvailable: true, gpuName: 'RTX 4070', driverVersion: '550.54.14', computeCapability: '8.9' },
    driver_too_old: { statusCode: 'driverTooOld', deviceAvailable: true, gpuName: 'RTX 4070', driverVersion: '515.00.00', computeCapability: '8.9' },
    unsupported_gpu: { statusCode: 'unsupportedGpu', deviceAvailable: true, gpuName: 'GTX 1080', driverVersion: '585.10.00', computeCapability: '6.1' },
  };

  // Linux Speaker ID works on CUDA 12 driver (550.54.14 >= 525.60.13) while Summaries & Parakeet GPU require 580.65.06+
  const speakrsOn550 = resolveFeatureGpuRuntime({
    platform: 'linux', arch: 'x64', channel: 'direct', feature: 'diarization', linuxGpuStatus: linuxStates.driver_cuda12,
  });
  assert.equal(speakrsOn550.ready, true);
  assert.equal(speakrsOn550.source, 'driver');

  const summariesOn550 = resolveFeatureGpuRuntime({
    platform: 'linux', arch: 'x64', channel: 'direct', feature: 'summaries', linuxGpuStatus: linuxStates.driver_cuda12,
  });
  assert.equal(summariesOn550.ready, false);
  assert.equal(summariesOn550.status, 'driver_too_old');

  // Linux unsupported GPU (< sm_75) explains CPU transcription AND Linux Speaker ID/Summaries Turing+ requirement
  for (const feature of GPU_FEATURES) {
    const res = resolveFeatureGpuRuntime({
      platform: 'linux', arch: 'x64', channel: 'direct', feature, linuxGpuStatus: linuxStates.unsupported_gpu,
    });
    assert.equal(res.ready, false);
    assert.equal(res.status, 'unsupported_gpu');
    assert.equal(res.action, 'cpu_only');
    assert.match(res.guidance, /CPU/i);
    assert.match(res.guidance, /Turing/i);
  }

  // Linux ready GPU: Direct offers download_in_app until managed runtime is installed
  const linuxAll = resolveAllFeatureGpuRuntimes({
    platform: 'linux', arch: 'x64', channel: 'direct', linuxGpuStatus: linuxStates.ready,
    managedRuntimes: { parakeetGpu: false, summaries: true },
  });
  assert.equal(linuxAll.diarization.ready, true);
  assert.equal(linuxAll.summaries.ready, true);
  assert.equal(linuxAll.summaries.source, 'managed_cuda_13');
  assert.equal(linuxAll.parakeetGpu.ready, false);
  assert.equal(linuxAll.parakeetGpu.action, 'download_in_app');

  // macOS arm64 built-in vs Intel x64 CPU-only
  for (const channel of GPU_CHANNELS) {
    for (const feature of GPU_FEATURES) {
      const arm = resolveFeatureGpuRuntime({ platform: 'darwin', arch: 'arm64', channel, feature });
      assert.equal(arm.ready, true);
      assert.equal(arm.source, 'apple_silicon');
      const intel = resolveFeatureGpuRuntime({ platform: 'darwin', arch: 'x64', channel, feature });
      assert.equal(intel.ready, false);
      assert.equal(intel.action, 'cpu_only');
    }
  }
});

test('H-8 Gap 1: Direct-mode Windows llama.cpp locks down PATH to single source and scrubs ambient CUDA vars', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-h8-gap1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const managedExtract = path.join(root, 'llama-managed', 'extract');
  const systemCudaDir = path.join(root, 'system-cuda13', 'bin');
  fs.mkdirSync(managedExtract, { recursive: true });
  fs.mkdirSync(systemCudaDir, { recursive: true });

  const directDist = { distributionMode: 'direct', isStoreBuild: false, allowsRuntimeCodeDownload: true };
  const ambientEnv = {
    Path: 'C:\\Ambient\\CUDA12\\bin;C:\\Other',
    CUDA_PATH: 'C:\\Ambient\\CUDA12',
    CUDA_PATH_V12_8: 'C:\\Ambient\\CUDA12',
    CUDNN_PATH: 'C:\\Ambient\\CUDNN',
    HIP_PATH: 'C:\\Ambient\\HIP',
    SystemRoot: 'C:\\WinTest',
  };

  // 1. Managed runtime dir present: PATH uses ONLY managed dir + System32 (never mixes systemCudaDir or ambient Path)
  const managedEnv = buildSummaryRuntimeEnv({
    platform: 'win32',
    arch: 'x64',
    distributionMode: directDist,
    runtimeDir: path.join(root, 'llama-managed'),
    windowsSystemCudaDirs: [systemCudaDir],
    fsModule: fs,
    baseEnv: ambientEnv,
  });
  assert.equal(managedEnv.PATH, `${managedExtract};C:\\WinTest\\System32`);
  assert.equal(managedEnv.PATH.includes(systemCudaDir), false);
  assert.equal(managedEnv.PATH.includes('Ambient'), false);
  assert.equal(managedEnv.CUDA_PATH, undefined);
  assert.equal(managedEnv.CUDA_PATH_V12_8, undefined);
  assert.equal(managedEnv.CUDNN_PATH, undefined);
  assert.equal(managedEnv.HIP_PATH, undefined);

  // 2. No managed dir, verified system CUDA 13 dir provided: PATH uses ONLY system dir + System32
  const systemEnv = buildSummaryRuntimeEnv({
    platform: 'win32',
    arch: 'x64',
    distributionMode: directDist,
    windowsSystemCudaDirs: [systemCudaDir],
    fsModule: fs,
    baseEnv: ambientEnv,
  });
  assert.equal(systemEnv.PATH, `${systemCudaDir};C:\\WinTest\\System32`);
  assert.equal(systemEnv.PATH.includes('Ambient'), false);

  // 3. Neither present: PATH still locked to System32 only
  const lockedFallback = buildSummaryRuntimeEnv({
    platform: 'win32',
    arch: 'x64',
    distributionMode: directDist,
    windowsSystemCudaDirs: [],
    fsModule: fs,
    baseEnv: ambientEnv,
  });
  assert.equal(lockedFallback.PATH, 'C:\\WinTest\\System32');
});

test('H-8 Gap 2: Store flat-directory cuDNN 9 PE import check rejects CUDA 12 and malformed DLLs, admits verified CUDA 13', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-h8-gap2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const systemRoot = path.join(root, 'Windows');
  const programFiles = path.join(root, 'Program Files');
  fs.mkdirSync(path.join(systemRoot, 'System32'), { recursive: true });
  fs.writeFileSync(path.join(systemRoot, 'System32', 'nvidia-smi.exe'), 'MZ-smi');

  const cuda13Bin = path.join(programFiles, 'NVIDIA GPU Computing Toolkit', 'CUDA', 'v13.5', 'bin');
  fs.mkdirSync(cuda13Bin, { recursive: true });
  fs.writeFileSync(path.join(cuda13Bin, 'cublas64_13.dll'), 'cublas13');
  fs.writeFileSync(path.join(cuda13Bin, 'cublasLt64_13.dll'), 'cublasLt13');
  fs.writeFileSync(path.join(cuda13Bin, 'cudart64_13.dll'), 'cudart13');

  const mockExec = (_file, args) => {
    if (args.includes('--query-gpu=name,driver_version')) return 'NVIDIA GeForce RTX 4070, 585.10\n';
    if (args.includes('--query-gpu=compute_cap')) return '8.9\n';
    return '| Driver Version: 585.10   CUDA Version: 13.5 |\n';
  };

  // Case A: Flat bin\ with CUDA 12 PE imports -> MUST be rejected for CUDA 13 admission
  const flat12 = path.join(root, 'cudnn-flat-12', 'bin');
  fs.mkdirSync(flat12, { recursive: true });
  fs.writeFileSync(path.join(flat12, 'cudnn64_9.dll'), makePeWithImports(['cudnn_ops64_9.dll']));
  fs.writeFileSync(path.join(flat12, 'cudnn_ops64_9.dll'), makePeWithImports(['cudart64_12.dll', 'cublas64_12.dll']));

  const pe12 = readCudnnPeCudaMajor([path.join(flat12, 'cudnn64_9.dll'), path.join(flat12, 'cudnn_ops64_9.dll')]);
  assert.equal(pe12.ok, true);
  assert.equal(pe12.cudaMajor, 12);

  const detected12 = detectWindowsSystemCuda({
    platform: 'win32',
    llamaCudaMajor: 13,
    env: { SystemRoot: systemRoot, ProgramFiles: programFiles, CUDNN_PATH: path.join(root, 'cudnn-flat-12') },
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: mockExec,
  });
  assert.equal(detected12.cudnn9.cudaMajor, 12);
  assert.equal(detected12.backends.parakeetGpu.ready, false);
  assert.equal(detected12.backends.parakeetGpu.status, 'missing_cudnn');
  assert.deepEqual(detected12.dllSearchDirs, []);

  // Case B: Flat bin\ with CUDA 13 PE imports (including delay import) -> ADMITTED
  const flat13 = path.join(root, 'cudnn-flat-13', 'bin');
  fs.mkdirSync(flat13, { recursive: true });
  fs.writeFileSync(path.join(flat13, 'cudnn64_9.dll'), makePeWithImports(['cudnn_ops64_9.dll']));
  fs.writeFileSync(path.join(flat13, 'cudnn_ops64_9.dll'), makePeWithImports(['nvrtc64_130_0.dll'], { delayed: true }));

  const detected13 = detectWindowsSystemCuda({
    platform: 'win32',
    llamaCudaMajor: 13,
    env: { SystemRoot: systemRoot, ProgramFiles: programFiles, CUDNN_PATH: path.join(root, 'cudnn-flat-13') },
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: mockExec,
  });
  assert.equal(detected13.cudnn9.cudaMajor, 13);
  assert.equal(detected13.backends.parakeetGpu.ready, true);
  assert.deepEqual(detected13.dllSearchDirs, [cuda13Bin, flat13]);

  // Case C: Flat bin\ with non-PE/malformed bytes -> cudaMajor: null -> fail-closed REJECTED
  const flatBad = path.join(root, 'cudnn-flat-bad', 'bin');
  fs.mkdirSync(flatBad, { recursive: true });
  fs.writeFileSync(path.join(flatBad, 'cudnn64_9.dll'), 'not-a-pe-file');
  fs.writeFileSync(path.join(flatBad, 'cudnn_ops64_9.dll'), 'not-a-pe-file');

  const detectedBad = detectWindowsSystemCuda({
    platform: 'win32',
    llamaCudaMajor: 13,
    env: { SystemRoot: systemRoot, ProgramFiles: programFiles, CUDNN_PATH: path.join(root, 'cudnn-flat-bad') },
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: mockExec,
  });
  assert.equal(detectedBad.cudnn9.cudaMajor, null);
  assert.equal(detectedBad.backends.parakeetGpu.ready, false);
  assert.deepEqual(detectedBad.dllSearchDirs, []);
});

test('H-8 Gap 3: Store cold-cache getCachedCudaStatus() === null fails closed in getDiarizationAvailability / getSummaryAvailability', () => {
  const storeDist = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };
  const directDist = { distributionMode: 'direct', isStoreBuild: false, allowsRuntimeCodeDownload: true };

  // Cold cache (cudaStatus: null) in Store mode MUST fail closed
  const storeDiar = getDiarizationAvailability('win32', 'x64', { cudaStatus: null, distributionMode: storeDist });
  assert.equal(storeDiar.supported, false);
  assert.match(storeDiar.reason, /Re-check/i);

  const storeSummary = getSummaryAvailability('win32', 'x64', { cudaStatus: null, distributionMode: storeDist });
  assert.equal(storeSummary.supported, false);
  assert.match(storeSummary.reason, /Re-check/i);

  // buildAiAddonStatus propagates distributionMode so passive status also fails closed on cold cache
  const status = buildAiAddonStatus({
    userDataDir: '/tmp/avanevis-cold-cache',
    platform: 'win32',
    arch: 'x64',
    manifest: {},
    cudaStatus: null,
    distributionMode: storeDist,
  });
  assert.equal(status.features.diarization.status, 'unsupported');
  assert.equal(status.features.summary.status, 'unsupported');

  // Direct mode with cudaStatus: null remains supported
  assert.equal(getDiarizationAvailability('win32', 'x64', { cudaStatus: null, distributionMode: directDist }).supported, true);
  assert.equal(getSummaryAvailability('win32', 'x64', { cudaStatus: null, distributionMode: directDist }).supported, true);
});

test('H-8 Gap 4: Store Parakeet getStatus reflects live systemCuda.backends.parakeetGpu staleness even with positive device.json', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-h8-gap4-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const userDataDir = path.join(root, 'userData');
  const resourcesPath = path.join(root, 'resources');
  const bundledRuntime = path.join(resourcesPath, 'runtimes', 'parakeet');
  fs.mkdirSync(path.join(bundledRuntime, 'onnx_asr'), { recursive: true });
  fs.mkdirSync(path.join(bundledRuntime, 'onnxruntime'), { recursive: true });
  fs.writeFileSync(path.join(bundledRuntime, 'onnx_asr', '__init__.py'), '# ok\n');
  fs.writeFileSync(path.join(bundledRuntime, 'onnxruntime', '__init__.py'), '# ok\n');

  const adapterId = 'parakeet-onnx-win-cuda-v1';
  const spec = catalog.getAdapterSpec(adapterId);
  const lock = spec.lock;
  const modelDir = path.join(userDataDir, ...catalog.modelRelativeDir(spec.artifactRevision, spec.executionPrecision).split('/'));
  const vadDir = path.join(userDataDir, 'ai-addons', 'models', 'transcription', 'parakeet', 'vad', lock.vad.revision);
  for (const file of lock.model.files) {
    const dest = path.join(modelDir, ...file.path.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.alloc(1));
  }
  for (const file of lock.vad.files) {
    const dest = path.join(vadDir, ...file.path.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.alloc(1));
  }

  // Patch lock sizes to 1 byte for fast temp fixture without writing 2.5 GB
  const testLock = {
    ...lock,
    model: { ...lock.model, files: lock.model.files.map((f) => ({ ...f, sizeBytes: 1 })) },
    vad: { ...lock.vad, files: lock.vad.files.map((f) => ({ ...f, sizeBytes: 1 })) },
  };

  // Seed positive device.json from an earlier Store run
  const deviceRecordPath = path.join(userDataDir, 'ai-addons', 'models', 'transcription', 'parakeet', 'device', adapterId, 'device.json');
  fs.mkdirSync(path.dirname(deviceRecordPath), { recursive: true });
  fs.writeFileSync(deviceRecordPath, JSON.stringify({ device: 'cuda', deviceAvailable: true, checkedAt: new Date().toISOString() }));

  const storeDist = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };
  const baseOpts = {
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    adapterId,
    lock: testLock,
    distributionMode: storeDist,
    resourcesPath,
    packaged: true,
  };

  // 1. Live systemCuda ready -> status is 'ready'
  const readyStatus = getParakeetStatus({ ...baseOpts, systemCuda: makeWinSystemCuda('cuda13') });
  assert.equal(readyStatus.status, 'ready');

  // 2. cuDNN 9 removed -> status flips to 'device-unavailable' despite positive device.json
  const staleCudnnStatus = getParakeetStatus({ ...baseOpts, systemCuda: makeWinSystemCuda('cuda13_without_cudnn') });
  assert.equal(staleCudnnStatus.status, 'device-unavailable');
  assert.equal(staleCudnnStatus.code, 'PARAKEET_GPU_UNAVAILABLE');
  assert.match(staleCudnnStatus.message, /cuDNN 9/i);

  // 3. Cold cache (systemCuda: null) -> fails closed to 'device-unavailable'
  const coldStatus = getParakeetStatus({ ...baseOpts, systemCuda: null });
  assert.equal(coldStatus.status, 'device-unavailable');
  assert.equal(coldStatus.code, 'PARAKEET_GPU_UNAVAILABLE');

  // 4. resolveDefaultParakeetAdapterId must forward options.systemCuda so stale
  // Store device.json falls back to CPU when CUDA 13/cuDNN 9 is missing or cold.
  const wrappedGetStatus = (opts) => getParakeetStatus({ ...opts, lock: opts.adapterId === adapterId ? testLock : undefined });
  assert.equal(
    resolveDefaultParakeetAdapterId({
      ...baseOpts,
      getStatus: wrappedGetStatus,
      systemCuda: makeWinSystemCuda('cuda13'),
    }),
    'parakeet-onnx-win-cuda-v1',
  );
  assert.equal(
    resolveDefaultParakeetAdapterId({
      ...baseOpts,
      getStatus: wrappedGetStatus,
      systemCuda: makeWinSystemCuda('cuda13_without_cudnn'),
    }),
    'parakeet-onnx-win-cpu-v1',
  );
  assert.equal(
    resolveDefaultParakeetAdapterId({
      ...baseOpts,
      getStatus: wrappedGetStatus,
      systemCuda: null,
    }),
    'parakeet-onnx-win-cpu-v1',
  );
});

test('H-8 hardening: Linux Store summaries fails closed; gpu-runtime-service wires resolver and catches worker errors', async () => {
  const linuxStoreSummary = resolveFeatureGpuRuntime({
    platform: 'linux',
    arch: 'x64',
    channel: 'store',
    feature: 'summaries',
    linuxGpuStatus: {
      statusCode: 'ready',
      deviceAvailable: true,
      gpuName: 'RTX 4070',
      driverVersion: '585.10.00',
      computeCapability: '8.9',
    },
  });
  assert.equal(linuxStoreSummary.ready, false);
  assert.equal(linuxStoreSummary.source, 'none');

  // Worker error degrades gracefully on checkNvidiaGpuAvailability and getSystemCudaDllDirs
  const failingService = createGpuRuntimeService({
    app: {},
    fs,
    path,
    platform: 'win32',
    arch: 'x64',
    distributionMode: { distributionMode: 'direct', isStoreBuild: false },
    detectSystemCuda: async () => { throw new Error('worker crashed'); },
  });
  const failedGpu = await failingService.checkNvidiaGpuAvailability();
  assert.equal(failedGpu.hasGPU, false);
  assert.equal(failedGpu.systemCuda, null);
  assert.match(failedGpu.probeError, /worker crashed/);
  assert.equal(failedGpu.featureRuntimes.parakeetGpu.status, 'not_checked');
  assert.deepEqual(await failingService.getSystemCudaDllDirs('parakeetGpu'), []);

  // forceRefresh after a settled probe runs a fresh probe and checkNvidiaGpuAvailability wires featureRuntimes
  let probeCount = 0;
  const refreshService = createGpuRuntimeService({
    app: {},
    fs,
    path,
    platform: 'win32',
    arch: 'x64',
    distributionMode: { distributionMode: 'direct', isStoreBuild: false },
    detectSystemCuda: async () => {
      probeCount += 1;
      return probeCount === 1 ? makeWinSystemCuda('driver_only') : makeWinSystemCuda('cuda13');
    },
  });
  const r1 = await refreshService.getSystemCudaStatus();
  const r2 = await refreshService.getSystemCudaStatus({ forceRefresh: true });
  assert.equal(probeCount, 2);
  assert.equal(r1.cuda13, null);
  assert.equal(r2.cuda13.version, '13.5');
  const gpuResult = await refreshService.checkNvidiaGpuAvailability();
  assert.equal(gpuResult.hasGPU, true);
  assert.equal(gpuResult.featureRuntimes.diarization.ready, true);
  assert.equal(gpuResult.featureRuntimes.parakeetGpu.action, 'download_in_app');
});

test('H-8 hardening: flat-directory split cuDNN 9 inspects sibling engine DLLs and rejects mixed CUDA 12/13', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-h8-cudnn-split-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const hostWin = path.join(root, 'Windows');
  const progFiles = path.join(root, 'Program Files');
  fs.mkdirSync(path.join(hostWin, 'System32'), { recursive: true });
  fs.writeFileSync(path.join(hostWin, 'System32', 'nvidia-smi.exe'), 'MZ-smi');

  const cuda13Bin = path.join(progFiles, 'NVIDIA GPU Computing Toolkit', 'CUDA', 'v13.5', 'bin');
  fs.mkdirSync(cuda13Bin, { recursive: true });
  for (const dll of ['cublas64_13.dll', 'cublasLt64_13.dll', 'cudart64_13.dll']) {
    fs.writeFileSync(path.join(cuda13Bin, dll), 'MZ-cuda13');
  }

  // Flat cuDNN 9 where cudnn64_9.dll & cudnn_ops64_9.dll only import kernel32.dll,
  // while cudnn_engines_runtime_compiled64_9.dll imports nvrtc64_130_0.dll
  const flatBin = path.join(root, 'flat-cudnn', 'bin');
  fs.mkdirSync(flatBin, { recursive: true });
  fs.writeFileSync(path.join(flatBin, 'cudnn64_9.dll'), makePeWithImports(['KERNEL32.dll']));
  fs.writeFileSync(path.join(flatBin, 'cudnn_ops64_9.dll'), makePeWithImports(['KERNEL32.dll']));
  fs.writeFileSync(path.join(flatBin, 'cudnn_engines_runtime_compiled64_9.dll'), makePeWithImports(['nvrtc64_130_0.dll']));

  const mockExec = (file, args) => {
    if (args.includes('--query-gpu=name,driver_version')) return 'NVIDIA GeForce RTX 4070, 585.10\n';
    if (args.includes('--query-gpu=compute_cap')) return '8.9\n';
    return '| NVIDIA-SMI 585.10 Driver Version: 585.10 CUDA Version: 13.5 |\n';
  };
  const env = { SystemRoot: hostWin, ProgramFiles: progFiles, CUDNN_PATH: path.join(root, 'flat-cudnn') };
  const okDetected = detectWindowsSystemCuda({
    platform: 'win32', env, fsModule: fs, pathModule: path, execFileSyncFn: mockExec, llamaCudaMajor: 13,
  });
  assert.equal(okDetected.cudnn9.cudaMajor, 13);
  assert.equal(okDetected.backends.parakeetGpu.ready, true);

  // Adding a conflicting CUDA 12 sibling DLL fails closed as ambiguous
  fs.writeFileSync(path.join(flatBin, 'cudnn_graph64_9.dll'), makePeWithImports(['cublas64_12.dll']));
  const mixedDetected = detectWindowsSystemCuda({
    platform: 'win32', env, fsModule: fs, pathModule: path, execFileSyncFn: mockExec, llamaCudaMajor: 13,
  });
  assert.equal(mixedDetected.cudnn9.cudaMajor, null);
  assert.equal(mixedDetected.backends.parakeetGpu.ready, false);
});
