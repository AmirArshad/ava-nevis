'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const { createGpuRuntimeService } = require('../../src/main/gpu-runtime-service');
const { createAiAddonIpc } = require('../../src/main/ai-addon-ipc');
const { describeAddonError, describeFitReason } = require('../../src/renderer/ai-addon-error-helpers');
const { createPythonRuntime } = require('../../src/main/python-runtime');
const { signalProcessTree } = require('../../src/main-process/quit-lifecycle-helpers');
const { getManagedLinuxCudaRuntimeTarget } = require('../../src/main-process/cuda-runtime-helpers');
const {
} = require('../../src/main-process/linux-cuda-runtime-helpers');

function withProcess({ platform = process.platform, arch = process.arch }, fn) {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'platform', { configurable: true, value: platform });
  Object.defineProperty(process, 'arch', { configurable: true, value: arch });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      Object.defineProperty(process, 'platform', platformDescriptor);
      Object.defineProperty(process, 'arch', archDescriptor);
    });
}

function createFakeProcess({ stdoutText = '', exitCode = 0, emitError = null } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {};
  queueMicrotask(() => {
    if (emitError) {
      proc.emit('error', emitError);
      return;
    }
    if (stdoutText) {
      proc.stdout.emit('data', Buffer.from(stdoutText));
    }
    proc.emit('close', exitCode);
  });
  return proc;
}

function readyProbeJson() {
  return JSON.stringify({
    deviceAvailable: true,
    runtimeLoadable: true,
    missingLibraries: [],
    runtime: 'ctranslate2',
    matchedProfile: 'cuda12',
    installedProfile: 'cuda12',
    unsupportedDetectedProfiles: [],
    supportedProfiles: ['cuda12'],
    recommendedInstallProfile: 'cuda12',
    statusCode: 'ready',
    error: '',
    deviceProbe: {
      driverVersion: '610.57.04',
      devices: [{ name: 'NVIDIA GeForce RTX 4070', driverVersion: '610.57.04', computeCapability: '8.9' }],
    },
  });
}

function makeFixtureCatalog(root) {
  const files = [
    { fileName: 'libcublas.so.12', relativePath: 'nvidia/cublas/lib/libcublas.so.12', body: 'cublas' },
    { fileName: 'libcublasLt.so.12', relativePath: 'nvidia/cublas/lib/libcublasLt.so.12', body: 'cublaslt' },
    { fileName: 'libcudnn.so.9', relativePath: 'nvidia/cudnn/lib/libcudnn.so.9', body: 'cudnn' },
  ];
  const requiredLibraries = files.map((file) => {
    const fullPath = path.join(root, ...file.relativePath.split('/'));
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, file.body);
    return {
      fileName: file.fileName,
      relativePath: file.relativePath,
      sha256: crypto.createHash('sha256').update(file.body).digest('hex'),
      sizeBytes: file.body.length,
    };
  });
  const wheelBody = Buffer.from('whl');
  return {
    architecture: 'x64',
    platform: 'linux',
    libraryRelativeDirs: ['nvidia/cublas/lib', 'nvidia/cudnn/lib'],
    wheels: [{
      id: 'fixture-cublas',
      packageName: 'nvidia-cublas-cu12',
      version: '12.9.2.10',
      fileName: 'fixture.whl',
      sha256: crypto.createHash('sha256').update(wheelBody).digest('hex'),
      sizeBytes: wheelBody.length,
      downloadUrl: 'https://files.pythonhosted.org/packages/fixture.whl',
    }],
    requiredLibraries,
    unsupportedLibraryPrefixes: ['libcublas.so.13', 'libcublaslt.so.13'],
  };
}

function wrapFsWithProcNvidia(baseFs, modelName = 'NVIDIA GeForce RTX 4090') {
  const procRoot = '/proc/driver/nvidia/gpus';
  const gpuId = '0000:01:00.0';
  const infoPath = path.join(procRoot, gpuId, 'information');
  return {
    ...baseFs,
    readdirSync(target, options) {
      if (String(target) === procRoot) {
        return [gpuId];
      }
      return baseFs.readdirSync(target, options);
    },
    readFileSync(target, encoding) {
      if (String(target) === infoPath) {
        return `Model:\t\t ${modelName}\nIRQ: 77\n`;
      }
      return baseFs.readFileSync(target, encoding);
    },
  };
}

