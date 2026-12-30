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
      : (adapterId === catalog.ADAPTERS.MACOS_METAL ? 'bfloat16' : 'float32');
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

test('missing hashes, sdists, CUDA 12, and shared managed-tree wheels are rejected', () => {
  const missing = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  delete missing.wheels[0].sha256;
  assert.throws(() => catalog.assertParakeetLockIntegrity(missing), /SHA-256/);

  const sdist = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  sdist.wheels[0].fileName = 'onnx_asr-0.12.0.tar.gz';
  assert.throws(() => catalog.assertParakeetLockIntegrity(sdist), /non-wheel/);

  // Decision C1: no CUDA 12 artifact may enter any Parakeet lock.
  const cuda12 = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  cuda12.wheels.push({
    ...cuda12.wheels[0],
    packageName: 'nvidia-cudnn-cu12',
    version: '9.26.0.51',
    fileName: 'nvidia_cudnn_cu12-9.26.0.51-py3-none-manylinux_2_27_x86_64.whl',
  });
  assert.throws(() => catalog.assertParakeetLockIntegrity(cuda12), (error) => error.code === 'LOCK_CUDA12');

  // A lock that still targets CUDA 12 is not admitted even with an otherwise valid closure.
  const cuda12Target = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  cuda12Target.cudaMajor = 12;
  assert.throws(() => catalog.assertParakeetLockIntegrity(cuda12Target), /CUDA 13 float32/);

  // A pre-H-5 style lock (ORT 1.23.2 with -cu12 wheels) fails integrity outright.
  const legacyCuda12Lock = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  legacyCuda12Lock.cudaMajor = 12;
  legacyCuda12Lock.wheels.find((wheel) => wheel.packageName === 'onnxruntime-gpu').version = '1.23.2';
  const runtime = legacyCuda12Lock.wheels.find((wheel) => wheel.packageName === 'nvidia-cuda-runtime');
  runtime.packageName = 'nvidia-cuda-runtime-cu12';
  runtime.version = '12.9.79';
  runtime.fileName = 'nvidia_cuda_runtime_cu12-12.9.79-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl';
  legacyCuda12Lock.lockDigest = catalog.canonicalLockDigest(legacyCuda12Lock);
  assert.throws(() => catalog.assertParakeetLockIntegrity(legacyCuda12Lock), (error) => (
    ['LOCK_CUDA12', 'LOCK_TARGET', 'LOCK_ORT'].includes(error.code)
  ));

  const ort = cloneLock(catalog.ADAPTERS.WINDOWS_CUDA);
  ort.wheels.find((wheel) => wheel.packageName === 'onnxruntime-gpu').version = '1.31.1';
  assert.throws(() => catalog.assertParakeetLockIntegrity(ort), (error) => error.code === 'LOCK_ORT');

  const cudnnPin = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  cudnnPin.wheels.find((wheel) => wheel.packageName === 'nvidia-cudnn-cu13').version = '9.28.1.4';
  assert.throws(() => catalog.assertParakeetLockIntegrity(cudnnPin), (error) => error.code === 'LOCK_CUDNN');

  // The Linux managed CUDA 12 tree (Speaker ID, Summaries & Chat) stays separate.
  const managedCudnn = LINUX_CUDA12_RUNTIME_CATALOG.wheels.find((wheel) => wheel.packageName === 'nvidia-cudnn-cu12');
  const shared = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  const cudnn = shared.wheels.find((wheel) => wheel.packageName === 'nvidia-cudnn-cu13');
  cudnn.sha256 = managedCudnn.sha256;
  assert.throws(() => catalog.assertParakeetLockIntegrity(shared), (error) => error.code === 'LOCK_SHARED_CUDNN');
  const managedCublas = LINUX_CUDA12_RUNTIME_CATALOG.wheels.find((wheel) => wheel.packageName === 'nvidia-cublas-cu12');
  const sharedCublas = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  sharedCublas.wheels.find((wheel) => wheel.packageName === 'nvidia-cublas').sha256 = managedCublas.sha256;
  assert.throws(() => catalog.assertParakeetLockIntegrity(sharedCublas), (error) => error.code === 'LOCK_SHARED_CUDNN');
  const managedPath = cloneLock(catalog.ADAPTERS.LINUX_CUDA);
  managedPath.wheels[0].extractedFiles = [{ ...managedPath.wheels[0].extractedFiles[0], path: 'ai-addons/cuda/python/x.so' }];
  assert.throws(() => catalog.assertParakeetLockIntegrity(managedPath), (error) => error.code === 'LOCK_SHARED_CUDNN');

  // macOS and CPU locks never carry NVIDIA wheels.
  const macNvidia = cloneLock(catalog.ADAPTERS.MACOS_METAL);
  macNvidia.wheels.push({ ...macNvidia.wheels[0], packageName: 'nvidia-cuda-runtime' });
  assert.throws(() => catalog.assertParakeetLockIntegrity(macNvidia), /GPU\/NVIDIA/);

  const abi = cloneLock(catalog.ADAPTERS.MACOS_METAL);
  const msgpack = abi.wheels.find((wheel) => wheel.packageName === 'msgpack');
  msgpack.fileName = 'msgpack-1.2.4-cp312-cp312-macosx_11_0_arm64.whl';
  assert.throws(() => catalog.assertParakeetLockIntegrity(abi), /CPython 3\.14/);

  const platformWheel = cloneLock(catalog.ADAPTERS.MACOS_METAL);
  platformWheel.wheels.find((wheel) => wheel.packageName === 'msgpack').fileName = 'msgpack-1.2.4-cp314-cp314-win_amd64.whl';
  assert.throws(() => catalog.assertParakeetLockIntegrity(platformWheel), /darwin arm64/);
});

