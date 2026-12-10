'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const catalog = require('../../src/main/transcription-engine-catalog');
const { LINUX_CUDA12_RUNTIME_CATALOG } = require('../../src/main-process/linux-cuda-runtime-catalog');

function cloneLock(adapterId) {
  return JSON.parse(JSON.stringify(catalog.loadLock(adapterId)));
}

test('shipped locks are complete closures with immutable revisions', () => {
  for (const adapterId of Object.values(catalog.ADAPTERS)) {
    const lock = catalog.loadLock(adapterId);
    assert.equal(catalog.assertParakeetLockIntegrity(lock), lock);
    const expectedPrecision = (adapterId === catalog.ADAPTERS.WINDOWS_CPU || adapterId === catalog.ADAPTERS.LINUX_CPU)
      ? 'int8'
      : 'float32';
    assert.equal(lock.executionPrecision, expectedPrecision);
    assert.equal(lock.model.id, catalog.PARAKEET_MODEL_ID);
    assert.ok(lock.wheels.every((wheel) => wheel.fileName.endsWith('.whl')));
    assert.ok(lock.wheels.every((wheel) => wheel.extractedFiles.length > 0));
  }
  assert.equal(catalog.loadLock(catalog.ADAPTERS.LINUX_CUDA).model.revision, catalog.ONNX_MODEL_REVISION);
  assert.equal(catalog.loadLock(catalog.ADAPTERS.LINUX_CPU).model.revision, catalog.ONNX_MODEL_REVISION);
  assert.equal(catalog.loadLock(catalog.ADAPTERS.MACOS_METAL).model.revision, catalog.MLX_MODEL_REVISION);
  assert.equal(catalog.loadLock(catalog.ADAPTERS.WINDOWS_CUDA).wheels.some((wheel) => wheel.packageName === 'pyreadline3'), true);
  assert.equal(catalog.loadLock(catalog.ADAPTERS.WINDOWS_CPU).usesBundledOnnxRuntime, true);
  assert.equal(catalog.loadLock(catalog.ADAPTERS.LINUX_CPU).usesBundledOnnxRuntime, true);
});

test('target resolution and model dirs separate CUDA, CPU int8, and Metal', () => {
  // H-1: without an explicit device the base adapter is chosen; a GPU adapter
  // only when asked for.
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'win32', arch: 'x64' }).adapterId, catalog.ADAPTERS.WINDOWS_CPU);
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'win32', arch: 'x64', device: 'cuda' }).adapterId, catalog.ADAPTERS.WINDOWS_CUDA);
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'win32', arch: 'x64', device: 'cpu' }).adapterId, catalog.ADAPTERS.WINDOWS_CPU);
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'linux', arch: 'x64' }).adapterId, catalog.ADAPTERS.LINUX_CPU);
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'linux', arch: 'x64', device: 'cuda' }).adapterId, catalog.ADAPTERS.LINUX_CUDA);
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'linux', arch: 'x64', device: 'cpu' }).adapterId, catalog.ADAPTERS.LINUX_CPU);
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'darwin', arch: 'arm64' }).adapterId, catalog.ADAPTERS.MACOS_METAL);
  assert.equal(catalog.getBaseAdapterId({ platform: 'win32', arch: 'x64' }), catalog.ADAPTERS.WINDOWS_CPU);
  assert.equal(catalog.getBaseAdapterId({ platform: 'linux', arch: 'x64' }), catalog.ADAPTERS.LINUX_CPU);
  assert.equal(catalog.getBaseAdapterId({ platform: 'darwin', arch: 'arm64' }), catalog.ADAPTERS.MACOS_METAL);
  assert.equal(catalog.getBaseAdapterId({ platform: 'darwin', arch: 'x64' }), null);
  assert.equal(catalog.isBaseAdapter(catalog.ADAPTERS.LINUX_CUDA), false);
  assert.equal(catalog.isBaseAdapter(catalog.ADAPTERS.WINDOWS_CUDA), false);
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'darwin', arch: 'arm64', device: 'cpu' }).adapterId, catalog.ADAPTERS.MACOS_METAL);
  assert.deepEqual(
    catalog.resolveAdaptersForTarget({ platform: 'linux', arch: 'x64' }).map((entry) => entry.adapterId),
    [catalog.ADAPTERS.LINUX_CUDA, catalog.ADAPTERS.LINUX_CPU],
  );
  assert.deepEqual(
    catalog.resolveAdaptersForTarget({ platform: 'darwin', arch: 'arm64', osRelease: '14.0' }).map((entry) => entry.adapterId),
    [catalog.ADAPTERS.MACOS_METAL],
  );
  assert.notEqual(
    catalog.getAdapterSpec(catalog.ADAPTERS.LINUX_CUDA).modelRelativeDir,
    catalog.getAdapterSpec(catalog.ADAPTERS.LINUX_CPU).modelRelativeDir,
  );
  assert.ok(catalog.getAdapterSpec(catalog.ADAPTERS.LINUX_CPU).modelRelativeDir.endsWith('-int8'));
});