function createLinuxGpuService(overrides = {}) {
  const userData = overrides.userData || fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-gpu-'));
  const catalog = overrides.catalog || makeFixtureCatalog(getManagedLinuxCudaRuntimeTarget(userData));
  const spawnCalls = [];
  const renamed = [];
  const removed = [];
  const realFs = overrides.fs || fs;
  const serviceFs = {
    ...realFs,
    existsSync: realFs.existsSync.bind(realFs),
    mkdirSync: realFs.mkdirSync.bind(realFs),
    lstatSync: realFs.lstatSync.bind(realFs),
    statSync: realFs.statSync.bind(realFs),
    readFileSync: realFs.readFileSync.bind(realFs),
    writeFileSync: realFs.writeFileSync.bind(realFs),
    copyFileSync: realFs.copyFileSync.bind(realFs),
    readdirSync: realFs.readdirSync.bind(realFs),
    rmSync: realFs.rmSync.bind(realFs),
    createReadStream: realFs.createReadStream.bind(realFs),
    realpathSync: realFs.realpathSync.bind(realFs),
    accessSync: realFs.accessSync.bind(realFs),
    constants: realFs.constants,
    renameSync(from, to) {
      renamed.push({ from, to });
      return realFs.renameSync(from, to);
    },
    promises: {
      ...realFs.promises,
      rm(target, options) {
        removed.push(target);
        return realFs.promises.rm(target, options);
      },
    },
  };
  const service = createGpuRuntimeService({
    app: { getPath: () => userData },
    path,
    fs: serviceFs,
    pythonConfig: { pythonExe: '/fake/python', backendPath: '/fake/backend' },
    getBackendModuleArgs: (moduleName, extra = []) => ['-m', moduleName, ...extra],
    appendSpawnLogBuffer: (buffer, data) => `${buffer}${data}`,
    getActivePythonVersion: async () => ({
      output: 'Python 3.14.11',
      parsed: { version: '3.14.11', major: 3, minor: 14 },
    }),
    terminateProcessBestEffort: () => {},
    assertTrustedRendererSender: () => {},
    enqueueGpuResourceAction: async (action) => action(),
    isLinuxCudaProfileEnabled: () => true,
    getLinuxCudaCatalog: () => catalog,
    execFileSyncFn: overrides.execFileSyncFn || (() => {
      throw new Error('nvidia-smi should not be required when /proc NVIDIA is visible');
    }),
    ...overrides,
    app: (overrides.app) || { getPath: () => userData },
    fs: serviceFs,
    getLinuxCudaCatalog: overrides.getLinuxCudaCatalog || (() => catalog),
    spawnTrackedPython: (args, options) => {
      spawnCalls.push({ args, env: options && options.env, options });
      if (typeof overrides.spawnTrackedPython === 'function') {
        return overrides.spawnTrackedPython(args, options);
      }
      return createFakeProcess({ stdoutText: readyProbeJson(), exitCode: 0 });
    },
  });
  return { service, userData, catalog, spawnCalls, renamed, removed, cleanup() {
    fs.rmSync(userData, { recursive: true, force: true });
  } };
}

test('Linux CUDA stays unsupported when the profile is disabled by default', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, spawnCalls, cleanup } = createLinuxGpuService({ isLinuxCudaProfileEnabled: () => false });
    try {
      const status = await service.checkCudaRuntimeStatus();
      assert.equal(status.statusCode, 'unsupportedPlatform');
      assert.equal(spawnCalls.length, 0);
    } finally {
      cleanup();
    }
  });
});

test('Linux transcription stays CPU when the managed CUDA runtime is not installed', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, userData, spawnCalls, cleanup } = createLinuxGpuService();
    try {
      fs.rmSync(getManagedLinuxCudaRuntimeTarget(userData), { recursive: true, force: true });
      const status = await service.resolveCudaStatusForTranscription();
      assert.equal(status, null);
      assert.equal(spawnCalls.length, 0);
    } finally {
      cleanup();
    }
  });
});

test('Linux transcription probes CUDA when a managed runtime tree exists', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, spawnCalls, cleanup } = createLinuxGpuService();
    try {
      const status = await service.resolveCudaStatusForTranscription();
      assert.equal(status.statusCode, 'ready');
      assert.ok(spawnCalls.length > 0);
    } finally {
      cleanup();
    }
  });
});

// Packaged CachyOS x86_64 + RTX 4070 evidence (2026-09-03): a native tray quit
// issued while an in-queue CUDA probe was live reaped the probe, the delayed
// `nvidia-smi` wrapper, and the wrapper's `sleep` grandchild. That only holds
// because the probe child owns its own POSIX process group and quit signals the
// group rather than the direct child. Spawning it with `detached: false`, or
// terminating with a plain `proc.kill()`, would silently orphan `nvidia-smi`
// descendants while every existing behavioral test still passed.
test('Linux CUDA probe owns a process group so quit reaches nvidia-smi descendants', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, spawnCalls, cleanup } = createLinuxGpuService();
    try {
      await service.resolveCudaStatusForTranscription();
      const probeCall = spawnCalls.find((call) => call.args.includes('transcription.cuda_probe'));
      assert.ok(probeCall, 'expected a cuda_probe spawn');
      assert.notEqual(
        probeCall.options && probeCall.options.detached,
        false,
        'the CUDA probe must not opt out of its POSIX process group',
      );

      // Those exact options must still produce a group-owning child.
      const spawned = [];
      const pythonRuntime = createPythonRuntime({
        app: { isPackaged: false, getPath: () => os.tmpdir() },
        spawn: (exe, args, options) => {
          spawned.push({ exe, args, options });
          const proc = new EventEmitter();
          proc.pid = 4242;
          return proc;
        },
        path,
        fs,
        dirname: path.join(__dirname, '..', '..', 'src'),
      });
      const child = pythonRuntime.spawnTrackedPython(probeCall.args, probeCall.options || {});
      assert.equal(spawned[0].options.detached, true, 'probe child must be spawned detached');
      assert.equal(child.avanevisProcessGroup, true);

      // ...and quit must signal that whole group, which is what reaped the
      // wrapper and its `sleep` descendant in the packaged run.
      const signals = [];
      child.kill = () => {
        throw new Error('quit must not fall back to a direct-child signal for a group owner');
      };
      signalProcessTree(child, 'SIGTERM', (pid, signal) => signals.push({ pid, signal }));
      assert.deepEqual(signals, [{ pid: -4242, signal: 'SIGTERM' }]);
    } finally {
      cleanup();
    }
  });
});

