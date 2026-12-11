'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { EventEmitter } = require('events');

const { createPythonRuntime, resolveVirtualEnvFromPythonExe } = require('../../src/main/python-runtime');
const { createGpuRuntimeService } = require('../../src/main/gpu-runtime-service');

function makeFakeApp({ isPackaged = false } = {}) {
  return { isPackaged };
}

test('resolveVirtualEnvFromPythonExe finds pyvenv.cfg root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-venv-'));
  const binDir = path.join(root, process.platform === 'win32' ? 'Scripts' : 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'pyvenv.cfg'), 'home = /usr\n');
  const pythonExe = path.join(binDir, process.platform === 'win32' ? 'python.exe' : 'python3');
  fs.writeFileSync(pythonExe, '');

  assert.equal(resolveVirtualEnvFromPythonExe(pythonExe, { path, fs }), root);
});

test('dev python resolution skips stale VIRTUAL_ENV and uses repo .venv', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pyrt-'));
  const srcDir = path.join(repoRoot, 'src');
  const venvBin = path.join(repoRoot, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(venvBin, { recursive: true });
  fs.writeFileSync(path.join(repoRoot, '.venv', 'pyvenv.cfg'), 'home = /usr\n');
  const repoPython = path.join(venvBin, process.platform === 'win32' ? 'python.exe' : 'python3');
  fs.writeFileSync(repoPython, '');

  const previousVirtualEnv = process.env.VIRTUAL_ENV;
  const previousAvanevisPython = process.env.AVANEVIS_PYTHON;
  process.env.VIRTUAL_ENV = path.join(repoRoot, 'missing-venv');
  delete process.env.AVANEVIS_PYTHON;

  try {
    const runtime = createPythonRuntime({
      app: makeFakeApp({ isPackaged: false }),
      spawn: () => new EventEmitter(),
      path,
      fs,
      dirname: srcDir,
    });
    assert.equal(runtime.pythonConfig.pythonExe, repoPython);
    assert.equal(runtime.pythonConfig.pythonSource, '.venv');
    assert.equal(runtime.pythonConfig.virtualEnv, path.join(repoRoot, '.venv'));
  } finally {
    if (previousVirtualEnv === undefined) {
      delete process.env.VIRTUAL_ENV;
    } else {
      process.env.VIRTUAL_ENV = previousVirtualEnv;
    }
    if (previousAvanevisPython === undefined) {
      delete process.env.AVANEVIS_PYTHON;
    } else {
      process.env.AVANEVIS_PYTHON = previousAvanevisPython;
    }
  }
});

test('AVANEVIS_PYTHON does not inherit an unrelated VIRTUAL_ENV for site-packages hints', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pyrt-explicit-'));
  const srcDir = path.join(repoRoot, 'src');
  const otherVenv = path.join(repoRoot, 'other-venv');
  const otherBin = path.join(otherVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  const explicitPython = path.join(repoRoot, 'custom-python');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(otherBin, { recursive: true });
  fs.writeFileSync(path.join(otherVenv, 'pyvenv.cfg'), 'home = /usr\n');
  fs.writeFileSync(
    path.join(otherBin, process.platform === 'win32' ? 'python.exe' : 'python3'),
    '',
  );
  fs.writeFileSync(explicitPython, '');

  const previousVirtualEnv = process.env.VIRTUAL_ENV;
  const previousAvanevisPython = process.env.AVANEVIS_PYTHON;
  process.env.VIRTUAL_ENV = otherVenv;
  process.env.AVANEVIS_PYTHON = explicitPython;

  try {
    const runtime = createPythonRuntime({
      app: makeFakeApp({ isPackaged: false }),
      spawn: () => new EventEmitter(),
      path,
      fs,
      dirname: srcDir,
    });
    assert.equal(runtime.pythonConfig.pythonExe, explicitPython);
    assert.equal(runtime.pythonConfig.pythonSource, 'AVANEVIS_PYTHON');
    assert.equal(runtime.pythonConfig.virtualEnv, null);
  } finally {
    if (previousVirtualEnv === undefined) {
      delete process.env.VIRTUAL_ENV;
    } else {
      process.env.VIRTUAL_ENV = previousVirtualEnv;
    }
    if (previousAvanevisPython === undefined) {
      delete process.env.AVANEVIS_PYTHON;
    } else {
      process.env.AVANEVIS_PYTHON = previousAvanevisPython;
    }
  }
});

