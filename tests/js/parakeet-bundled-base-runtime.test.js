'use strict';

// H-1: direct builds ship the base Parakeet adapter's runtime, so explicit
// setup downloads only model and VAD weights. GPU adapters still download
// their pinned runtime, and nothing is written inside resourcesPath.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const catalog = require('../../src/main/transcription-engine-catalog');
const {
  getComputeStatus,
  getStatus,
  removeParakeet,
  resolveBundledRuntime,
  resolveDefaultParakeetAdapterId,
  resolveEffectiveRuntimeDir,
  runtimeDir,
  setupParakeet,
  storeDeviceRecordPath,
  validateParakeet,
} = require('../../src/main/parakeet-setup');
const { getBundledBaseParakeetRuntimeDir } = require('../../src/main/parakeet-runtime');

const DIRECT = { distributionMode: 'direct', isStoreBuild: false, allowsRuntimeCodeDownload: true };

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function fixtureLock() {
  const modelBytes = Buffer.from('model-bytes');
  const vadBytes = Buffer.from('vad-bytes');
  const wheelBytes = Buffer.from('wheel-bytes');
  const runtimeBytes = Buffer.from('runtime-bytes');
  return {
    lockDigest: 'cd'.repeat(32),
    device: 'cpu',
    executionPrecision: catalog.EXECUTION_PRECISION_INT8,
    model: {
      repository: 'istupakov/parakeet-tdt-0.6b-v3-onnx',
      revision: catalog.ONNX_MODEL_REVISION,
      files: [{ path: 'config.json', sizeBytes: modelBytes.length, sha256: sha256(modelBytes) }],
    },
    vad: {
      repository: 'istupakov/silero-vad-onnx',
      revision: catalog.VAD_REVISION,
      files: [{ path: 'silero_vad.onnx', sizeBytes: vadBytes.length, sha256: sha256(vadBytes) }],
    },
    wheels: [{
      fileName: 'onnx_asr-0.12.0-py3-none-any.whl',
      url: 'https://files.pythonhosted.org/packages/aa/onnx_asr-0.12.0-py3-none-any.whl',
      sizeBytes: wheelBytes.length,
      sha256: sha256(wheelBytes),
      extractedFiles: [{ path: 'onnx_asr/__init__.py', sizeBytes: runtimeBytes.length, sha256: sha256(runtimeBytes) }],
    }],
    bytes: { modelBytes, vadBytes, wheelBytes, runtimeBytes },
  };
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedBundledRuntime(resourcesRoot, adapterId, lock) {
  const dir = getBundledBaseParakeetRuntimeDir(resourcesRoot, adapterId, lock.lockDigest);
  fs.mkdirSync(path.join(dir, 'onnx_asr'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'onnx_asr', '__init__.py'), lock.bytes.runtimeBytes);
  return dir;
}

function downloaderFor(lock, urls) {
  return async ({ url, destinationPath }) => {
    urls.push(url);
    const name = path.basename(destinationPath.replace(/\.partial$/, ''));
    let bytes = lock.bytes.modelBytes;
    if (name.endsWith('.whl')) bytes = lock.bytes.wheelBytes;
    if (name === 'silero_vad.onnx') bytes = lock.bytes.vadBytes;
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, bytes);
    return {};
  };
}