test('Linux arm64 is rejected even when the CUDA profile is enabled', async () => {
  await withProcess({ platform: 'linux', arch: 'arm64' }, async () => {
    const { service, spawnCalls, cleanup } = createLinuxGpuService();
    try {
      const status = await service.checkCudaRuntimeStatus();
      assert.equal(status.statusCode, 'unsupportedPlatform');
      assert.equal(spawnCalls.length, 0);
    } finally {
      cleanup();
    }
  });
});

test('Linux CUDA probe reports ready after integrity and a successful child', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const previousLibraryPath = process.env.LD_LIBRARY_PATH;
    process.env.LD_LIBRARY_PATH = '/tmp/hostile:/lib';
    const { service, spawnCalls, cleanup } = createLinuxGpuService();
    try {
      const status = await service.checkCudaRuntimeStatus();
      assert.equal(status.statusCode, 'ready');
      assert.equal(status.installed, true);
      assert.equal(spawnCalls[0].args.includes('--validate-ctranslate2-cuda'), false);
      assert.equal(spawnCalls[0].args[spawnCalls[0].args.indexOf('--device-check') + 1], 'nvidia-smi');
      assert.ok(spawnCalls[0].args.includes('--library-search-dirs-json'));
      assert.equal(String(spawnCalls[0].env && spawnCalls[0].env.LD_LIBRARY_PATH || '').includes('/tmp/hostile'), false);
    } finally {
      if (previousLibraryPath === undefined) {
        delete process.env.LD_LIBRARY_PATH;
      } else {
        process.env.LD_LIBRARY_PATH = previousLibraryPath;
      }
      cleanup();
    }
  });
});

test('Linux CUDA probe surfaces non-ready integrity statuses without spawning', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const cases = [
      ['missingLibraries', { ok: false, statusCode: 'missingLibraries', missingLibraries: ['libcublas.so.12'], error: 'missing' }],
      ['runtimeIntegrityFailed', { ok: false, statusCode: 'runtimeIntegrityFailed', missingLibraries: [], error: 'hash mismatch' }],
    ];
    for (const [statusCode, integrity] of cases) {
      const { service, spawnCalls, cleanup } = createLinuxGpuService({
        verifyLinuxCudaIntegrity: async () => integrity,
      });
      try {
        const status = await service.checkCudaRuntimeStatus();
        assert.equal(status.statusCode, statusCode);
        assert.equal(status.installed, false);
        assert.equal(spawnCalls.length, 0);
      } finally {
        cleanup();
      }
    }
  });
});

test('Linux CUDA probe preserves backend status codes from valid JSON', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    for (const statusCode of ['deviceUnavailable', 'unsupportedRuntimeMajor', 'runtimeUnavailable', 'probeError']) {
      const payload = {
        deviceAvailable: statusCode !== 'deviceUnavailable' && statusCode !== 'probeError',
        runtimeLoadable: false,
        missingLibraries: [],
        runtime: 'ctranslate2',
        matchedProfile: '',
        installedProfile: statusCode === 'unsupportedRuntimeMajor' ? 'cuda13' : '',
        unsupportedDetectedProfiles: statusCode === 'unsupportedRuntimeMajor' ? ['cuda13'] : [],
        supportedProfiles: ['cuda12'],
        recommendedInstallProfile: 'cuda12',
        statusCode,
        error: statusCode,
      };
      const { service, cleanup } = createLinuxGpuService({
        spawnTrackedPython: () => createFakeProcess({ stdoutText: JSON.stringify(payload), exitCode: 0 }),
      });
      try {
        const status = await service.checkCudaRuntimeStatus();
        assert.equal(status.statusCode, statusCode, statusCode);
        assert.equal(status.installed, false);
      } finally {
        cleanup();
      }
    }
  });
});

test('Linux CUDA probe treats a nonzero child exit as probeError', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, cleanup } = createLinuxGpuService({
      spawnTrackedPython: () => createFakeProcess({ stdoutText: readyProbeJson(), exitCode: 1 }),
    });
    try {
      const status = await service.checkCudaRuntimeStatus();
      assert.equal(status.statusCode, 'probeError');
      assert.match(status.error, /exited with code 1/);
    } finally {
      cleanup();
    }
  });
});

test('Linux CUDA probe treats non-JSON text as probeError', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, cleanup } = createLinuxGpuService({
      spawnTrackedPython: () => createFakeProcess({ stdoutText: 'deviceAvailable:True\nruntimeLoadable:True', exitCode: 0 }),
    });
    try {
      const status = await service.checkCudaRuntimeStatus();
      assert.equal(status.statusCode, 'probeError');
      assert.equal(status.installed, false);
    } finally {
      cleanup();
    }
  });
});