test('enrichCheckCudaStatus caches active Python version after first success', async () => {
  let versionCalls = 0;
  const service = createGpuRuntimeService({
    app: makeFakeApp(),
    path,
    fs,
    pythonConfig: { pythonExe: '/fake/python', backendPath: '/fake/backend' },
    spawnTrackedPython: () => {
      throw new Error('unexpected spawn');
    },
    getBackendModuleArgs: () => [],
    appendSpawnLogBuffer: (buf, data) => `${buf}${data}`,
    sendRedactedProgress: () => {},
    flushRedactedProgress: () => {},
    getActivePythonVersion: async () => {
      versionCalls += 1;
      return { output: 'Python 3.13.18', parsed: { version: '3.13.18', major: 3, minor: 13 } };
    },
    terminateProcessBestEffort: () => {},
    assertTrustedRendererSender: () => {},
    getDiarizationDependencySitePackagesPath: () => null,
  });

  const first = await service.enrichCheckCudaStatus({
    installed: false,
    deviceAvailable: false,
    runtimeLoadable: false,
    missingLibraries: [],
    runtime: 'cuda',
    statusCode: 'deviceUnavailable',
  });
  const second = await service.enrichCheckCudaStatus({
    installed: false,
    deviceAvailable: false,
    runtimeLoadable: false,
    missingLibraries: [],
    runtime: 'cuda',
    statusCode: 'deviceUnavailable',
  });

  assert.equal(versionCalls, 1);
  assert.equal(first.pythonVersion, '3.13.18');
  assert.equal(second.pythonVersion, '3.13.18');
});

test('invalidateCachedCudaStatus clears TTL cache used by getCachedCudaStatus', () => {
  const service = createGpuRuntimeService({
    app: makeFakeApp(),
    path,
    fs,
    pythonConfig: { pythonExe: '/fake/python', backendPath: '/fake/backend' },
    spawnTrackedPython: () => new EventEmitter(),
    getBackendModuleArgs: () => [],
    appendSpawnLogBuffer: (buf, data) => `${buf}${data}`,
    sendRedactedProgress: () => {},
    flushRedactedProgress: () => {},
    getActivePythonVersion: async () => ({ output: 'Python 3.13.18', parsed: { version: '3.13.18' } }),
    terminateProcessBestEffort: () => {},
    assertTrustedRendererSender: () => {},
    getDiarizationDependencySitePackagesPath: () => null,
  });

  service.updateCachedCudaStatus({
    installed: true,
    deviceAvailable: true,
    runtimeLoadable: true,
    missingLibraries: [],
    runtime: 'cuda',
    statusCode: 'ready',
  });
  assert.equal(service.getCachedCudaStatus().runtimeLoadable, true);

  service.invalidateCachedCudaStatus();
  assert.equal(service.getCachedCudaStatus(), null);
});

test('a leftover managed Whisper CUDA runtime never reaches Windows direct admission', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-managed-cuda-admission-'));
  try {
    let probeSpawns = 0;
    const service = createGpuRuntimeService({
      app: { getPath: () => root },
      path,
      fs,
      platform: 'win32',
      arch: 'x64',
      distributionMode: { distributionMode: 'direct', isStoreBuild: false, allowsRuntimeCodeDownload: true },
      pythonConfig: { pythonExe: '/fake/python', backendPath: '/fake/backend' },
      spawnTrackedPython: () => {
        probeSpawns += 1;
        throw new Error('Windows direct builds must not probe a managed CUDA runtime');
      },
      getBackendModuleArgs: (_module, args) => args || [],
      appendSpawnLogBuffer: (buf, data) => `${buf}${data}`,
      sendRedactedProgress: () => {},
      flushRedactedProgress: () => {},
      getActivePythonVersion: async () => ({ output: 'Python 3.13.18', parsed: { version: '3.13.18' } }),
      terminateProcessBestEffort: () => {},
      assertTrustedRendererSender: () => {},
    });
    const cudaRoot = path.join(root, 'ai-addons', 'cuda', 'windows');
    const generation = 'windows-cuda12-cp313-v2-00000000-0000-0000-0000-000000000000';
    fs.mkdirSync(path.join(cudaRoot, generation), { recursive: true });
    fs.writeFileSync(path.join(cudaRoot, 'active'), generation);

    assert.equal(await service.resolveCudaStatusForTranscription(), null);
    const status = await service.checkCudaRuntimeStatus();
    assert.equal(status.statusCode, 'unsupportedPlatform');
    assert.equal(status.installed, false);
    assert.equal(status.managedRuntimePresent, false);
    assert.match(status.error, /no longer installs a separate CUDA runtime on Windows/);
    assert.equal(probeSpawns, 0);
    const handlers = {};
    service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
    await assert.rejects(() => handlers['install-gpu']({ sender: {} }, { mode: 'install' }), { code: 'unsupportedPlatform' });
    assert.equal(service.runGpuPackageInstall, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
