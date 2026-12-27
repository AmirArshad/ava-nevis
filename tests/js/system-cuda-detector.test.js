'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { once } = require('node:events');

const {
  CUDA_DRIVER_MIN_VERSIONS,
  NVIDIA_OFFICIAL_URLS,
  detectWindowsSystemCuda,
  discoverWindowsCudaToolkits,
  discoverWindowsCudnn9,
  evaluateWindowsSystemCudaBackends,
  isSafeAbsoluteSystemPath,
  isTrustedExternalUrl,
  probeWindowsNvidiaDriver,
  verifyRegularNonSymlinkDirectory,
  verifyRegularNonSymlinkFile,
} = require('../../src/main-process-helpers');
const { readStoreLlamaCudaMajor } = require('../../src/main-process/store-llama-cuda');
const { createGpuRuntimeService } = require('../../src/main/gpu-runtime-service');
const { resolveDistributionMode } = require('../../src/main/distribution-mode');
const { buildSummaryRuntimeEnv } = require('../../src/ai-addon/manifest-store');
const { buildParakeetChildEnv } = require('../../src/main/parakeet-runtime');
const { getDiarizationAvailability, getSummaryAvailability } = require('../../src/ai-addon-state');

function storeFixtureDetector(execFileSyncFn) {
  return (options) => detectWindowsSystemCuda({ ...options, execFileSyncFn, llamaCudaMajor: 12 });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeNonEmptyFile(filePath, content = 'MZ-test-binary-payload') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function createFakeWindowsHost(rootDir, { withNvidiaSmi = true, withRegExe = false } = {}) {
  const systemRoot = path.join(rootDir, 'Windows');
  const programFiles = path.join(rootDir, 'Program Files');
  fs.mkdirSync(path.join(systemRoot, 'System32'), { recursive: true });
  fs.mkdirSync(programFiles, { recursive: true });

  const nvidiaSmiPath = path.join(systemRoot, 'System32', 'nvidia-smi.exe');
  if (withNvidiaSmi) {
    writeNonEmptyFile(nvidiaSmiPath, 'MZ-nvidia-smi');
  }
  const regExePath = path.join(systemRoot, 'System32', 'reg.exe');
  if (withRegExe) {
    writeNonEmptyFile(regExePath, 'MZ-reg');
  }

  return {
    systemRoot,
    programFiles,
    nvidiaSmiPath,
    regExePath,
    env: {
      SystemRoot: systemRoot,
      ProgramFiles: programFiles,
    },
  };
}

function installFakeCudaToolkit(baseDir, version, major, { includeCublasLt = true, includeCudart = true } = {}) {
  const rootDir = path.join(baseDir, 'NVIDIA GPU Computing Toolkit', 'CUDA', `v${version}`);
  const binDir = path.join(rootDir, 'bin');
  writeNonEmptyFile(path.join(binDir, `cublas64_${major}.dll`), `cublas-${version}`);
  if (includeCublasLt) {
    writeNonEmptyFile(path.join(binDir, `cublasLt64_${major}.dll`), `cublasLt-${version}`);
  }
  if (includeCudart) {
    writeNonEmptyFile(path.join(binDir, `cudart64_${major}.dll`), `cudart-${version}`);
  }
  return { rootDir, binDir };
}

function installFakeCudnn9(programFilesDir, version = '9.10', cudaSubdir = '12.8', { includeOps = true } = {}) {
  const rootDir = path.join(programFilesDir, 'NVIDIA', 'CUDNN', `v${version}`);
  const binDir = cudaSubdir
    ? path.join(rootDir, 'bin', cudaSubdir)
    : path.join(rootDir, 'bin');
  writeNonEmptyFile(path.join(binDir, 'cudnn64_9.dll'), `cudnn-${version}`);
  if (includeOps) {
    writeNonEmptyFile(path.join(binDir, 'cudnn_ops64_9.dll'), `cudnn-ops-${version}`);
  }
  return { rootDir, binDir };
}

function createMockExecRunner({
  gpuName = 'NVIDIA GeForce RTX 4070',
  driverVersion = '560.94',
  maxCudaVersion = '12.6',
  regOutput = '',
  calls = [],
} = {}) {
  return (file, args, options) => {
    calls.push({ file, args, options });
    assert.equal(options.shell, false, 'subprocess invocation must disable shell');
    if (file.endsWith('nvidia-smi.exe')) {
      if (args.includes('--query-gpu=name,driver_version')) {
        return `${gpuName}, ${driverVersion}\n`;
      }
      return `| NVIDIA-SMI ${driverVersion}                 Driver Version: ${driverVersion}         CUDA Version: ${maxCudaVersion}     |\n`;
    }
    if (file.endsWith('reg.exe')) {
      return regOutput;
    }
    throw new Error(`Unexpected executable: ${file}`);
  };
}

test('Scenario 1: Clean Windows (no GPU/driver) -> recording ready, zero errors, GPU backends unavailable', (t) => {
  const root = makeTempDir('avanevis-syscuda-s1-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: false });
  const calls = [];

  const result = detectWindowsSystemCuda({
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner({ calls }),
  });

  assert.equal(calls.length, 0, 'no subprocess should run when nvidia-smi.exe is absent');
  assert.equal(result.active, true);
  assert.equal(result.overallStatus, 'cpu_only');
  assert.equal(result.driver.available, false);
  assert.equal(result.toolkits.length, 0);
  assert.equal(result.cudnn9.found, false);
  assert.deepEqual(result.dllSearchDirs, []);
  assert.deepEqual(result.llamaDllSearchDirs, []);

  assert.equal(result.backends.recording.ready, true);
  assert.equal(result.backends.speakrs.ready, false);
  assert.equal(result.backends.speakrs.code, 'NO_NVIDIA_DRIVER');
  assert.equal(result.backends.llamaCpp.ready, false);
  assert.equal(result.backends.llamaCpp.code, 'NO_NVIDIA_DRIVER');
  assert.equal(result.backends.parakeetGpu.ready, false);
  assert.equal(result.backends.parakeetGpu.code, 'NO_NVIDIA_DRIVER');
  assert.equal(result.backends.parakeetGpu.ready, false);
  assert.equal(result.backends.parakeetGpu.code, 'NO_NVIDIA_DRIVER');
});

test('pre-Turing Summaries & Chat reason names no CUDA version, whatever major the bundled runtime uses', () => {
  const driver = {
    available: true, gpuName: 'NVIDIA GeForce GTX 1080', driverVersion: '580.97', computeCapability: '6.1',
  };
  // Store builds read the major from ggml-cuda.dll, so it can be 12, 13 or unknown.
  for (const llamaCudaMajor of [12, 13, null]) {
    const { backends } = evaluateWindowsSystemCudaBackends({ driver, llamaCudaMajor });
    const llama = backends.llamaCpp;
    assert.equal(llama.status, 'unsupported_gpu', String(llamaCudaMajor));
    assert.equal(llama.code, 'UNSUPPORTED_GPU', String(llamaCudaMajor));
    assert.equal(
      llama.reason,
      'NVIDIA GeForce GTX 1080 (compute capability 6.1) is older than Turing (7.5) and is not supported.',
      String(llamaCudaMajor),
    );
    assert.doesNotMatch(llama.reason, /CUDA \d/, String(llamaCudaMajor));
    // Renderer matching for an unsupported GPU keys on "older than ... Turing".
    assert.match(llama.reason, /older than.*turing/i);
  }
});

test('Scenario 2: Driver only (no Toolkit, no cuDNN) -> Speakrs ready; llama.cpp/Parakeet GPU fail-closed; recording ready', (t) => {
  const root = makeTempDir('avanevis-syscuda-s2-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });

  const result = detectWindowsSystemCuda({
    llamaCudaMajor: 12,
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner({ driverVersion: '585.10', maxCudaVersion: '13.1' }),
  });

  assert.equal(result.overallStatus, 'partial');
  assert.equal(result.driver.available, true);
  assert.equal(result.driver.gpuName, 'NVIDIA GeForce RTX 4070');
  assert.equal(result.driver.driverVersion, '585.10');
  assert.equal(result.driver.maxCudaVersion, '13.1');

  assert.equal(result.backends.recording.ready, true);
  assert.equal(result.backends.speakrs.ready, true);
  assert.equal(result.backends.llamaCpp.ready, false);
  assert.equal(result.backends.llamaCpp.code, 'MISSING_CUDA_TOOLKIT');
  assert.match(result.backends.llamaCpp.guidance, /CUDA 12 Toolkit/i);
  assert.equal(result.backends.parakeetGpu.ready, false);
  assert.equal(result.backends.parakeetGpu.code, 'MISSING_CUDA_13_AND_CUDNN_9');
  assert.match(result.backends.parakeetGpu.guidance, /CUDA 13 Toolkit/);
  assert.deepEqual(result.dllSearchDirs, []);
  assert.deepEqual(result.llamaDllSearchDirs, []);
});

test('Scenario 3: Driver + CUDA 13 Toolkit, no cuDNN 9 -> Speakrs + llama.cpp ready; Parakeet GPU fail-closed prompting for cuDNN 9', (t) => {
  const root = makeTempDir('avanevis-syscuda-s3-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });
  const cuda13 = installFakeCudaToolkit(host.programFiles, '13.1', 13);

  const result = detectWindowsSystemCuda({
    llamaCudaMajor: 13,
    platform: 'win32',
    env: { ...host.env, CUDA_PATH_V13_1: cuda13.rootDir },
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner({ driverVersion: '585.10', maxCudaVersion: '13.1' }),
  });

  assert.equal(result.overallStatus, 'partial');
  assert.equal(result.cuda12, null);
  assert.equal(result.cuda13.version, '13.1');
  assert.equal(result.cudnn9.found, false);

  assert.equal(result.backends.recording.ready, true);
  assert.equal(result.backends.speakrs.ready, true);
  assert.equal(result.backends.llamaCpp.ready, true);
  assert.equal(result.backends.llamaCpp.cudaMajor, 13);
  assert.deepEqual(result.llamaDllSearchDirs, [cuda13.binDir]);

  assert.equal(result.backends.parakeetGpu.ready, false);
  assert.equal(result.backends.parakeetGpu.status, 'missing_cudnn');
  assert.equal(result.backends.parakeetGpu.code, 'MISSING_CUDNN_9');
  assert.match(result.backends.parakeetGpu.guidance, /cuDNN 9 for CUDA 13/i);
  assert.equal(result.backends.parakeetGpu.cudaMajor, 13);
  assert.deepEqual(result.dllSearchDirs, []);
});

test('Scenario 4: Driver + CUDA 12 Toolkit only (no CUDA 13, no cuDNN 9) -> Speakrs + llama.cpp ready; Parakeet GPU fail-closed prompting for CUDA 13 + cuDNN 9', (t) => {
  const root = makeTempDir('avanevis-syscuda-s4-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });
  const cuda12 = installFakeCudaToolkit(host.programFiles, '12.8', 12);

  const result = detectWindowsSystemCuda({
    llamaCudaMajor: 12,
    platform: 'win32',
    env: { ...host.env, CUDA_PATH_V12_8: cuda12.rootDir },
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner({ driverVersion: '585.10', maxCudaVersion: '13.1' }),
  });

  assert.equal(result.overallStatus, 'partial');
  assert.equal(result.cuda12.version, '12.8');
  assert.equal(result.cuda13, null);

  assert.equal(result.backends.recording.ready, true);
  assert.equal(result.backends.speakrs.ready, true);
  assert.equal(result.backends.llamaCpp.ready, true);
  assert.equal(result.backends.llamaCpp.cudaMajor, 12);
  assert.deepEqual(result.llamaDllSearchDirs, [cuda12.binDir]);

  // onnxruntime-gpu 1.32 is a CUDA 13 build: a CUDA 12 Toolkit never admits Parakeet GPU.
  assert.equal(result.backends.parakeetGpu.ready, false);
  assert.equal(result.backends.parakeetGpu.status, 'incompatible_cuda_major');
  assert.equal(result.backends.parakeetGpu.code, 'CUDA_13_AND_CUDNN_9_REQUIRED');
  assert.match(result.backends.parakeetGpu.guidance, /CUDA 13 Toolkit/);
  assert.match(result.backends.parakeetGpu.guidance, /cuDNN 9/i);
  assert.deepEqual(result.dllSearchDirs, []);
});

test('Scenario 5: Driver + CUDA 13 Toolkit + cuDNN 9 -> all backends ready with deterministic dllSearchDirs', (t) => {
  const root = makeTempDir('avanevis-syscuda-s5-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });
  const cuda13 = installFakeCudaToolkit(host.programFiles, '13.1', 13);
  const cudnn9 = installFakeCudnn9(host.programFiles, '9.10', '13.1');

  const result = detectWindowsSystemCuda({
    llamaCudaMajor: 13,
    platform: 'win32',
    env: { ...host.env, CUDA_PATH: cuda13.rootDir, CUDNN_PATH: cudnn9.rootDir },
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner({ driverVersion: '585.10', maxCudaVersion: '13.1' }),
  });

  assert.equal(result.overallStatus, 'ready');
  assert.equal(result.backends.recording.ready, true);
  assert.equal(result.backends.speakrs.ready, true);
  assert.equal(result.backends.llamaCpp.ready, true);
  assert.equal(result.backends.parakeetGpu.ready, true);
  assert.equal(result.backends.parakeetGpu.cudaMajor, 13);
  assert.deepEqual(result.dllSearchDirs, [cuda13.binDir, cudnn9.binDir]);
  assert.deepEqual(result.llamaDllSearchDirs, [cuda13.binDir]);
});

test('Scenario 6: Missing Toolkit -> Toolkit + cuDNN installed -> recheck-system-cuda returns updated ready status immediately without restart', async (t) => {
  const root = makeTempDir('avanevis-syscuda-s6-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDataDir = path.join(root, 'userData');
  fs.mkdirSync(userDataDir, { recursive: true });
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });
  const storeDist = resolveDistributionMode({
    isPackaged: true,
    platform: 'win32',
    env: {},
    processFlags: { windowsStore: true, mas: false },
    resourcesPath: '',
  });

  const handlers = new Map();
  let spawnCalls = 0;
  const service = createGpuRuntimeService({
    app: { getPath: () => userDataDir },
    path,
    fs,
    pythonConfig: { pythonExe: 'python.exe', backendPath: root },
    spawnTrackedPython: () => { spawnCalls += 1; throw new Error('unexpected python spawn'); },
    getBackendModuleArgs: () => [],
    appendSpawnLogBuffer: (buf, chunk) => `${buf}${chunk}`,
    sendRedactedProgress: () => {},
    flushRedactedProgress: () => {},
    getActivePythonVersion: async () => ({ output: 'Python 3.14.11', parsed: { major: 3, minor: 14, patch: 11, version: '3.14.11' } }),
    terminateProcessBestEffort: async () => {},
    assertTrustedRendererSender: () => {},
    distributionMode: storeDist,
    platform: 'win32',
    arch: 'x64',
    systemCudaEnv: () => host.env,
    detectSystemCuda: storeFixtureDetector(createMockExecRunner({ driverVersion: '585.10', maxCudaVersion: '13.1' })),
  });
  service.registerIpc({ handle: (channel, fn) => handlers.set(channel, fn) });

  // Initial check: driver only, no Toolkit
  const before = await handlers.get('check-cuda')({});
  assert.equal(before.installed, false);
  assert.equal(before.windowsCudaMode, 'system');
  assert.equal(before.systemCuda.backends.speakrs.ready, true);
  assert.equal(before.systemCuda.backends.llamaCpp.ready, false);
  assert.equal(before.systemCuda.backends.parakeetGpu.ready, false);
  assert.equal(await service.resolveCudaStatusForTranscription(), null);

  // User installs CUDA 12 (bundled llama.cpp fixture), CUDA 13 + cuDNN 9 (Parakeet GPU)
  // while AvaNevis is still running
  const cuda12 = installFakeCudaToolkit(host.programFiles, '12.8', 12);
  const cuda13 = installFakeCudaToolkit(host.programFiles, '13.1', 13);
  const cudnn9 = installFakeCudnn9(host.programFiles, '9.10', '13.1');

  // Re-check immediately refreshes without restart
  const rechecked = await handlers.get('recheck-system-cuda')({});
  assert.equal(rechecked.overallStatus, 'ready');
  assert.equal(rechecked.backends.llamaCpp.ready, true);
  assert.equal(rechecked.backends.parakeetGpu.ready, true);
  assert.deepEqual(rechecked.dllSearchDirs, [cuda13.binDir, cudnn9.binDir]);
  assert.equal(rechecked.distributionMode.isStoreBuild, true);

  // Subsequent check-cuda & transcription admission immediately reflect the refreshed state
  const after = await handlers.get('check-cuda')({});
  assert.equal(after.installed, true);
  assert.equal(after.statusCode, 'ready');
  assert.deepEqual(after.windowsSystemCudaDirs, [cuda13.binDir, cudnn9.binDir]);

  const admitted = await service.resolveCudaStatusForTranscription();
  assert.equal(admitted.installed, true);
  assert.equal(admitted.windowsCudaMode, 'system');
  assert.deepEqual(admitted.windowsSystemCudaDirs, [cuda13.binDir, cudnn9.binDir]);

  // Verify Store runtime env builders consume verified DLL dirs safely
  // The shared Windows child env never carries CUDA dirs; Parakeet GPU builds
  // its own env from the verified parakeetGpu dirs.
  const childEnv = service.buildCudaRuntimeEnv({});
  assert.equal(childEnv.AVANEVIS_WINDOWS_CUDA_REQUIRED, undefined);
  assert.equal(childEnv.AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS, undefined);
  assert.equal(childEnv.AVANEVIS_WINDOWS_CUDA_DIR, undefined);
  assert.deepEqual(await service.getSystemCudaDllDirs('parakeetGpu'), [cuda13.binDir, cudnn9.binDir]);

  const summaryEnv = buildSummaryRuntimeEnv({
    platform: 'win32',
    arch: 'x64',
    distributionMode: storeDist,
    windowsSystemCudaDirs: await service.getSystemCudaDllDirs('llamaCpp'),
    fsModule: fs,
    baseEnv: { PATH: 'C:\\Windows\\System32' },
  });
  assert.equal(summaryEnv.PATH, `${cuda12.binDir};C:\\Windows\\System32`);

  // Direct-mode Windows summary env locks down PATH (H-8): single source per
  // process, scrubbing ambient CUDA_PATH/CUDNN_PATH/HIP_PATH.
  const directSummaryEnv = buildSummaryRuntimeEnv({
    platform: 'win32',
    arch: 'x64',
    distributionMode: { distributionMode: 'direct', isStoreBuild: false, allowsRuntimeCodeDownload: true },
    windowsSystemCudaDirs: await service.getSystemCudaDllDirs('llamaCpp'),
    fsModule: fs,
    baseEnv: { Path: 'C:\\Ambient\\Evil', CUDA_PATH: 'C:\\Ambient\\CUDA', SystemRoot: 'C:\\Windows' },
  });
  assert.equal(directSummaryEnv.PATH, `${cuda12.binDir};C:\\Windows\\System32`);
  assert.equal(directSummaryEnv.CUDA_PATH, undefined);
  assert.equal(directSummaryEnv.CUDNN_PATH, undefined);
  assert.equal(directSummaryEnv.HIP_PATH, undefined);
  assert.equal(directSummaryEnv.PATH.includes('Ambient'), false);

  const parakeetEnv = buildParakeetChildEnv({
    backendPath: root,
    runtimeDir: root,
    platform: 'win32',
    windowsSystemCudaDirs: await service.getSystemCudaDllDirs('parakeetGpu'),
    baseEnv: {},
  });
  assert.equal(parakeetEnv.AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS, `${cuda13.binDir};${cudnn9.binDir}`);
  assert.equal(spawnCalls, 0);
});

test('Driver too old with CUDA 12 Toolkit installed fails closed on all GPU backends with driver upgrade guidance', (t) => {
  const root = makeTempDir('avanevis-syscuda-olddrv-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });
  installFakeCudaToolkit(host.programFiles, '12.8', 12);
  installFakeCudnn9(host.programFiles, '9.10', '12.8');

  const result = detectWindowsSystemCuda({
    llamaCudaMajor: 12,
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner({ driverVersion: '516.94', maxCudaVersion: '11.7' }),
  });

  assert.equal(result.overallStatus, 'driver_too_old');
  assert.equal(result.backends.recording.ready, true);
  assert.equal(result.backends.speakrs.ready, false);
  assert.equal(result.backends.speakrs.code, 'DRIVER_TOO_OLD');
  assert.equal(result.backends.llamaCpp.ready, false);
  assert.equal(result.backends.llamaCpp.code, 'DRIVER_TOO_OLD');
  assert.equal(result.backends.parakeetGpu.ready, false);
  assert.equal(result.backends.parakeetGpu.code, 'DRIVER_TOO_OLD');
  assert.match(result.backends.parakeetGpu.guidance, new RegExp(CUDA_DRIVER_MIN_VERSIONS.cuda13.replace('.', '\\.')));
  assert.deepEqual(result.dllSearchDirs, []);
  assert.deepEqual(result.llamaDllSearchDirs, []);
});

test('Security fail-closed: rejects relative paths, UNC paths, traversal, missing dirs, and symlinks at every level', (t) => {
  const root = makeTempDir('avanevis-syscuda-sec-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });

  // Path validator checks
  assert.equal(isSafeAbsoluteSystemPath(''), false);
  assert.equal(isSafeAbsoluteSystemPath('relative/cuda/bin'), false);
  assert.equal(isSafeAbsoluteSystemPath('.\\bin'), false);
  assert.equal(isSafeAbsoluteSystemPath('C:relative\\cuda'), false);
  assert.equal(isSafeAbsoluteSystemPath('\\Windows\\System32'), false);
  assert.equal(isSafeAbsoluteSystemPath('\\\\attacker-host\\share\\cuda'), false);
  assert.equal(isSafeAbsoluteSystemPath('//attacker-host/share/cuda'), false);
  assert.equal(isSafeAbsoluteSystemPath('C:\\Program Files\\..\\evil'), false);
  assert.equal(isSafeAbsoluteSystemPath('C:\\Program Files\\NVIDIA\\CUDA\0'), false);
  assert.equal(isSafeAbsoluteSystemPath('C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v12.8\\bin'), true);

  // Real toolkit and cuDNN targets to symlink against
  const realTarget = path.join(root, 'external-real');
  const realBin = path.join(realTarget, 'bin');
  writeNonEmptyFile(path.join(realBin, 'cublas64_12.dll'), 'real-cublas');
  writeNonEmptyFile(path.join(realBin, 'cublasLt64_12.dll'), 'real-cublasLt');
  writeNonEmptyFile(path.join(realBin, 'cudart64_12.dll'), 'real-cudart');
  writeNonEmptyFile(path.join(realBin, 'cudnn64_9.dll'), 'real-cudnn');
  writeNonEmptyFile(path.join(realBin, 'cudnn_ops64_9.dll'), 'real-cudnn-ops');

  // 1. Symlinked toolkit root
  const symlinkToolkitRoot = path.join(root, 'cuda-symlink');
  fs.symlinkSync(realTarget, symlinkToolkitRoot);

  // 2. Real toolkit root with symlinked bin dir
  const realRootWithSymlinkBin = path.join(root, 'cuda-symlink-bin');
  fs.mkdirSync(realRootWithSymlinkBin, { recursive: true });
  fs.symlinkSync(realBin, path.join(realRootWithSymlinkBin, 'bin'));

  // 3. Real toolkit root & bin dir with symlinked cublas64_12.dll
  const realRootWithSymlinkDll = path.join(root, 'cuda-symlink-dll');
  const realRootBin = path.join(realRootWithSymlinkDll, 'bin');
  fs.mkdirSync(realRootBin, { recursive: true });
  fs.symlinkSync(path.join(realBin, 'cublas64_12.dll'), path.join(realRootBin, 'cublas64_12.dll'));

  // 4. Symlinked cuDNN directory & symlinked cudnn64_9.dll
  const symlinkCudnnDir = path.join(root, 'cudnn-symlink');
  fs.symlinkSync(realTarget, symlinkCudnnDir);

  assert.equal(verifyRegularNonSymlinkDirectory(symlinkToolkitRoot, { fsModule: fs, pathModule: path }).ok, false);
  assert.equal(verifyRegularNonSymlinkFile(path.join(realRootBin, 'cublas64_12.dll'), { fsModule: fs, pathModule: path }).ok, false);

  const discovered = discoverWindowsCudaToolkits({
    platform: 'win32',
    env: {
      ...host.env,
      CUDA_PATH_V12_8: symlinkToolkitRoot,
      CUDA_PATH_V12_6: realRootWithSymlinkBin,
      CUDA_PATH_V12_4: realRootWithSymlinkDll,
      CUDA_PATH: 'relative/path/cuda',
    },
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner(),
  });
  assert.deepEqual(discovered.toolkits, []);
  assert.equal(discovered.cuda12, null);

  const cudnnDiscovered = discoverWindowsCudnn9({
    platform: 'win32',
    env: { ...host.env, CUDNN_PATH: symlinkCudnnDir },
    toolkits: [],
    fsModule: fs,
    pathModule: path,
  });
  assert.equal(cudnnDiscovered.found, false);

  // 5. Symlinked nvidia-smi.exe is rejected
  const symlinkHostRoot = makeTempDir('avanevis-syscuda-smi-');
  t.after(() => fs.rmSync(symlinkHostRoot, { recursive: true, force: true }));
  const smiHost = createFakeWindowsHost(symlinkHostRoot, { withNvidiaSmi: false });
  const fakeExe = path.join(symlinkHostRoot, 'real-smi.exe');
  writeNonEmptyFile(fakeExe, 'MZ');
  fs.symlinkSync(fakeExe, smiHost.nvidiaSmiPath);
  const probeCalls = [];
  const driverProbe = probeWindowsNvidiaDriver({
    platform: 'win32',
    env: smiHost.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner({ calls: probeCalls }),
  });
  assert.equal(driverProbe.available, false);
  assert.equal(probeCalls.length, 0);
});

test('Registry discovery finds verified CUDA Toolkit when env vars are absent and non-win32 returns clean inactive result', (t) => {
  const root = makeTempDir('avanevis-syscuda-reg-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true, withRegExe: true });
  const customCudaRoot = path.join(root, 'CustomToolkit', 'v13.1');
  const customCudaBin = path.join(customCudaRoot, 'bin');
  writeNonEmptyFile(path.join(customCudaBin, 'cublas64_13.dll'), 'reg-cublas');
  writeNonEmptyFile(path.join(customCudaBin, 'cublasLt64_13.dll'), 'reg-cublasLt');
  writeNonEmptyFile(path.join(customCudaBin, 'cudart64_13.dll'), 'reg-cudart');
  writeNonEmptyFile(path.join(customCudaBin, 'cudnn64_9.dll'), 'reg-cudnn');
  writeNonEmptyFile(path.join(customCudaBin, 'cudnn_ops64_9.dll'), 'reg-cudnn-ops');

  const regOutput = [
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\NVIDIA Corporation\\GPU Computing Toolkit\\CUDA\\v13.1',
    `    InstallDir    REG_SZ    ${customCudaRoot}`,
    '',
  ].join('\r\n');

  const detected = detectWindowsSystemCuda({
    llamaCudaMajor: 13,
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner({ regOutput, driverVersion: '585.10', maxCudaVersion: '13.1' }),
  });
  assert.equal(detected.overallStatus, 'ready');
  assert.equal(detected.cuda13.source, 'registry');
  assert.equal(detected.cuda13.version, '13.1');
  assert.deepEqual(detected.dllSearchDirs, [customCudaBin]);

  // Non-win32 returns clean inactive result without running subprocesses
  const nonWinCalls = [];
  for (const nonWinPlatform of ['linux', 'darwin']) {
    const inactive = detectWindowsSystemCuda({
      platform: nonWinPlatform,
      env: {},
      execFileSyncFn: createMockExecRunner({ calls: nonWinCalls }),
    });
    assert.equal(inactive.active, false);
    assert.equal(inactive.overallStatus, 'inactive');
    assert.equal(inactive.backends.recording.ready, true);
    assert.equal(inactive.backends.parakeetGpu.ready, false);
    assert.deepEqual(inactive.dllSearchDirs, []);
  }
  assert.equal(nonWinCalls.length, 0);

  // Official NVIDIA download URLs are allowlisted, while arbitrary NVIDIA URLs are rejected
  for (const url of Object.values(NVIDIA_OFFICIAL_URLS)) {
    assert.equal(isTrustedExternalUrl(url), true, `Expected NVIDIA URL allowlisted: ${url}`);
  }
  assert.equal(isTrustedExternalUrl('https://developer.nvidia.com/arbitrary-path'), false);
  assert.equal(isTrustedExternalUrl('https://evil.nvidia.com/cuda-downloads'), false);
  assert.equal(isTrustedExternalUrl('http://developer.nvidia.com/cuda-downloads'), false);

  // Direct evaluator smoke for inactive
  const evalInactive = evaluateWindowsSystemCudaBackends({ active: false });
  assert.equal(evalInactive.overallStatus, 'inactive');
});

test('Review hardening: trailing-slash symlink rejection, fail-closed nvidia-smi/driver checks, and companion DLL checks', (t) => {
  const root = makeTempDir('avanevis-syscuda-rev-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });

  // 1. Trailing-slash symlink rejection
  const realBin = path.join(root, 'real-bin');
  writeNonEmptyFile(path.join(realBin, 'cudnn64_9.dll'), 'cudnn');
  writeNonEmptyFile(path.join(realBin, 'cudnn_ops64_9.dll'), 'cudnn-ops');
  const symlinkDir = path.join(root, 'symlink-cudnn');
  fs.symlinkSync(realBin, symlinkDir);
  assert.equal(verifyRegularNonSymlinkDirectory(`${symlinkDir}/`, { fsModule: fs, pathModule: path }).ok, false);
  const cudnnSymlinkTrailing = discoverWindowsCudnn9({
    platform: 'win32',
    env: { ...host.env, CUDNN_PATH: `${symlinkDir}/` },
    toolkits: [],
    fsModule: fs,
    pathModule: path,
  });
  assert.equal(cudnnSymlinkTrailing.found, false);

  // 2. Single-column nvidia-smi output (e.g. "No devices were found") must fail closed
  const singleColDriver = probeWindowsNvidiaDriver({
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: () => 'No devices were found\n',
  });
  assert.equal(singleColDriver.available, false);

  // 3. Unparseable driver metadata in evaluator must fail closed instead of admitting GPU backends
  const evaluatedUnknownDriver = evaluateWindowsSystemCudaBackends({
    active: true,
    driver: { available: true, gpuName: 'Unknown', driverVersion: null, maxCudaVersion: null, maxCudaMajor: null },
    cuda12: { major: 12, minor: 8, version: '12.8', binDir: realBin },
    cudnn9: { found: true, version: '9.10', binDir: realBin, cudaMajor: 12 },
  });
  assert.equal(evaluatedUnknownDriver.backends.speakrs.ready, false);
  assert.equal(evaluatedUnknownDriver.backends.llamaCpp.ready, false);
  assert.equal(evaluatedUnknownDriver.backends.parakeetGpu.ready, false);

  // 4. Incomplete Toolkit (missing cublasLt64_12 or cudart64_12) & incomplete cuDNN 9 (missing cudnn_ops64_9) reject
  const noLt = installFakeCudaToolkit(path.join(root, 'no-lt'), '12.8', 12, { includeCublasLt: false });
  const noCudart = installFakeCudaToolkit(path.join(root, 'no-rt'), '12.8', 12, { includeCudart: false });
  const partialCudnn = installFakeCudnn9(path.join(root, 'no-ops'), '9.10', '12.8', { includeOps: false });
  assert.equal(discoverWindowsCudaToolkits({
    platform: 'win32',
    env: { ...host.env, CUDA_PATH_V12_8: noLt.rootDir },
    fsModule: fs,
    pathModule: path,
  }).cuda12, null);
  assert.equal(discoverWindowsCudaToolkits({
    platform: 'win32',
    env: { ...host.env, CUDA_PATH_V12_8: noCudart.rootDir },
    fsModule: fs,
    pathModule: path,
  }).cuda12, null);
  assert.equal(discoverWindowsCudnn9({
    platform: 'win32',
    env: { ...host.env, CUDNN_PATH: partialCudnn.rootDir },
    toolkits: [],
    fsModule: fs,
    pathModule: path,
  }).found, false);
});

test('Review hardening: Store backend gates, System32-only PATH isolation, case-insensitive Path cleanup, and stale dir re-check', async (t) => {
  const root = makeTempDir('avanevis-syscuda-gates-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDataDir = path.join(root, 'userData');
  fs.mkdirSync(userDataDir, { recursive: true });
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });
  const cuda12 = installFakeCudaToolkit(host.programFiles, '12.8', 12);
  installFakeCudaToolkit(host.programFiles, '13.1', 13);
  const cudnn9 = installFakeCudnn9(host.programFiles, '9.10', '13.1');

  const storeDist = resolveDistributionMode({
    isPackaged: true,
    platform: 'win32',
    env: {},
    processFlags: { windowsStore: true, mas: false },
    resourcesPath: '',
  });
  const directDist = resolveDistributionMode({
    isPackaged: true,
    platform: 'win32',
    env: {},
    processFlags: { windowsStore: false, mas: false },
    resourcesPath: '',
  });

  // Fail-closed buildSummaryRuntimeEnv when verified dirs missing in Store mode
  assert.throws(() => buildSummaryRuntimeEnv({
    platform: 'win32',
    arch: 'x64',
    distributionMode: storeDist,
    windowsSystemCudaDirs: [],
    fsModule: fs,
  }), /CUDA 13 Toolkit/i);

  // Store-mode buildSummaryRuntimeEnv uses strictly verified dir + SystemRoot\System32 (never ambient Path)
  const storeSummaryEnv = buildSummaryRuntimeEnv({
    platform: 'win32',
    arch: 'x64',
    distributionMode: storeDist,
    windowsSystemCudaDirs: [cuda12.binDir],
    fsModule: fs,
    baseEnv: { Path: 'C:\\Ambient\\Evil', SystemRoot: 'C:\\WinCustom' },
  });
  assert.equal(storeSummaryEnv.PATH, `${cuda12.binDir};C:\\WinCustom\\System32`);

  // Store-mode buildParakeetChildEnv enforces System32-only PATH, case-insensitive Path stripping, and Store marker
  const parakeetEmptyEnv = buildParakeetChildEnv({
    backendPath: root,
    runtimeDir: root,
    platform: 'win32',
    storeMode: true,
    windowsSystemCudaDirs: [],
    baseEnv: { Path: 'C:\\Ambient\\Evil', avanevis_windows_system_cuda_dirs: 'C:\\Stale', SystemRoot: 'C:\\Windows' },
  });
  assert.equal(parakeetEmptyEnv.Path, undefined);
  assert.equal(parakeetEmptyEnv.PATH, 'C:\\Windows\\System32');
  assert.equal(parakeetEmptyEnv.avanevis_windows_system_cuda_dirs, undefined);
  assert.equal(parakeetEmptyEnv.AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS, undefined);
  assert.equal(parakeetEmptyEnv.AVANEVIS_WINDOWS_STORE_MODE, '1');

  // Direct vs Store availability gating on win32
  const storeService = createGpuRuntimeService({
    app: { getPath: () => userDataDir },
    path,
    fs,
    pythonConfig: { pythonExe: 'python.exe', backendPath: root },
    spawnTrackedPython: () => { throw new Error('unexpected spawn'); },
    getBackendModuleArgs: () => [],
    appendSpawnLogBuffer: (buf, chunk) => `${buf}${chunk}`,
    sendRedactedProgress: () => {},
    flushRedactedProgress: () => {},
    getActivePythonVersion: async () => ({ output: 'Python 3.14.11', parsed: { major: 3, minor: 14, patch: 11, version: '3.14.11' } }),
    terminateProcessBestEffort: async () => {},
    assertTrustedRendererSender: () => {},
    distributionMode: storeDist,
    platform: 'win32',
    arch: 'x64',
    systemCudaEnv: () => host.env,
    detectSystemCuda: storeFixtureDetector(createMockExecRunner({ driverVersion: '585.10', maxCudaVersion: '13.1' })),
  });

  // Startup getSystemCudaStatus populates getCachedCudaStatus when the scan finishes
  const initialSystemCuda = await storeService.getSystemCudaStatus();
  assert.equal(initialSystemCuda.overallStatus, 'ready');
  const initialCached = storeService.getCachedCudaStatus();
  assert.equal(initialCached.windowsCudaMode, 'system');
  assert.equal(initialCached.installed, true);
  assert.equal(getDiarizationAvailability('win32', 'x64', { cudaStatus: initialCached }).supported, true);
  assert.equal(getSummaryAvailability('win32', 'x64', { cudaStatus: initialCached }).supported, true);

  // Deleting cudnn_ops64_9.dll after startup invalidates stale cache in resolveCudaStatusForTranscription & getSystemCudaDllDirs
  fs.rmSync(path.join(cudnn9.binDir, 'cudnn_ops64_9.dll'));
  assert.deepEqual(await storeService.getSystemCudaDllDirs('parakeetGpu'), []);
  assert.equal(await storeService.resolveCudaStatusForTranscription(), null);
  const degradedCached = storeService.getCachedCudaStatus();
  assert.equal(degradedCached.installed, false);
  assert.equal(getDiarizationAvailability('win32', 'x64', { cudaStatus: degradedCached }).supported, true);
  assert.equal(getSummaryAvailability('win32', 'x64', { cudaStatus: degradedCached }).supported, true);

  // Removing nvidia-smi fails closed on Speakrs and llamaCpp in Store mode while Direct mode stays unchanged
  fs.rmSync(host.nvidiaSmiPath);
  await storeService.recheckSystemCuda();
  const cpuCached = storeService.getCachedCudaStatus();
  assert.equal(getDiarizationAvailability('win32', 'x64', { cudaStatus: cpuCached }).supported, false);
  assert.equal(getSummaryAvailability('win32', 'x64', { cudaStatus: cpuCached }).supported, false);
  assert.equal(getDiarizationAvailability('win32', 'x64', { cudaStatus: { installed: false } }).supported, true);
  assert.equal(getSummaryAvailability('win32', 'x64', { cudaStatus: { installed: false } }).supported, true);

  // Direct Windows runs the system CUDA detector too (Decision C1, H-8) while
  // preserving direct cachedCudaStatus; non-Windows remains inactive.
  let directSubprocessCalls = 0;
  const directService = createGpuRuntimeService({
    app: { getPath: () => userDataDir },
    path,
    fs,
    pythonConfig: { pythonExe: 'python.exe', backendPath: root },
    spawnTrackedPython: () => { throw new Error('unexpected spawn'); },
    getBackendModuleArgs: () => [],
    appendSpawnLogBuffer: (buf, chunk) => `${buf}${chunk}`,
    sendRedactedProgress: () => {},
    flushRedactedProgress: () => {},
    getActivePythonVersion: async () => ({ output: 'Python 3.14.11', parsed: { major: 3, minor: 14, patch: 11, version: '3.14.11' } }),
    terminateProcessBestEffort: async () => {},
    assertTrustedRendererSender: () => {},
    distributionMode: directDist,
    platform: 'win32',
    arch: 'x64',
    detectSystemCuda: (opts) => detectWindowsSystemCuda({ ...opts, env: host.env }),
    execFileSyncFn: () => { directSubprocessCalls += 1; return ''; },
  });
  directService.updateCachedCudaStatus({ installed: true, statusCode: 'ok' });
  const directRecheck = await directService.recheckSystemCuda();
  assert.equal(directRecheck.overallStatus, 'cpu_only');
  assert.equal(directRecheck.active, true);
  assert.equal(directSubprocessCalls, 0);
  assert.equal(directService.getCachedCudaStatus().installed, true);

  const linuxDirectService = createGpuRuntimeService({
    app: { getPath: () => userDataDir },
    path,
    fs,
    pythonConfig: { pythonExe: 'python.exe', backendPath: root },
    spawnTrackedPython: () => { throw new Error('unexpected spawn'); },
    getBackendModuleArgs: () => [],
    appendSpawnLogBuffer: (buf, chunk) => `${buf}${chunk}`,
    sendRedactedProgress: () => {},
    flushRedactedProgress: () => {},
    getActivePythonVersion: async () => ({ output: 'Python 3.14.11', parsed: { major: 3, minor: 14, patch: 11, version: '3.14.11' } }),
    terminateProcessBestEffort: async () => {},
    assertTrustedRendererSender: () => {},
    distributionMode: directDist,
    platform: 'linux',
    arch: 'x64',
  });
  const linuxRecheck = await linuxDirectService.recheckSystemCuda();
  assert.equal(linuxRecheck.overallStatus, 'inactive');
});

test('Store selects the bundled CUDA major even when both Toolkits are installed', async (t) => {
  const root = makeTempDir('avanevis-llama-pe-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = path.join(root, 'runtimes', 'llama-cpp', 'extract');
  writeNonEmptyFile(path.join(runtime, 'llama-cli.exe'));
  writeNonEmptyFile(path.join(runtime, 'llama-server.exe'));
  const backend = path.join(runtime, 'ggml-cuda.dll');
  const driver = { available: true, driverVersion: '585.10', maxCudaMajor: 13 };
  const cuda12 = { version: '12.8', binDir: 'cuda12/bin' };
  const cuda13 = { version: '13.1', binDir: 'cuda13/bin' };

  function writePeImport(name, { delayed = false } = {}) {
    const bytes = Buffer.alloc(0x500);
    bytes.write('MZ');
    bytes.writeUInt32LE(0x80, 0x3c);
    bytes.write('PE\0\0', 0x80);
    bytes.writeUInt16LE(0x8664, 0x84);
    bytes.writeUInt16LE(1, 0x86);
    bytes.writeUInt16LE(0xf0, 0x94);
    bytes.writeUInt16LE(0x20b, 0x98);
    bytes.writeUInt32LE(16, 0x98 + 108);
    const directory = 0x98 + 112 + (delayed ? 13 : 1) * 8;
    bytes.writeUInt32LE(0x1000, directory);
    bytes.writeUInt32LE(delayed ? 64 : 40, directory + 4);
    const section = 0x98 + 0xf0;
    bytes.writeUInt32LE(0x1000, section + 12);
    bytes.writeUInt32LE(0x300, section + 16);
    bytes.writeUInt32LE(0x200, section + 20);
    if (delayed) bytes.writeUInt32LE(1, 0x200);
    bytes.writeUInt32LE(0x1080, 0x200 + (delayed ? 4 : 12));
    bytes.write(name, 0x280, 'ascii');
    fs.writeFileSync(backend, bytes);
    return bytes;
  }

  for (const [major, importName, toolkit] of [[12, 'cublas64_12.dll', cuda12], [13, 'cudart64_13.dll', cuda13]]) {
    writePeImport(importName, { delayed: major === 13 });
    const llamaCudaMajor = readStoreLlamaCudaMajor(backend);
    assert.equal(llamaCudaMajor, major);
    const both = evaluateWindowsSystemCudaBackends({ driver, cuda12, cuda13, llamaCudaMajor });
    assert.deepEqual(both.llamaDllSearchDirs, [toolkit.binDir]);
    const wrongMajor = evaluateWindowsSystemCudaBackends({
      driver, cuda12: major === 13 ? cuda12 : null, cuda13: major === 12 ? cuda13 : null, llamaCudaMajor,
    });
    assert.equal(wrongMajor.backends.llamaCpp.ready, false);
    assert.equal(wrongMajor.backends.llamaCpp.cudaMajor, major);
    assert.deepEqual(wrongMajor.llamaDllSearchDirs, []);
    assert.equal(wrongMajor.backends.speakrs.ready, true);
  }

  const worker = new Worker(path.join(__dirname, '../../src/main-process/system-cuda-worker.js'), {
    workerData: { platform: 'win32', resourcesPath: root, env: { SystemRoot: root, ProgramFiles: root } },
  });
  const [workerResult] = await once(worker, 'message');
  assert.equal(workerResult.backends.llamaCpp.cudaMajor, 13);

  const normalDirectory = 0x98 + 112 + 8;
  const delayDirectory = 0x98 + 112 + 13 * 8;
  const malformedImports = [
    ['normal table missing its terminator', (bytes) => bytes.writeUInt32LE(20, normalDirectory + 4)],
    ['short delay table after a valid normal table', (bytes) => {
      bytes.writeUInt32LE(0x1040, delayDirectory);
      bytes.writeUInt32LE(31, delayDirectory + 4);
    }],
    ['delay table missing its terminator', (bytes) => {
      bytes.writeUInt32LE(0x1040, delayDirectory);
      bytes.writeUInt32LE(32, delayDirectory + 4);
      bytes.writeUInt32LE(1, 0x240);
      bytes.writeUInt32LE(0x1080, 0x244);
    }],
    ['partially zero terminator', (bytes) => bytes.writeUInt32LE(1, 0x214)],
    ['half-present directory', (bytes) => bytes.writeUInt32LE(0x1040, delayDirectory)],
    ['truncated directory metadata', (bytes) => bytes.writeUInt16LE(0xd8, 0x94)],
    ['table crosses the file-backed section boundary', (bytes) => {
      bytes.writeUInt32LE(0x1040, delayDirectory);
      bytes.writeUInt32LE(96, delayDirectory + 4);
      bytes.writeUInt32LE(0x90, 0x98 + 0xf0 + 16);
    }],
  ];
  for (const [label, corrupt] of malformedImports) {
    const bytes = writePeImport('cublas64_12.dll');
    corrupt(bytes);
    fs.writeFileSync(backend, bytes);
    assert.equal(readStoreLlamaCudaMajor(backend), null, label);
  }
  const truncated = writePeImport('cublas64_12.dll');
  truncated.writeUInt32LE(0x1040, delayDirectory);
  truncated.writeUInt32LE(96, delayDirectory + 4);
  fs.writeFileSync(backend, truncated.subarray(0, 0x290));
  assert.equal(readStoreLlamaCudaMajor(backend), null, 'declared delay table extends past EOF');

  fs.writeFileSync(backend, 'not a PE file');
  const llamaCudaMajor = readStoreLlamaCudaMajor(backend);
  assert.equal(llamaCudaMajor, null);
  const unknown = evaluateWindowsSystemCudaBackends({ driver, cuda12, cuda13, llamaCudaMajor });
  assert.equal(unknown.backends.llamaCpp.code, 'LLAMA_CUDA_RUNTIME_UNVERIFIED');
  assert.deepEqual(unknown.llamaDllSearchDirs, []);
});

test('a failed shared Store scan invalidates prior CUDA admission and can recover', async (t) => {
  const root = makeTempDir('avanevis-syscuda-recheck-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });
  const cuda12 = installFakeCudaToolkit(host.programFiles, '12.8', 12);
  const cuda13 = installFakeCudaToolkit(host.programFiles, '13.1', 13);
  const cudnn9 = installFakeCudnn9(host.programFiles, '9.10', '13.1');
  const detect = storeFixtureDetector(createMockExecRunner({ driverVersion: '585.10', maxCudaVersion: '13.1' }));
  const scans = [];
  const service = createGpuRuntimeService({
    app: {},
    fs,
    path,
    platform: 'win32',
    arch: 'x64',
    distributionMode: { distributionMode: 'store', isStoreBuild: true },
    detectSystemCuda: () => new Promise((resolve, reject) => scans.push({ resolve, reject })),
  });
  const result = detect({ platform: 'win32', env: host.env, fsModule: fs, pathModule: path });
  assert.equal(await service.getSystemCudaStatus({ cachedOnly: true }), null);
  assert.equal(scans.length, 0);
  const startup = service.getSystemCudaStatus();
  const recheck = service.recheckSystemCuda();
  await Promise.resolve();
  assert.equal(scans.length, 1);
  assert.equal(service.getCachedCudaStatus(), null);
  scans[0].resolve(result);
  assert.equal(await startup, result);
  // The Re-check came during the first scan, so it gets one that started after it.
  await new Promise(setImmediate);
  assert.equal(scans.length, 2);
  scans[1].resolve(result);
  assert.equal((await recheck).overallStatus, result.overallStatus);
  assert.equal(await service.getSystemCudaStatus({ cachedOnly: true }), result);
  assert.equal(service.getCachedCudaStatus().installed, true);
  assert.deepEqual(await service.getSystemCudaDllDirs('llamaCpp'), [cuda12.binDir]);
  assert.deepEqual(await service.getSystemCudaDllDirs('parakeetGpu'), [cuda13.binDir, cudnn9.binDir]);

  const failed = service.recheckSystemCuda();
  const transcription = service.resolveCudaStatusForTranscription();
  await Promise.resolve();
  scans[2].reject(new Error('Probe failed'));
  await assert.rejects(failed, /Probe failed/);
  assert.equal(await transcription, null);
  assert.equal(service.getCachedCudaStatus({ allowStale: true }), null);

  const llama = service.getSystemCudaDllDirs('llamaCpp');
  const parakeet = service.getSystemCudaDllDirs('parakeetGpu');
  const admission = service.resolveCudaStatusForTranscription();
  await Promise.resolve();
  assert.equal(scans.length, 4);
  scans[3].resolve(detectWindowsSystemCuda({ platform: 'inactive' }));
  assert.deepEqual(await llama, []);
  assert.deepEqual(await parakeet, []);
  assert.equal(await admission, null);

  const retry = service.recheckSystemCuda();
  await Promise.resolve();
  assert.equal(scans.length, 5);
  scans[4].resolve(result);
  await retry;
  assert.deepEqual(await service.getSystemCudaDllDirs('llamaCpp'), [cuda12.binDir]);
});

test('probeWindowsNvidiaDriver parses both CUDA UMD Version (driver 621+) and legacy CUDA Version headers', (t) => {
  const root = makeTempDir('avanevis-syscuda-umd-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });

  const umdResult = probeWindowsNvidiaDriver({
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: (file, args) => {
      assert.ok(file.endsWith('nvidia-smi.exe'));
      if (args.includes('--query-gpu=name,driver_version')) {
        return 'NVIDIA GeForce RTX 4070, 621.47\n';
      }
      return '| NVIDIA-SMI 621.47                 KMD Version: 621.47        CUDA UMD Version: 13.5     |\n';
    },
  });
  assert.equal(umdResult.available, true);
  assert.equal(umdResult.driverVersion, '621.47');
  assert.equal(umdResult.maxCudaVersion, '13.5');
  assert.equal(umdResult.maxCudaMajor, 13);
  assert.equal(umdResult.maxCudaMinor, 5);

  const legacyResult = probeWindowsNvidiaDriver({
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: (file, args) => {
      assert.ok(file.endsWith('nvidia-smi.exe'));
      if (args.includes('--query-gpu=name,driver_version')) {
        return 'NVIDIA GeForce RTX 4070, 566.36\n';
      }
      return '| NVIDIA-SMI 566.36                 Driver Version: 566.36         CUDA Version: 12.8     |\n';
    },
  });
  assert.equal(legacyResult.available, true);
  assert.equal(legacyResult.driverVersion, '566.36');
  assert.equal(legacyResult.maxCudaVersion, '12.8');
  assert.equal(legacyResult.maxCudaMajor, 12);
  assert.equal(legacyResult.maxCudaMinor, 8);

  for (const malformedBanner of [
    '| NVIDIA-SMI 621.47                 Driver Version: 621.47         CUDA Version: N/A     |\n',
    '| NVIDIA-SMI 621.47                 Driver Version: 621.47         CUDA Version: -12.8   |\n',
    '| NVIDIA-SMI 621.47                 Driver Version: 621.47         CUDA 12.8             |\n',
    '| NVIDIA-SMI 621.47                 Driver Version: 621.47         CUDA\nVersion: 12.8  |\n',
    '| NVIDIA-SMI 621.47                 Driver Version: 621.47         CUDA Version: 0.0     |\n',
  ]) {
    const badResult = probeWindowsNvidiaDriver({
      platform: 'win32',
      env: host.env,
      fsModule: fs,
      pathModule: path,
      execFileSyncFn: (_file, args) => (
        args.includes('--query-gpu=name,driver_version')
          ? 'NVIDIA GeForce RTX 4070, 621.47\n'
          : malformedBanner
      ),
    });
    assert.equal(badResult.available, true);
    assert.equal(badResult.maxCudaVersion, null);
    assert.equal(badResult.maxCudaMajor, null);
  }
});

test('Store check-cuda reports driverTooOld without misleading missingLibraries when NVIDIA driver is too old', async (t) => {
  const root = makeTempDir('avanevis-syscuda-olddriver-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });
  const detect = storeFixtureDetector(createMockExecRunner({
    gpuName: 'NVIDIA GeForce GTX 1080',
    driverVersion: '512.15',
    maxCudaVersion: '11.6',
  }));
  const service = createGpuRuntimeService({
    app: {},
    fs,
    path,
    platform: 'win32',
    arch: 'x64',
    distributionMode: { distributionMode: 'store', isStoreBuild: true },
    detectSystemCuda: () => detect({ platform: 'win32', env: host.env, fsModule: fs, pathModule: path }),
  });

  const status = await service.checkCudaRuntimeStatus();
  assert.equal(status.installed, false);
  assert.equal(status.deviceAvailable, true);
  assert.equal(status.statusCode, 'driverTooOld');
  assert.deepEqual(status.missingLibraries, []);
  assert.match(status.error, /driver/i);
});

test('cuDNN 9 discovery prefers CUDA 13 over CUDA 12 and explicit CUDA 13 over generic CUDNN_PATH, and parses 4-part versions', (t) => {
  const root = makeTempDir('avanevis-syscuda-cudnn13-pref-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });
  const cuda13 = installFakeCudaToolkit(host.programFiles, '13.5', 13);
  installFakeCudnn9(host.programFiles, '9.28.1.4', '12.8');
  const cudnn13 = installFakeCudnn9(host.programFiles, '9.28.1.4', '13.5');

  // Also set an unversioned CUDNN_PATH (cudaMajor: null) that is probed first.
  const flatCudnn = path.join(root, 'flat-cudnn');
  fs.mkdirSync(path.join(flatCudnn, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(flatCudnn, 'bin', 'cudnn64_9.dll'), 'flat');
  fs.writeFileSync(path.join(flatCudnn, 'bin', 'cudnn_ops64_9.dll'), 'flat-ops');
  host.env.CUDNN_PATH = flatCudnn;

  const discovered = discoverWindowsCudnn9({
    platform: 'win32',
    env: host.env,
    toolkits: [cuda13],
    fsModule: fs,
    pathModule: path,
  });
  assert.equal(discovered.found, true);
  assert.equal(discovered.cudaMajor, 13);
  assert.equal(discovered.version, '9.28.1.4');
  assert.equal(discovered.binDir, cudnn13.binDir);

  const detected = detectWindowsSystemCuda({
    llamaCudaMajor: 13,
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner({ driverVersion: '585.10', maxCudaVersion: '13.5' }),
  });
  assert.equal(detected.backends.parakeetGpu.ready, true);
  assert.equal(detected.backends.parakeetGpu.cudnnVersion, '9.28.1.4');
  assert.deepEqual(detected.backends.parakeetGpu.binDirs, [cuda13.binDir, cudnn13.binDir]);

  // overallStatus reports driver_too_old when parakeetGpu driver is too old even with llamaCudaMajor null.
  const driverOld = detectWindowsSystemCuda({
    llamaCudaMajor: null,
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: createMockExecRunner({ driverVersion: '570.10', maxCudaVersion: '12.8' }),
  });
  assert.equal(driverOld.backends.parakeetGpu.status, 'driver_too_old');
  assert.equal(driverOld.overallStatus, 'driver_too_old');
});

test('probeWindowsNvidiaDriver selects Turing+ GPU on multi-GPU hosts when GPU 0 is pre-Turing', (t) => {
  const root = makeTempDir('avanevis-syscuda-multigpu-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = createFakeWindowsHost(root, { withNvidiaSmi: true });
  const cuda13 = installFakeCudaToolkit(host.programFiles, '13.5', 13);
  installFakeCudnn9(host.programFiles, '9.28.1.4', '13.5');

  const multiGpuExec = (file, args) => {
    if (args.includes('--query-gpu=name,driver_version')) {
      return 'NVIDIA GeForce GTX 1060, 585.10\nNVIDIA GeForce RTX 4070, 585.10\n';
    }
    if (args.includes('--query-gpu=compute_cap')) {
      return '6.1\n8.9\n';
    }
    return '| NVIDIA-SMI 585.10 Driver Version: 585.10 CUDA Version: 13.5 |\n';
  };

  const detected = detectWindowsSystemCuda({
    llamaCudaMajor: 13,
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: multiGpuExec,
  });
  assert.equal(detected.driver.gpuName, 'NVIDIA GeForce RTX 4070');
  assert.equal(detected.driver.computeCapability, '8.9');
  assert.equal(detected.backends.parakeetGpu.ready, true);
  assert.equal(detected.backends.llamaCpp.ready, true);
  assert.equal(detected.backends.speakrs.ready, true);
  assert.equal(detected.overallStatus, 'ready');
  assert.equal(detected.cuda13.binDir, cuda13.binDir);

  // Numeric comparison handles Blackwell compute capability 12.0 > 8.9
  const blackwellDriver = probeWindowsNvidiaDriver({
    platform: 'win32',
    env: host.env,
    fsModule: fs,
    pathModule: path,
    execFileSyncFn: (file, args) => {
      if (args.includes('--query-gpu=name,driver_version')) {
        return 'NVIDIA GeForce RTX 4070, 585.10\nNVIDIA GeForce RTX 5090, 585.10\n';
      }
      if (args.includes('--query-gpu=compute_cap')) {
        return '8.9\n12.0\n';
      }
      return '| NVIDIA-SMI 585.10 Driver Version: 585.10 CUDA Version: 13.5 |\n';
    },
  });
  assert.equal(blackwellDriver.gpuName, 'NVIDIA GeForce RTX 5090');
  assert.equal(blackwellDriver.computeCapability, '12.0');
});