test('Linux CUDA probe rejects ready JSON that is missing device/runtime invariants', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, cleanup } = createLinuxGpuService({
      spawnTrackedPython: () => createFakeProcess({
        stdoutText: JSON.stringify({ statusCode: 'ready' }),
        exitCode: 0,
      }),
    });
    try {
      const status = await service.checkCudaRuntimeStatus();
      assert.equal(status.statusCode, 'probeError');
      assert.equal(status.installed, false);
    } finally {
      cleanup();
    }
  });
});

test('Linux CUDA hash mismatch fails closed before the probe child', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, catalog, spawnCalls, userData, cleanup } = createLinuxGpuService();
    try {
      const libraryPath = path.join(getManagedLinuxCudaRuntimeTarget(userData), catalog.requiredLibraries[0].relativePath);
      const original = fs.readFileSync(libraryPath);
      fs.writeFileSync(libraryPath, Buffer.alloc(original.length, 0x41));
      const status = await service.checkCudaRuntimeStatus();
      assert.equal(status.statusCode, 'runtimeIntegrityFailed');
      assert.match(status.error, /hash mismatch/);
      assert.equal(spawnCalls.length, 0);
    } finally {
      cleanup();
    }
  });
});

test('Linux CUDA symlink library escape is not treated as ready', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, catalog, spawnCalls, userData, cleanup } = createLinuxGpuService();
    try {
      const libraryPath = path.join(getManagedLinuxCudaRuntimeTarget(userData), catalog.requiredLibraries[0].relativePath);
      const outside = path.join(os.tmpdir(), `avanevis-linux-cuda-escape-${process.pid}`);
      fs.writeFileSync(outside, 'outside');
      fs.rmSync(libraryPath);
      fs.symlinkSync(outside, libraryPath);
      const status = await service.checkCudaRuntimeStatus();
      assert.notEqual(status.statusCode, 'ready');
      assert.equal(status.installed, false);
      assert.equal(spawnCalls.length, 0);
      fs.rmSync(outside, { force: true });
    } finally {
      cleanup();
    }
  });
});

test('Linux CUDA uninstall tombstones the active path then deletes only the tombstone', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, userData, renamed, removed, cleanup } = createLinuxGpuService();
    try {
      const handlers = {};
      service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
      const active = getManagedLinuxCudaRuntimeTarget(userData);
      assert.equal(fs.existsSync(active), true);
      const result = await handlers['uninstall-gpu']({ sender: {} });
      assert.equal(result.success, true);
      assert.equal(renamed.length, 1);
      assert.equal(renamed[0].from, active);
      assert.match(renamed[0].to, /\.tombstone-/);
      assert.deepEqual(removed, [renamed[0].to]);
      assert.equal(fs.existsSync(active), false);
    } finally {
      cleanup();
    }
  });
});

test('Linux CUDA uninstall rejects quit before touching the active runtime', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, userData, renamed, removed, cleanup } = createLinuxGpuService({
      isQuitCommitted: () => true,
    });
    try {
      const handlers = {};
      service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
      await assert.rejects(
        handlers['uninstall-gpu']({ sender: {} }),
        (error) => error && error.code === 'QUIT_IN_PROGRESS',
      );
      assert.equal(renamed.length, 0);
      assert.equal(removed.length, 0);
      assert.equal(fs.existsSync(getManagedLinuxCudaRuntimeTarget(userData)), true);
    } finally {
      cleanup();
    }
  });
});

test('Linux CUDA status reports managedRuntimePresent separately from readiness', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, catalog, userData, cleanup } = createLinuxGpuService();
    try {
      const ready = await service.checkCudaRuntimeStatus();
      assert.equal(ready.installed, true);
      assert.equal(ready.managedRuntimePresent, true);

      const libraryPath = path.join(getManagedLinuxCudaRuntimeTarget(userData), catalog.requiredLibraries[0].relativePath);
      const original = fs.readFileSync(libraryPath);
      fs.writeFileSync(libraryPath, Buffer.alloc(original.length, 0x41));
      const broken = await service.checkCudaRuntimeStatus();
      assert.equal(broken.installed, false);
      assert.equal(broken.statusCode, 'runtimeIntegrityFailed');
      assert.equal(broken.managedRuntimePresent, true);

      fs.rmSync(getManagedLinuxCudaRuntimeTarget(userData), { recursive: true, force: true });
      const missing = await service.checkCudaRuntimeStatus();
      assert.equal(missing.installed, false);
      assert.equal(missing.managedRuntimePresent, false);
    } finally {
      cleanup();
    }
  });
});