test('CUDA locks pin the onnxruntime-gpu 1.32.0 CUDA 13 closure with only .so.13 / *_13 CUDA toolkit libraries', () => {
  for (const adapterId of [catalog.ADAPTERS.LINUX_CUDA, catalog.ADAPTERS.WINDOWS_CUDA]) {
    const lock = catalog.loadLock(adapterId);
    assert.equal(lock.cudaMajor, 13);
    const names = new Set(lock.wheels.map((wheel) => wheel.packageName));
    for (const name of ['onnxruntime-gpu', 'nvidia-cublas', 'nvidia-cuda-runtime', 'nvidia-cuda-nvrtc',
      'nvidia-cudnn-cu13', 'nvidia-cufft', 'nvidia-curand', 'nvidia-nvjitlink']) {
      assert.ok(names.has(name), `${adapterId} is missing ${name}`);
    }
    const libraries = lock.wheels.flatMap((wheel) => wheel.extractedFiles.map((file) => file.path))
      .filter((member) => /^nvidia\//.test(member) && /\.(?:so[.\d]*|dll)$/.test(member));
    assert.ok(libraries.length > 0);
    for (const member of libraries) {
      const base = member.split('/').pop();
      // cuFFT 12 / cuRAND 10 are the CUDA 13 releases of those libraries.
      if (!/^(?:lib)?cufftw?(?:64_12\.dll|\.so\.12)$/.test(base)) {
        assert.doesNotMatch(base, /\.so\.12$|64_12\.dll$|_120_0\.dll$/, `${adapterId} ships CUDA 12 library ${member}`);
      }
      if (/^lib(?:cudart|cublas|cublasLt|nvrtc|nvJitLink)\.so/.test(base)) {
        assert.match(base, /\.so\.13(?:\.|$)/, member);
      }
    }
  }
  assert.ok(catalog.loadLock(catalog.ADAPTERS.LINUX_CUDA).wheels.some((wheel) => (
    wheel.extractedFiles.some((file) => file.path === 'nvidia/cu13/lib/libcudart.so.13')
  )));
  assert.ok(catalog.loadLock(catalog.ADAPTERS.WINDOWS_CUDA).wheels.some((wheel) => (
    wheel.extractedFiles.some((file) => file.path === 'nvidia/cu13/bin/x86_64/cudart64_13.dll')
  )));
});

test('a request that v0.5.5 saved still runs, for every Parakeet adapter and every runtime of Qwen3-ASR', () => {
  const resolver = require('../../src/main/transcription-engine-resolver');
  // Read from the lock files of the tag v0.5.5. A release that changes a lock has to decide about its digest here.
  const DIGESTS = {
    'parakeet-onnx-win-cpu-v1': ['win32', 'x64', 'fa41e323ca28dc06925c1739efb3e94c2b3833ba344f3f9866a1e61e396d7c69'],
    'parakeet-onnx-win-cuda-v1': ['win32', 'x64', '8851acd04400cfddbc6c6cf81f35275c9c844330213bdfe85e76645e82248412'],
    'parakeet-onnx-linux-cpu-v1': ['linux', 'x64', 'fddea9f3f31b66ea312abc1e7afd92be3f420f00e70db70333acd2ec7e782f1f'],
    'parakeet-onnx-linux-cuda-v1': ['linux', 'x64', '7b9f7b1721ad3d1c759d0a6ca3864546377104b1b94754a6a2aa19beebc65f6d'],
    [require('../../src/main/transcription-engine-catalog').ADAPTERS.MACOS_METAL]: ['darwin', 'arm64', 'd83407bc2d9760c1b2bac6d667c535ba247bc80d4480308525db60d657bb17d5'],
  };
  for (const [adapterId, [platform, arch, runtimeLockId]] of Object.entries(DIGESTS)) {
    const target = { platform, arch, osRelease: '24.0.0' };
    const { request } = resolver.resolveTranscriptionRequest({ engine: 'parakeet', language: 'de', adapterId }, target);
    const stored = resolver.validateStoredRequest({ ...request, runtimeLockId }, target);
    assert.deepEqual([stored.ok, stored.request?.runtimeLockId], [true, request.runtimeLockId], adapterId);
    assert.equal(resolver.validateStoredRequest({ ...request, runtimeLockId: 'a'.repeat(64) }, target).ok, false);
  }
  for (const [platform, arch, device, cpuSupportsAvx2, runtimeId] of [
    ['win32', 'x64', 'cpu', true, 'crispasr-win-x64-cpu-avx2-v0.8.61'], ['win32', 'x64', 'cpu', false, 'crispasr-win-x64-cpu-legacy-v0.8.61'],
    ['win32', 'x64', 'cuda', true, 'crispasr-win-x64-cuda13-v0.8.61'], ['linux', 'x64', 'cpu', true, 'crispasr-linux-x64-cpu-avx2-v0.8.61'],
    ['linux', 'x64', 'cpu', false, 'crispasr-linux-x64-cpu-legacy-v0.8.61'], ['linux', 'x64', 'cuda', true, 'crispasr-linux-x64-cuda13-v0.8.61'],
    ['darwin', 'arm64', 'metal', false, 'crispasr-macos-arm64-metal-v0.8.61'],
  ]) {
    const target = { platform, arch, cpuSupportsAvx2 };
    const { request } = resolver.resolveTranscriptionRequest({ engine: 'qwen3-asr', language: 'fa', device }, target);
    const stored = resolver.validateStoredRequest({ ...request, runtimeId }, target);
    assert.deepEqual([stored.ok, stored.request?.runtimeId], [true, request.runtimeId], runtimeId);
  }
});