function guardResourcesFs(resourcesRoot) {
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (['writeFileSync', 'mkdirSync', 'renameSync', 'rmSync', 'rmdirSync', 'unlinkSync'].includes(prop)) {
        return (...args) => {
          for (const arg of args) {
            if (typeof arg === 'string' && path.resolve(arg).startsWith(path.resolve(resourcesRoot))) {
              throw new Error(`Unexpected write inside resourcesPath during ${prop}: ${arg}`);
            }
          }
          return target[prop](...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('the bundled base runtime path is keyed by adapter and lock digest and refuses unsafe segments', () => {
  const root = path.join(os.tmpdir(), 'resources');
  assert.equal(
    getBundledBaseParakeetRuntimeDir(root, catalog.ADAPTERS.LINUX_CPU, 'ab'.repeat(32)),
    path.join(root, 'runtimes', 'parakeet-base', catalog.ADAPTERS.LINUX_CPU, 'ab'.repeat(32)),
  );
  assert.equal(getBundledBaseParakeetRuntimeDir(root, '../escape', 'ab'.repeat(32)), null);
  assert.equal(getBundledBaseParakeetRuntimeDir(root, catalog.ADAPTERS.LINUX_CPU, '../x'), null);
  assert.equal(getBundledBaseParakeetRuntimeDir('', catalog.ADAPTERS.LINUX_CPU, 'ab'.repeat(32)), null);
});

test('direct base adapter with a bundled runtime: setup downloads model and VAD only and never writes resources', async () => {
  const root = tempDir('avanevis-h1-userdata-');
  const resourcesRoot = tempDir('avanevis-h1-resources-');
  const lock = fixtureLock();
  const adapterId = catalog.ADAPTERS.LINUX_CPU;
  const bundledDir = seedBundledRuntime(resourcesRoot, adapterId, lock);
  const bundledRealDir = fs.realpathSync(bundledDir);
  const guardedFs = guardResourcesFs(resourcesRoot);
  const common = {
    userDataDir: root, platform: 'linux', arch: 'x64', lock, adapterId, device: 'cpu',
    fsModule: guardedFs, distributionMode: DIRECT, resourcesPath: resourcesRoot,
  };
  // A runtime this adapter downloaded before it shipped bundled.
  const legacyRuntime = runtimeDir(root, adapterId, lock.lockDigest);
  fs.mkdirSync(path.join(legacyRuntime, 'onnx_asr'), { recursive: true });
  fs.writeFileSync(path.join(legacyRuntime, 'onnx_asr', '__init__.py'), lock.bytes.runtimeBytes);
  try {
    assert.deepEqual(
      resolveBundledRuntime({ distributionMode: DIRECT, adapterId, lockDigest: lock.lockDigest, resourcesPath: resourcesRoot }),
      { kind: 'base', dir: bundledDir },
    );
    assert.equal(
      resolveEffectiveRuntimeDir({ userDataDir: root, adapterId, lockDigest: lock.lockDigest, distributionMode: DIRECT, resourcesPath: resourcesRoot }),
      bundledDir,
    );

    const initial = getStatus(common);
    assert.equal(initial.status, 'not-installed');
    // H-2: Settings shows Parakeet's userData footprint; only the stale
    // downloaded runtime is on disk so far, and the bundled one is not counted.
    assert.equal(initial.storageBytes, lock.bytes.runtimeBytes.length);
    assert.equal(initial.bundledRuntime, true);
    assert.equal(initial.runtimeDir, bundledRealDir);
    assert.equal(initial.downloadBytes, lock.bytes.modelBytes.length + lock.bytes.vadBytes.length);
    assert.equal(
      initial.requiredFreeBytes,
      Math.ceil((lock.bytes.modelBytes.length + lock.bytes.vadBytes.length) * 1.15),
    );

    const urls = [];
    let materializeCalls = 0;
    const probed = [];
    const progress = [];
    const ready = await setupParakeet({
      ...common,
      operationId: 'op-h1',
      downloader: downloaderFor(lock, urls),
      materializeRuntime: async () => { materializeCalls += 1; },
      probeDevice: async ({ runtimeDir: probedDir }) => {
        probed.push(probedDir);
        return { deviceAvailable: true, device: 'cpu' };
      },
      emitProgress: (event) => progress.push(event),
    });
    assert.equal(ready.status, 'ready');
    assert.equal(ready.bundledRuntime, true);
    const readyStatus = getStatus(common);
    assert.ok(readyStatus.storageBytes >= lock.bytes.modelBytes.length + lock.bytes.vadBytes.length);
    assert.equal(ready.runtimeDir, bundledRealDir);
    assert.equal(materializeCalls, 0);
    assert.equal(urls.length, 2);
    assert.equal(urls.some((url) => url.endsWith('.whl')), false);
    assert.deepEqual(probed, [bundledRealDir]);
    assert.ok(progress.every((event) => event.totalBytes === lock.bytes.modelBytes.length + lock.bytes.vadBytes.length));
    assert.equal(fs.existsSync(storeDeviceRecordPath(root, adapterId)), true);
    assert.equal(fs.existsSync(legacyRuntime), false, 'the superseded downloaded runtime is pruned');
    assert.equal(fs.existsSync(path.join(bundledDir, 'device.json')), false);
    assert.equal(fs.existsSync(path.join(bundledDir, 'install.json')), false);

    const compute = await getComputeStatus(common);
    assert.equal(compute.status, 'ready');
    assert.equal(compute.runtimeDir, bundledRealDir);
    // The copy for a faster start is made only from model files that were hashed anew, with a shipped runtime too.
    const read = [];
    const watched = { ...common, fsModule: new Proxy(guardedFs, { get: (target, key) => (key === 'createReadStream'
      ? (file, ...more) => { read.push(path.basename(file)); return target[key](file, ...more); } : target[key]) }) };
    await getComputeStatus(watched);
    assert.deepEqual(read, []);
    await getComputeStatus({ ...watched, isReadAnew: true });
    assert.deepEqual(read.sort(), [...lock.model.files, ...lock.vad.files].map((file) => path.basename(file.path)).sort());

    const validated = await validateParakeet({
      ...common,
      probeDevice: async () => ({ deviceAvailable: true, device: 'cpu' }),
    });
    assert.equal(validated.status, 'ready');

    const removed = await removeParakeet({ ...common, hasPendingWork: () => false });
    assert.equal(removed.bundledRuntime, true);
    assert.equal(fs.existsSync(storeDeviceRecordPath(root, adapterId)), false);
    assert.equal(fs.existsSync(path.join(bundledDir, 'onnx_asr', '__init__.py')), true, 'removal never touches the bundled runtime');
    const after = getStatus(common);
    assert.equal(after.status, 'not-installed');
    assert.equal(after.bundledRuntime, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(resourcesRoot, { recursive: true, force: true });
  }
});

test('a GPU adapter is never bundled in direct builds and still downloads its pinned runtime', () => {
  const root = tempDir('avanevis-h1-userdata-');
  const resourcesRoot = tempDir('avanevis-h1-resources-');
  const lock = fixtureLock();
  seedBundledRuntime(resourcesRoot, catalog.ADAPTERS.LINUX_CPU, lock);
  // Even a directory at the CUDA adapter's path is ignored: only base adapters ship bundled.
  seedBundledRuntime(resourcesRoot, catalog.ADAPTERS.LINUX_CUDA, lock);
  try {
    assert.equal(resolveBundledRuntime({
      distributionMode: DIRECT, adapterId: catalog.ADAPTERS.LINUX_CUDA, lockDigest: lock.lockDigest, resourcesPath: resourcesRoot,
    }), null);
    const status = getStatus({
      userDataDir: root, platform: 'linux', arch: 'x64', lock, adapterId: catalog.ADAPTERS.LINUX_CUDA, device: 'cuda',
      distributionMode: DIRECT, resourcesPath: resourcesRoot,
    });
    assert.equal(status.status, 'not-installed');
    assert.equal(status.bundledRuntime, undefined);
    assert.equal(
      status.downloadBytes,
      lock.bytes.modelBytes.length + lock.bytes.vadBytes.length + lock.bytes.wheelBytes.length,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(resourcesRoot, { recursive: true, force: true });
  }
});

test('without a bundled runtime (development run) the base adapter keeps the explicit wheel download', () => {
  const root = tempDir('avanevis-h1-userdata-');
  const resourcesRoot = tempDir('avanevis-h1-resources-');
  const lock = fixtureLock();
  try {
    const status = getStatus({
      userDataDir: root, platform: 'linux', arch: 'x64', lock, adapterId: catalog.ADAPTERS.LINUX_CPU, device: 'cpu',
      distributionMode: DIRECT, resourcesPath: resourcesRoot,
    });
    assert.equal(status.status, 'not-installed');
    assert.equal(status.bundledRuntime, undefined);
    assert.equal(
      status.downloadBytes,
      lock.bytes.modelBytes.length + lock.bytes.vadBytes.length + lock.bytes.wheelBytes.length,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(resourcesRoot, { recursive: true, force: true });
  }
});

test('an empty or linked bundled runtime fails closed as repair-required and never downloads instead', async () => {
  const lock = fixtureLock();
  const adapterId = catalog.ADAPTERS.LINUX_CPU;
  for (const variant of ['empty', 'symlink']) {
    const root = tempDir('avanevis-h1-userdata-');
    const resourcesRoot = tempDir('avanevis-h1-resources-');
    const elsewhere = tempDir('avanevis-h1-elsewhere-');
    const dir = getBundledBaseParakeetRuntimeDir(resourcesRoot, adapterId, lock.lockDigest);
    if (variant === 'empty') {
      fs.mkdirSync(dir, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      fs.writeFileSync(path.join(elsewhere, 'x.py'), 'x');
      fs.symlinkSync(elsewhere, dir, 'dir');
    }
    try {
      const status = getStatus({
        userDataDir: root, platform: 'linux', arch: 'x64', lock, adapterId, device: 'cpu',
        distributionMode: DIRECT, resourcesPath: resourcesRoot,
      });
      assert.equal(status.status, 'repair-required', variant);
      assert.equal(status.bundledRuntime, true, variant);
      const urls = [];
      await assert.rejects(setupParakeet({
        userDataDir: root, platform: 'linux', arch: 'x64', lock, adapterId, device: 'cpu',
        distributionMode: DIRECT, resourcesPath: resourcesRoot, operationId: `op-${variant}`,
        downloader: downloaderFor(lock, urls),
        probeDevice: async () => ({ deviceAvailable: true, device: 'cpu' }),
      }), (error) => error && error.code === 'PARAKEET_RUNTIME_INVALID', variant);
      assert.deepEqual(urls, [], `${variant}: no download after a failed bundled check`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(resourcesRoot, { recursive: true, force: true });
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  }
});

test('default adapter for new work is the base adapter unless the GPU runtime is ready', () => {
  const root = tempDir('avanevis-h1-userdata-');
  try {
    assert.equal(resolveDefaultParakeetAdapterId({ userDataDir: root, platform: 'linux', arch: 'x64' }), catalog.ADAPTERS.LINUX_CPU);
    assert.equal(resolveDefaultParakeetAdapterId({ userDataDir: root, platform: 'win32', arch: 'x64' }), catalog.ADAPTERS.WINDOWS_CPU);
    assert.equal(
      resolveDefaultParakeetAdapterId({ userDataDir: root, platform: 'darwin', arch: 'arm64', osRelease: '24.0.0' }),
      catalog.ADAPTERS.MACOS_METAL,
    );
    assert.equal(resolveDefaultParakeetAdapterId({ userDataDir: root, platform: 'darwin', arch: 'x64' }), null);

    const asked = [];
    const statusFor = (states) => (options) => {
      asked.push(options.adapterId);
      return { status: states[options.adapterId] || 'not-installed' };
    };
    for (const state of ['not-installed', 'repair-required', 'device-unavailable']) {
      assert.equal(resolveDefaultParakeetAdapterId({
        userDataDir: root, platform: 'linux', arch: 'x64',
        getStatus: statusFor({ [catalog.ADAPTERS.LINUX_CUDA]: state }),
      }), catalog.ADAPTERS.LINUX_CPU, state);
    }
    assert.equal(resolveDefaultParakeetAdapterId({
      userDataDir: root, platform: 'linux', arch: 'x64',
      getStatus: statusFor({ [catalog.ADAPTERS.LINUX_CUDA]: 'ready' }),
    }), catalog.ADAPTERS.LINUX_CUDA);
    assert.equal(resolveDefaultParakeetAdapterId({
      userDataDir: root, platform: 'win32', arch: 'x64',
      getStatus: statusFor({ [catalog.ADAPTERS.WINDOWS_CUDA]: 'ready' }),
    }), catalog.ADAPTERS.WINDOWS_CUDA);
    assert.equal(resolveDefaultParakeetAdapterId({
      userDataDir: root, platform: 'linux', arch: 'x64',
      getStatus: () => { throw new Error('unreadable'); },
    }), catalog.ADAPTERS.LINUX_CPU);
    assert.ok(asked.every((adapterId) => adapterId === catalog.ADAPTERS.LINUX_CUDA || adapterId === catalog.ADAPTERS.WINDOWS_CUDA));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** Files of the pinned sizes, which is all that a passive status reads. */
function seedPinnedFiles(dir, files) {
  for (const file of files) {
    const target = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.closeSync(fs.openSync(target, 'w'));
    fs.truncateSync(target, file.sizeBytes);
  }
}

test('the status of a ready processor version says when the NVIDIA version needs repair, and only then', (t) => {
  const { modelDir, vadDir } = require('../../src/main/parakeet/target');
  const SYSTEMS = [
    ['linux', DIRECT, catalog.ADAPTERS.LINUX_CPU, catalog.ADAPTERS.LINUX_CUDA],
    ['win32', DIRECT, catalog.ADAPTERS.WINDOWS_CPU, catalog.ADAPTERS.WINDOWS_CUDA],
    ['win32', { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false }, catalog.ADAPTERS.WINDOWS_CPU, catalog.ADAPTERS.WINDOWS_CUDA],
  ];
  for (const [platform, distributionMode, cpuId, cudaId] of SYSTEMS) {
    const label = `${platform} ${distributionMode.distributionMode}`;
    const root = tempDir('avanevis-nvidia-repair-');
    const resourcesPath = tempDir('avanevis-nvidia-repair-resources-');
    t.after(() => { for (const dir of [root, resourcesPath]) fs.rmSync(dir, { recursive: true, force: true }); });
    const cpu = catalog.getAdapterSpec(cpuId);
    const cuda = catalog.getAdapterSpec(cudaId);
    const read = (options = {}) => getStatus({ userDataDir: root, platform, arch: 'x64', distributionMode, resourcesPath, packaged: true, ...options });
    const flag = (options) => { const status = read(options); return [status.status, status.device, status.nvidiaNeedsRepair]; };

    const shipped = resolveBundledRuntime({ distributionMode, adapterId: cpuId, lockDigest: cpu.lock.lockDigest, resourcesPath, packaged: true }).dir;
    fs.mkdirSync(shipped, { recursive: true });
    fs.writeFileSync(path.join(shipped, 'runtime.py'), 'x');
    assert.deepEqual(flag().slice(2), [undefined], `${label}: nothing is set up`);
    seedPinnedFiles(modelDir(root, cpu.artifactRevision, cpu.executionPrecision), cpu.lock.model.files);
    seedPinnedFiles(vadDir(root, cpu.lock.vad.revision), cpu.lock.vad.files);
    fs.mkdirSync(path.dirname(storeDeviceRecordPath(root, cpuId)), { recursive: true });
    fs.writeFileSync(storeDeviceRecordPath(root, cpuId), JSON.stringify({ deviceAvailable: true, device: 'cpu' }));
    assert.deepEqual(flag(), ['ready', 'cpu', undefined], `${label}: NVIDIA was never set up`);

    // A set-up with a damaged model file.
    const model = modelDir(root, cuda.artifactRevision, cuda.executionPrecision);
    seedPinnedFiles(model, [{ path: cuda.lock.model.files[0].path, sizeBytes: 1 }]);
    assert.equal(read({ adapterId: cudaId }).status, 'repair-required', label);
    // The page asks for the adapter that it was told about, so both ways of asking count.
    for (const options of [{}, { adapterId: cpuId }, { adapterId: cpuId, device: 'cpu', includeStorage: false }]) assert.deepEqual(flag(options), ['ready', 'cpu', true], label);
    assert.equal(flag({ adapterId: cudaId })[2], undefined, `${label}: NVIDIA itself is asked about`);
    // Not every file system keeps empty files of this size for free.
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Parakeet storage counts models and downloaded runtimes but never follows symlinks (H-2)', () => {
  const root = tempDir('avanevis-h2-userdata-');
  const outside = tempDir('avanevis-h2-outside-');
  const lock = fixtureLock();
  const adapterId = catalog.ADAPTERS.LINUX_CUDA;
  try {
    const modelRoot = path.join(root, 'ai-addons', 'models', 'transcription', 'parakeet', 'some-revision');
    fs.mkdirSync(modelRoot, { recursive: true });
    fs.writeFileSync(path.join(modelRoot, 'weights.onnx'), Buffer.alloc(1000));
    const downloaded = runtimeDir(root, adapterId, lock.lockDigest);
    fs.mkdirSync(downloaded, { recursive: true });
    fs.writeFileSync(path.join(downloaded, 'lib.so'), Buffer.alloc(234));
    fs.writeFileSync(path.join(outside, 'big.bin'), Buffer.alloc(50000));
    fs.symlinkSync(outside, path.join(modelRoot, 'linked-dir'));
    fs.symlinkSync(path.join(outside, 'big.bin'), path.join(downloaded, 'linked-file'));
    // Unrelated userData content is not Parakeet's.
    fs.mkdirSync(path.join(root, 'recordings'), { recursive: true });
    fs.writeFileSync(path.join(root, 'recordings', 'a.opus'), Buffer.alloc(7777));

    const status = getStatus({
      userDataDir: root, platform: 'linux', arch: 'x64', lock, adapterId, device: 'cuda',
      distributionMode: DIRECT, resourcesPath: outside,
    });
    assert.equal(status.storageBytes, 1234);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Parakeet storage returns 0 for symlinked models/runtimes roots and getComputeStatus skips storage walk', async () => {
  const root = tempDir('avanevis-h2-symlink-root-');
  const outside = tempDir('avanevis-h2-symlink-outside-');
  const lock = fixtureLock();
  const adapterId = catalog.ADAPTERS.LINUX_CPU;
  try {
    fs.writeFileSync(path.join(outside, 'secret.bin'), Buffer.alloc(4096));
    const modelsParent = path.join(root, 'ai-addons', 'models', 'transcription');
    const runtimesParent = path.join(root, 'ai-addons', 'runtimes');
    fs.mkdirSync(modelsParent, { recursive: true });
    fs.mkdirSync(runtimesParent, { recursive: true });
    fs.symlinkSync(outside, path.join(modelsParent, 'parakeet'));
    fs.symlinkSync(outside, path.join(runtimesParent, 'parakeet'));

    const status = getStatus({
      userDataDir: root, platform: 'linux', arch: 'x64', lock, adapterId, device: 'cpu',
      distributionMode: DIRECT, resourcesPath: outside,
    });
    assert.equal(status.storageBytes, 0);

    // Dangling symlink at bundled base runtime path fails closed without wheel download.
    const danglingResources = tempDir('avanevis-h2-dangling-res-');
    try {
      const danglingBase = getBundledBaseParakeetRuntimeDir(danglingResources, adapterId, lock.lockDigest);
      fs.mkdirSync(path.dirname(danglingBase), { recursive: true });
      fs.symlinkSync(path.join(outside, 'does-not-exist'), danglingBase);
      const bundled = resolveBundledRuntime({
        distributionMode: DIRECT, adapterId, lockDigest: lock.lockDigest, resourcesPath: danglingResources,
      });
      assert.equal(bundled?.kind, 'base');
      const danglingStatus = getStatus({
        userDataDir: root, platform: 'linux', arch: 'x64', lock, adapterId, device: 'cpu',
        distributionMode: DIRECT, resourcesPath: danglingResources,
      });
      assert.equal(danglingStatus.status, 'repair-required');
      assert.equal(danglingStatus.code, 'PARAKEET_RUNTIME_INVALID');

      // Missing bundled base runtime in a packaged direct build fails closed too.
      const emptyResources = tempDir('avanevis-h2-empty-res-');
      try {
        const missingStatus = getStatus({
          userDataDir: root, platform: 'linux', arch: 'x64', lock, adapterId, device: 'cpu',
          distributionMode: DIRECT, resourcesPath: emptyResources, packaged: true,
        });
        assert.equal(missingStatus.status, 'repair-required');
        assert.equal(missingStatus.code, 'PARAKEET_RUNTIME_INVALID');
      } finally {
        fs.rmSync(emptyResources, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(danglingResources, { recursive: true, force: true });
    }

    // getComputeStatus skips storageBytes walk (includeStorage: false).
    const computeRoot = tempDir('avanevis-h2-compute-root-');
    const computeRes = tempDir('avanevis-h2-compute-res-');
    try {
      seedBundledRuntime(computeRes, adapterId, lock);
      await setupParakeet({
        userDataDir: computeRoot,
        operationId: 'compute-no-storage',
        platform: 'linux',
        arch: 'x64',
        lock,
        adapterId,
        device: 'cpu',
        distributionMode: DIRECT,
        resourcesPath: computeRes,
        downloader: downloaderFor(lock, []),
        probeDevice: async () => ({ deviceAvailable: true, device: 'cpu' }),
      });
      const computeStatus = await getComputeStatus({
        userDataDir: computeRoot,
        platform: 'linux',
        arch: 'x64',
        lock,
        adapterId,
        device: 'cpu',
        distributionMode: DIRECT,
        resourcesPath: computeRes,
      });
      assert.equal(computeStatus.status, 'ready');
      assert.equal(Object.hasOwn(computeStatus, 'storageBytes'), false);
    } finally {
      fs.rmSync(computeRoot, { recursive: true, force: true });
      fs.rmSync(computeRes, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