test('Linux check-gpu uses /proc NVIDIA when nvidia-smi is missing, and install/ensure are retired', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-gpu-proc-'));
    const procFs = wrapFsWithProcNvidia(fs, 'NVIDIA GeForce RTX 3060');
    const { service, spawnCalls, cleanup } = createLinuxGpuService({
      userData,
      fs: procFs,
      probeLinuxSummaryCuda: async () => ({ statusCode: 'probeError', error: 'nvidia-smi was not found.', driverMissing: true }),
    });
    try {
      fs.rmSync(getManagedLinuxCudaRuntimeTarget(userData), { recursive: true, force: true });
      const gpuInfo = await service.checkNvidiaGpuAvailability();
      assert.equal(gpuInfo.hasGPU, true);
      assert.match(gpuInfo.gpuName, /RTX 3060/);
      // The name says nothing about the driver.
      assert.equal(gpuInfo.probeError, 'nvidia-smi was not found.');
      assert.equal(spawnCalls.some((call) => call.args.some((item) => String(item).includes('nvidia-smi'))), false);

      // H-7: AvaNevis installs no CUDA runtime on Linux; both channels reject
      // without spawning or touching userData.
      const handlers = {};
      service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
      for (const channel of ['install-gpu', 'ensure-compatible-gpu-runtime']) {
        await assert.rejects(
          handlers[channel]({ sender: {} }, { mode: 'install' }),
          (error) => error.code === 'unsupportedPlatform' && /no longer installs a CUDA runtime/.test(error.message),
        );
      }
      assert.equal(spawnCalls.length, 0);
      assert.equal(fs.existsSync(path.join(userData, 'ai-addons', 'cuda', 'wheelhouse')), false);
    } finally {
      cleanup();
    }
  });
});

test('Linux CPU children clear ambient LD_LIBRARY_PATH when no managed runtime exists', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, userData, cleanup } = createLinuxGpuService();
    try {
      fs.rmSync(getManagedLinuxCudaRuntimeTarget(userData), { recursive: true, force: true });
      const env = service.buildCudaRuntimeEnv({ LD_LIBRARY_PATH: '/tmp/hostile:/lib', OTHER: 'keep' });
      assert.equal(env.LD_LIBRARY_PATH, undefined);
      assert.equal(env.OTHER, 'keep');
    } finally {
      cleanup();
    }
  });
});

test('Linux arm64 children clear ambient LD_LIBRARY_PATH', async () => {
  await withProcess({ platform: 'linux', arch: 'arm64' }, async () => {
    const { service, cleanup } = createLinuxGpuService();
    try {
      const env = service.buildCudaRuntimeEnv({ LD_LIBRARY_PATH: '/tmp/hostile:/lib' });
      assert.equal(env.LD_LIBRARY_PATH, undefined);
    } finally {
      cleanup();
    }
  });
});

test('Linux live CUDA probes reuse unchanged library hashes within the process', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    let hashCalls = 0;
    const { service, cleanup } = createLinuxGpuService({
      verifyLinuxCudaIntegrity: async (args) => {
        hashCalls += 1;
        const { verifyLinuxCudaRuntimeIntegrity } = require('../../src/main-process/linux-cuda-runtime-helpers');
        return verifyLinuxCudaRuntimeIntegrity(args);
      },
    });
    try {
      const first = await service.checkCudaRuntimeStatus();
      const second = await service.checkCudaRuntimeStatus();
      assert.equal(first.statusCode, 'ready');
      assert.equal(second.statusCode, 'ready');
      assert.equal(hashCalls, 1);
    } finally {
      cleanup();
    }
  });
});

test('Linux live CUDA cache still rejects an extra loader library after hashes are memoized', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    let hashCalls = 0;
    const { service, userData, catalog, spawnCalls, cleanup } = createLinuxGpuService({
      verifyLinuxCudaIntegrity: async (args) => {
        hashCalls += 1;
        const { verifyLinuxCudaRuntimeIntegrity } = require('../../src/main-process/linux-cuda-runtime-helpers');
        return verifyLinuxCudaRuntimeIntegrity(args);
      },
    });
    try {
      const first = await service.checkCudaRuntimeStatus();
      assert.equal(first.statusCode, 'ready');
      assert.equal(hashCalls, 1);
      const probeCount = () => spawnCalls.filter((call) => call.args.includes('transcription.cuda_probe')).length;
      assert.equal(probeCount(), 1);

      const extraLibrary = path.join(
        getManagedLinuxCudaRuntimeTarget(userData),
        'nvidia',
        'cublas',
        'lib',
        'libcuda.so.1',
      );
      fs.writeFileSync(extraLibrary, 'inert');

      const { verifyLinuxCudaRuntimeIntegrity } = require('../../src/main-process/linux-cuda-runtime-helpers');
      const fullCheck = await verifyLinuxCudaRuntimeIntegrity({
        managedRoot: getManagedLinuxCudaRuntimeTarget(userData),
        catalog,
        fsModule: fs,
      });
      assert.equal(fullCheck.statusCode, 'runtimeIntegrityFailed');
      assert.match(fullCheck.error, /libcuda\.so\.1/);

      const cached = await service.checkCudaRuntimeStatus();
      assert.equal(cached.statusCode, 'runtimeIntegrityFailed');
      assert.match(cached.error, /libcuda\.so\.1/);
      assert.equal(hashCalls, 1, 'directory scan must fail before reusing cached hashes or hashing again');
      assert.equal(probeCount(), 1, 'an extra loader library must not start another CUDA probe');
    } finally {
      cleanup();
    }
  });
});