test('shipped locks stay at or above published advisory fix floors', () => {
  const floors = { msgpack: '1.2.1', urllib3: '2.8.0' };
  const parts = (version) => version.split('.').map((part) => Number.parseInt(part, 10));
  const atLeast = (version, floor) => {
    const [a, b] = [parts(version), parts(floor)];
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      if ((a[index] || 0) !== (b[index] || 0)) return (a[index] || 0) > (b[index] || 0);
    }
    return true;
  };
  for (const adapterId of Object.values(catalog.ADAPTERS)) {
    for (const wheel of catalog.loadLock(adapterId).wheels) {
      const floor = floors[wheel.packageName.toLowerCase()];
      if (floor) {
        assert.ok(atLeast(wheel.version, floor), `${adapterId} pins ${wheel.packageName} ${wheel.version} below ${floor}`);
      }
    }
  }
});

test('missing hashes, sdists, CUDA 13, and shared cuDNN are rejected', () => {
  const missing = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  delete missing.wheels[0].sha256;
  assert.throws(() => catalog.assertParakeetLockIntegrity(missing), /SHA-256/);

  const sdist = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  sdist.wheels[0].fileName = 'onnx_asr-0.12.0.tar.gz';
  assert.throws(() => catalog.assertParakeetLockIntegrity(sdist), /non-wheel/);

  const cuda13 = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  cuda13.wheels.push({
    ...cuda13.wheels[0],
    packageName: 'nvidia-cudnn-cu13',
    version: '9.99.0',
    fileName: 'nvidia_cudnn_cu13-9.99.0-py3-none-manylinux_2_27_x86_64.whl',
  });
  assert.throws(() => catalog.assertParakeetLockIntegrity(cuda13), /CUDA 13/);

  const whisperCudnn = LINUX_CUDA12_RUNTIME_CATALOG.wheels.find((wheel) => wheel.packageName === 'nvidia-cudnn-cu12');
  const shared = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  const cudnn = shared.wheels.find((wheel) => wheel.packageName === 'nvidia-cudnn-cu12');
  cudnn.version = '9.22.0.52';
  cudnn.sha256 = whisperCudnn.sha256;
  cudnn.fileName = whisperCudnn.fileName;
  cudnn.url = whisperCudnn.downloadUrl;
  assert.throws(() => catalog.assertParakeetLockIntegrity(shared), /cuDNN/);

  const abi = cloneLock(catalog.ADAPTERS.MACOS_METAL);
  const msgpack = abi.wheels.find((wheel) => wheel.packageName === 'msgpack');
  msgpack.fileName = 'msgpack-1.2.4-cp312-cp312-macosx_11_0_arm64.whl';
  assert.throws(() => catalog.assertParakeetLockIntegrity(abi), /CPython 3\.13/);

  const platformWheel = cloneLock(catalog.ADAPTERS.MACOS_METAL);
  platformWheel.wheels.find((wheel) => wheel.packageName === 'msgpack').fileName = 'msgpack-1.2.4-cp313-cp313-win_amd64.whl';
  assert.throws(() => catalog.assertParakeetLockIntegrity(platformWheel), /darwin arm64/);
  assert.notEqual(
    catalog.loadLock(catalog.ADAPTERS.LINUX_CUDA).wheels.find((wheel) => wheel.packageName === 'nvidia-cudnn-cu12').sha256,
    whisperCudnn.sha256,
  );
});