test('Linux Summaries & Chat CUDA 13 gate is separate from the managed CUDA 12 runtime and cached', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const probes = [];
    const ready = {
      feature: 'summary', profile: 'cuda13', statusCode: 'ready', installed: true, deviceAvailable: true,
      runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda13',
    };
    const { service, userData, spawnCalls, cleanup } = createLinuxGpuService({
      probeLinuxSummaryCuda: async (options) => {
        probes.push(options);
        return ready;
      },
    });
    try {
      // No managed CUDA 12 tree at all: the CUDA 13 summary gate still runs and admits.
      fs.rmSync(getManagedLinuxCudaRuntimeTarget(userData), { recursive: true, force: true });
      assert.equal(service.getCachedSummaryCudaStatus(), null);
      const register = (proc) => proc;
      const controller = new AbortController();
      const status = await service.resolveSummaryCudaStatus({ registerProcess: register, cancelSignal: controller.signal });
      assert.equal(status.statusCode, 'ready');
      assert.equal(status.matchedProfile, 'cuda13');
      assert.equal(probes.length, 1);
      assert.equal(probes[0].registerProcess, register);
      assert.equal(probes[0].cancelSignal, controller.signal);
      assert.equal(spawnCalls.length, 0, 'the CUDA 13 summary gate never runs the managed CUDA 12 probe');
      assert.equal(service.getCachedSummaryCudaStatus().statusCode, 'ready');
      // Speaker ID's cached managed CUDA 12 status is untouched.
      assert.equal(service.getCachedCudaStatus(), null);
      assert.equal(await service.resolveCudaStatusForTranscription(), null);
    } finally {
      cleanup();
    }
  });
  // Transient nvidia-smi probeError must never stick in the cache (even allowStale).
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, cleanup } = createLinuxGpuService({
      probeLinuxSummaryCuda: async () => ({
        feature: 'summary', profile: 'cuda13', statusCode: 'probeError', installed: false,
        deviceAvailable: false, runtimeLoadable: false, missingLibraries: [], error: 'nvidia-smi timed out.',
      }),
    });
    try {
      const transient = await service.resolveSummaryCudaStatus();
      assert.equal(transient.statusCode, 'probeError');
      assert.equal(service.getCachedSummaryCudaStatus(), null);
      assert.equal(service.getCachedSummaryCudaStatus({ allowStale: true }), null);
    } finally {
      cleanup();
    }
  });
  for (const [platform, arch] of [['linux', 'arm64'], ['win32', 'x64'], ['darwin', 'arm64']]) {
    await withProcess({ platform, arch }, async () => {
      let probed = false;
      const { service, cleanup } = createLinuxGpuService({ probeLinuxSummaryCuda: async () => { probed = true; return {}; } });
      try {
        assert.equal(await service.resolveSummaryCudaStatus(), null, `${platform}-${arch}`);
        assert.equal(probed, false);
      } finally {
        cleanup();
      }
    });
  }
});

const NO_DRIVER = Object.freeze({
  feature: 'summary', profile: 'cuda13', statusCode: 'probeError', installed: false, deviceAvailable: false,
  runtimeLoadable: false, missingLibraries: [], error: 'nvidia-smi was not found. Install the NVIDIA driver.', driverMissing: true,
});
const TIMED_OUT = Object.freeze({ ...NO_DRIVER, error: 'nvidia-smi timed out.', driverMissing: undefined });
const DRIVER_READY = Object.freeze({
  feature: 'summary', profile: 'cuda13', statusCode: 'ready', installed: true, deviceAvailable: true,
  runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda13', gpuName: 'RTX 4070', driverVersion: '620.85.02', computeCapability: '8.9', error: null,
});

test('a missing NVIDIA driver is kept as an answer until the next check, any other failed check is forgotten', async (t) => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    let answer = NO_DRIVER;
    const { service, cleanup } = createLinuxGpuService({ probeLinuxSummaryCuda: async () => answer });
    t.after(cleanup);
    const handlers = {};
    service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

    await service.resolveSummaryCudaStatus();
    assert.equal(service.getCachedSummaryCudaStatus()?.driverMissing, true);

    answer = TIMED_OUT;
    await service.resolveSummaryCudaStatus();
    assert.equal(service.getCachedSummaryCudaStatus({ allowStale: true }), null, 'a timeout is not kept, and the older answer is gone');

    // "Check again" in Settings asks afresh: a driver installed since then is noticed.
    answer = NO_DRIVER;
    await handlers['check-gpu']({});
    assert.equal(service.getCachedSummaryCudaStatus()?.driverMissing, true);
    answer = DRIVER_READY;
    assert.equal((await handlers['check-gpu']({})).hasGPU, true);
    assert.equal(service.getCachedSummaryCudaStatus()?.statusCode, 'ready');
  });
});

test('without the NVIDIA driver the page stops asking and says why, and a driver installed later is noticed', async (t) => {
  // The sentences of the page go by the navigator, which on a Mac would name the Mac's own GPU.
  const hostNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Linux x86_64' } });
  t.after(() => Object.defineProperty(globalThis, 'navigator', hostNavigator));
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    let answer = NO_DRIVER;
    let probes = 0;
    const { service, userData, cleanup } = createLinuxGpuService({
      probeLinuxSummaryCuda: async () => { probes += 1; return answer; },
    });
    t.after(cleanup);
    fs.rmSync(getManagedLinuxCudaRuntimeTarget(userData), { recursive: true, force: true });
    const handlers = {};
    createAiAddonIpc({
      app: { getPath: () => userData },
      path,
      fs,
      pythonConfig: {},
      sendToRenderer: () => {},
      assertTrustedRendererSender: () => {},
      terminateProcessBestEffort: () => {},
      getCachedCudaStatus: () => null,
      getCachedSummaryCudaStatus: service.getCachedSummaryCudaStatus,
      resolveCudaStatusForTranscription: service.resolveCudaStatusForTranscription,
      resolveSummaryCudaStatus: service.resolveSummaryCudaStatus,
      getSummaryDeviceMemory: async () => ({ totalBytes: null, availableBytes: null }),
      getResidentSummaryModelState: () => ({ status: 'unloaded' }),
    }).registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
    const read = (options) => handlers['get-ai-addon-status']({}, options);

    // The page's own loop, with a timer that the test runs.
    const timers = [];
    const page = vm.createContext({ setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {} });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../src/renderer/summary-model-library.js'), 'utf8'), page);
    let shown = null;
    let refreshed = null;
    page.refreshAiAddonSettings = () => {
      refreshed = read().then((status) => { shown = status; page.syncSummaryRuntimeCheckingPoll(status); });
      return refreshed;
    };
    const fits = () => shown.summaryLibrary.models.map((model) => model.fit);
    await page.refreshAiAddonSettings();
    assert.ok(fits().some((fit) => fit.status === 'runtime_checking'), 'the first status has no answer yet');
    let rounds = 0;
    while (timers.length > 0) {
      rounds += 1;
      timers.shift()();
      await refreshed;
      await new Promise(setImmediate);
    }
    assert.ok(rounds <= 2, `the page asked ${rounds} more times`);
    assert.equal(probes, 1);
    assert.equal(fits().some((fit) => fit.status === 'runtime_checking'), false);
    const needed = fits().filter((fit) => fit.status === 'runtime_needed');
    assert.ok(needed.length > 0);
    for (const fit of needed) {
      assert.equal(describeFitReason('Gemma 4 12B', fit),
        'Gemma 4 12B needs an NVIDIA GPU (GTX 16 or RTX 20 series, or newer) and a current NVIDIA driver.');
    }
    assert.equal(describeAddonError(shown.features.diarization.availability.reason, { feature: 'diarization' }).message,
      'Speaker Identification needs an NVIDIA GPU (GTX 16 or RTX 20 series, or newer) and a current NVIDIA driver.');

    // "Check this device" asks afresh.
    answer = DRIVER_READY;
    const checked = await read({ checkDevice: true });
    assert.equal(checked.features.summary.availability.supported, true);

    // Without any button, a later status asks again when the kept answer is old, and shows no "Checking" for it.
    answer = NO_DRIVER;
    await service.resolveSummaryCudaStatus();
    answer = DRIVER_READY;
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 6 * 60 * 1000);
    const old = await read();
    assert.equal(old.summaryLibrary.models.some((model) => model.fit.status === 'runtime_checking'), false);
    await new Promise(setImmediate);
    assert.equal((await read()).features.summary.availability.supported, true);

    // An answer that names a card is not asked again behind the page, however old: that would unload the Chat model.
    const before = probes;
    Date.now.mock.mockImplementation(() => now + 60 * 60 * 1000);
    assert.equal(service.getCachedSummaryCudaStatus(), null, 'the answer is old');
    await read();
    await new Promise(setImmediate);
    assert.equal(probes, before);
  });
});

test('a GPU answer from before the clock was set back is not fresh', async (t) => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, cleanup } = createLinuxGpuService({ probeLinuxSummaryCuda: async () => NO_DRIVER });
    t.after(cleanup);
    await service.resolveSummaryCudaStatus();
    const now = Date.now();
    t.mock.method(Date, 'now', () => now - 2 * 60 * 60 * 1000);
    assert.equal(service.getCachedSummaryCudaStatus(), null);
    assert.equal(service.getCachedSummaryCudaStatus({ allowStale: true })?.driverMissing, true);
  });
});

test('the answer of an older GPU check never replaces the one of a newer check', async (t) => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const asked = [];
    const { service, cleanup } = createLinuxGpuService({
      probeLinuxSummaryCuda: () => new Promise((resolve, reject) => { asked.push({ resolve, reject }); }),
    });
    t.after(cleanup);
    const cached = () => service.getCachedSummaryCudaStatus()?.driverVersion ?? null;
    const ready = (driverVersion) => ({ statusCode: 'ready', deviceAvailable: true, driverVersion });
    const TIMED_OUT = { statusCode: 'probeError', error: 'nvidia-smi timed out.' };

    for (const late of [TIMED_OUT, ready('470.10'), null]) {
      const [older, newer] = [service.resolveSummaryCudaStatus(), service.resolveSummaryCudaStatus()];
      const [askedOlder, askedNewer] = asked.splice(0);
      askedNewer.resolve(ready('590.10'));
      assert.equal((await newer).driverVersion, '590.10');
      askedOlder.resolve(late);
      assert.equal((await older)?.statusCode, late?.statusCode, 'its own caller still gets its answer');
      assert.equal(cached(), '590.10');
    }

    // A newer check that its caller cancelled has no answer, so the older one counts.
    const [older, cancelled] = [service.resolveSummaryCudaStatus(), service.resolveSummaryCudaStatus()];
    asked[1].reject(new Error('cancelled'));
    await assert.rejects(cancelled, /cancelled/);
    asked[0].resolve(ready('600.10'));
    await older;
    assert.equal(cached(), '600.10');
  });
});

test('Linux check-gpu never blocks the app, sends what the page needs, and tells a failed check from no GPU', async (t) => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const noProc = { ...fs, readdirSync: (target, ...rest) => {
      if (String(target).startsWith('/proc/')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.readdirSync(target, ...rest);
    } };
    const status = (statusCode, fields = {}) => ({ statusCode, deviceAvailable: false, gpuName: null, driverVersion: null, computeCapability: null, error: null, ...fields });
    const old = { deviceAvailable: true, gpuName: 'RTX 3060', driverVersion: '470.10', computeCapability: '8.6' };
    for (const [answer, expected] of [
      [status('driverTooOld', old), { hasGPU: true, gpuName: 'RTX 3060', driverVersion: '470.10', computeCapability: '8.6', statusCode: 'driverTooOld' }],
      [status('probeError', { error: 'nvidia-smi timed out.' }), { hasGPU: false, gpuName: null, driverVersion: null, computeCapability: null, statusCode: 'probeError', probeError: 'nvidia-smi timed out.' }],
      [status('probeError', { error: 'nvidia-smi was not found.', driverMissing: true }), { hasGPU: false, gpuName: null, driverVersion: null, computeCapability: null, statusCode: 'probeError' }],
      [status('noDevice'), { hasGPU: false, gpuName: null, driverVersion: null, computeCapability: null, statusCode: 'noDevice' }],
    ]) {
      const { service, cleanup } = createLinuxGpuService({
        fs: noProc,
        execFileSyncFn: () => { throw new Error('this call would stop the whole app'); },
        probeLinuxSummaryCuda: async () => answer,
      });
      try {
        assert.deepEqual(await service.checkNvidiaGpuAvailability(), expected);
      } finally {
        cleanup();
      }
    }
    const { service, cleanup } = createLinuxGpuService({
      fs: wrapFsWithProcNvidia(fs, 'NVIDIA GeForce RTX 3060'),
      probeLinuxSummaryCuda: async () => status('probeError', { error: 'nvidia-smi timed out.' }),
    });
    t.after(cleanup);
    const named = await service.checkNvidiaGpuAvailability();
    assert.deepEqual([named.hasGPU, named.driverVersion, named.probeError], [true, null, 'nvidia-smi timed out.']);
    assert.match(named.gpuName, /RTX 3060/);
  });
});

test('no GPU channel answers a page that is not the app', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const own = { sender: { id: 'app' } };
    const { service, renamed, spawnCalls, cleanup } = createLinuxGpuService({
      assertTrustedRendererSender: (event) => { if (event !== own) throw new Error('Untrusted sender'); },
    });
    try {
      const handlers = {};
      service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
      assert.deepEqual(Object.keys(handlers).sort(), [
        'check-cuda', 'check-gpu', 'ensure-compatible-gpu-runtime', 'install-gpu', 'recheck-system-cuda', 'uninstall-gpu',
      ]);
      for (const [channel, handler] of Object.entries(handlers)) {
        await assert.rejects(async () => handler({ sender: { id: 'other' } }), /Untrusted sender/, channel);
      }
      assert.deepEqual([renamed, spawnCalls], [[], []]);
    } finally {
      cleanup();
    }
  });
});

test('a second uninstall during the first is refused', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, renamed, cleanup } = createLinuxGpuService();
    try {
      const handlers = {};
      service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
      const first = handlers['uninstall-gpu']({ sender: {} });
      await assert.rejects(handlers['uninstall-gpu']({ sender: {} }), { code: 'GPU_RUNTIME_ACTION_BUSY' });
      assert.equal((await first).success, true);
      assert.equal(renamed.length, 1);
    } finally {
      cleanup();
    }
  });
});

test('an old runtime that cannot be deleted after its rename is reported and does not come back', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, userData, cleanup } = createLinuxGpuService({
      fs: { ...fs, promises: { ...fs.promises, rm: async () => { throw Object.assign(new Error('in use'), { code: 'EBUSY' }); } } },
    });
    try {
      const handlers = {};
      service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
      await assert.rejects(handlers['uninstall-gpu']({ sender: {} }), { code: 'EBUSY' });
      assert.equal(fs.existsSync(getManagedLinuxCudaRuntimeTarget(userData)), false);
      // The next one finds nothing to remove and is not blocked by the failed one.
      assert.deepEqual(await handlers['uninstall-gpu']({ sender: {} }), { success: true });
    } finally {
      cleanup();
    }
  });
});
