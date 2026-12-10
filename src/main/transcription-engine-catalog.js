'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { LINUX_CUDA12_RUNTIME_CATALOG } = require('../main-process/linux-cuda-runtime-catalog');

const ENGINE_WHISPER = 'whisper';
const ENGINE_PARAKEET = 'parakeet';
const PARAKEET_MODEL_ID = 'parakeet-tdt-0.6b-v3';
const LEGACY_PARAKEET_MODEL_ID = 'parakeet-tdt-0.6b-v2';
const LEGACY_PARAKEET_MODEL_REVISIONS = Object.freeze([
  '0bbb45a3365852604aef28b538a8f066f4ccaa85',
  '8ae155301e23d820d82aa60d24817c900e69e487',
]);
const PARAKEET_SUPPORTED_LANGUAGES = Object.freeze([
  'bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu',
  'it', 'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk',
]);
const BOUNDARY_POLICY = 'parakeet-boundaries-v1';
const EXECUTION_PRECISION = 'float32';
const EXECUTION_PRECISION_INT8 = 'int8';
const SCHEMA_VERSION = 1;

const ADAPTERS = Object.freeze({
  WINDOWS_CUDA: 'parakeet-onnx-win-cuda-v1',
  WINDOWS_CPU: 'parakeet-onnx-win-cpu-v1',
  LINUX_CUDA: 'parakeet-onnx-linux-cuda-v1',
  LINUX_CPU: 'parakeet-onnx-linux-cpu-v1',
  MACOS_METAL: 'parakeet-mlx-metal-v1',
});

const ONNX_MODEL_REVISION = '8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce';
const ONNX_MODEL_REPOSITORY = 'istupakov/parakeet-tdt-0.6b-v3-onnx';
const VAD_REVISION = 'b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6';
const VAD_REPOSITORY = 'istupakov/silero-vad-onnx';
const MLX_MODEL_REVISION = 'ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15';
const MLX_MODEL_REPOSITORY = 'mlx-community/parakeet-tdt-0.6b-v3';

const ONNX_MODEL_FILES = Object.freeze([
  Object.freeze({ path: 'config.json', sizeBytes: 97, sha256: '666903c76b9798caf2c210afd4f6cd60b08a8dbf9800ec8d7a3bc0d2148ac466' }),
  Object.freeze({ path: 'vocab.txt', sizeBytes: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' }),
  Object.freeze({ path: 'nemo128.onnx', sizeBytes: 139764, sha256: 'a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f' }),
  Object.freeze({ path: 'decoder_joint-model.onnx', sizeBytes: 72520893, sha256: 'e978ddf6688527182c10fde2eb4b83068421648985ef23f7a86be732be8706c1' }),
  Object.freeze({ path: 'encoder-model.onnx', sizeBytes: 41770866, sha256: '98a74b21b4cc0017c1e7030319a4a96f4a9506e50f0708f3a516d02a77c96bb1' }),
  Object.freeze({ path: 'encoder-model.onnx.data', sizeBytes: 2435420160, sha256: '9a22d372c51455c34f13405da2520baefb7125bd16981397561423ed32d24f36' }),
]);

const ONNX_INT8_MODEL_FILES = Object.freeze([
  Object.freeze({ path: 'config.json', sizeBytes: 97, sha256: '666903c76b9798caf2c210afd4f6cd60b08a8dbf9800ec8d7a3bc0d2148ac466' }),
  Object.freeze({ path: 'vocab.txt', sizeBytes: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' }),
  Object.freeze({ path: 'nemo128.onnx', sizeBytes: 139764, sha256: 'a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f' }),
  Object.freeze({ path: 'decoder_joint-model.int8.onnx', sizeBytes: 18202004, sha256: 'eea7483ee3d1a30375daedc8ed83e3960c91b098812127a0d99d1c8977667a70' }),
  Object.freeze({ path: 'encoder-model.int8.onnx', sizeBytes: 652183999, sha256: '6139d2fa7e1b086097b277c7149725edbab89cc7c7ae64b23c741be4055aff09' }),
]);

const VAD_FILES = Object.freeze([
  Object.freeze({ path: 'silero_vad.onnx', sizeBytes: 2327524, sha256: '1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3' }),
]);

const MLX_MODEL_FILES = Object.freeze([
  Object.freeze({ path: 'config.json', sizeBytes: 244093, sha256: 'f320f1292511f34ec47f513755fe20fd01dbfc09a925d42730e66059a6e1ef4c' }),
  Object.freeze({ path: 'model.safetensors', sizeBytes: 2508288736, sha256: '05e01c7f396c298cf7d23f61da7b504adeab698f0aaeafd9c82d198625464592' }),
]);

const REQUIRED_WHEEL_HASHES = Object.freeze({
  [ADAPTERS.LINUX_CUDA]: Object.freeze({
    'onnx-asr': '5e7ceca454609819ea7833f61e2302e0c8f6ece4f8a78b66c5daba53cb51de4a',
    'onnxruntime-gpu': '1e8f75af5da07329d0c3a5006087f4051d8abd133b4be7c9bae8cdab7bea4c26',
    'nvidia-cublas-cu12': 'e4f53a8ca8c5d6e8c492d0d0a3d565ecb59a751b19cfdaa4f6da0ab2104c1702',
    'nvidia-cudnn-cu12': 'ce8603d4ea88d134be5a92c5e0833d513bea1ce0ee4bbc5d649fcb8718d51cbf',
    'nvidia-cuda-runtime-cu12': '25bba2dfb01d48a9b59ca474a1ac43c6ebf7011f1b0b8cc44f54eb6ac48a96c3',
    'nvidia-cuda-nvrtc-cu12': '210cf05005a447e29214e9ce50851e83fc5f4358df8b453155d5e1918094dcb4',
    'nvidia-cufft-cu12': 'c67884f2a7d276b4b80eb56a79322a95df592ae5e765cf1243693365ccab4e28',
    'nvidia-curand-cu12': '49b274db4780d421bd2ccd362e1415c13887c53c214f0d4b761752b8f9f6aa1e',
    'nvidia-nvjitlink-cu12': 'e3f1171dbdc83c5932a45f0f4c99180a70de9bd2718c1ab77d14104f6d7147f9',
    numpy: '824025655df929268bfe6b47ed91a00d14209a6f760847cf150be446829e1ce4',
    protobuf: '89f23aa53c24553a2416fd4fd1ec06f74fa42b14b546d8883128813f775bbfd2',
    flatbuffers: '7634f50c427838bb021c2d66a3d1168e9d199b0607e6329399f04846d42e20b4',
    packaging: '81383611a09c1bc0b08b76e0fd5829d7c6824c65b27a6aee339da133f4233ea2',
    coloredlogs: '612ee75c546f53e92e70049c9dbfcc18c935a2b9a53b66085ce9ef6a6e5c0934',
    humanfriendly: '1697e1a8a8f550fd43c2865cd84542fc175a61dcb779b6fee18cf6b6ccba1477',
    sympy: 'e091cc3e99d2141a0ba2847328f5479b05d94a6635cb96148ccb3f34671bd8f5',
    mpmath: 'a0b2b9fe80bbcd81a6647ff13108738cfb482d481d826cc0e02f5b35e5c88d2c',
  }),
  [ADAPTERS.WINDOWS_CUDA]: Object.freeze({
    'onnxruntime-gpu': '7f1b3f49e5e126b99e23ec86b4203db41c2a911f6165f7624f2bc8267aaca767',
    'nvidia-cudnn-cu12': '010abb90f513fc6e2b6e9278d56f594b87922fff80737434ab415da609db8311',
  }),
  [ADAPTERS.WINDOWS_CPU]: Object.freeze({
    'onnx-asr': '5e7ceca454609819ea7833f61e2302e0c8f6ece4f8a78b66c5daba53cb51de4a',
  }),
  [ADAPTERS.LINUX_CPU]: Object.freeze({
    'onnx-asr': '5e7ceca454609819ea7833f61e2302e0c8f6ece4f8a78b66c5daba53cb51de4a',
  }),
  [ADAPTERS.MACOS_METAL]: Object.freeze({
    'parakeet-mlx': '8055de83bb75097d3286ce68168356db9abe72431bd8c0b719bc5661ec5b2f0c',
    mlx: '4e073e8a5668bb957dbee82a571e7c8379bcd75f0a24a986228d661ab90bcd05',
    'mlx-metal': 'c662c3543b9c5da2cbe121269cdf099d14447a48dac2d4d3e96965df3629c787',
  }),
});

const LOCK_FILE_NAMES = Object.freeze({
  [ADAPTERS.WINDOWS_CUDA]: 'windows-cuda.lock.json',
  [ADAPTERS.WINDOWS_CPU]: 'windows-cpu.lock.json',
  [ADAPTERS.LINUX_CUDA]: 'linux-cuda.lock.json',
  [ADAPTERS.LINUX_CPU]: 'linux-cpu.lock.json',
  [ADAPTERS.MACOS_METAL]: 'macos-metal.lock.json',
});

const TARGETS = Object.freeze([
  Object.freeze({ platform: 'win32', arch: 'x64', adapterId: ADAPTERS.WINDOWS_CUDA, device: 'cuda' }),
  Object.freeze({ platform: 'win32', arch: 'x64', adapterId: ADAPTERS.WINDOWS_CPU, device: 'cpu' }),
  Object.freeze({ platform: 'linux', arch: 'x64', adapterId: ADAPTERS.LINUX_CUDA, device: 'cuda' }),
  Object.freeze({ platform: 'linux', arch: 'x64', adapterId: ADAPTERS.LINUX_CPU, device: 'cpu' }),
  Object.freeze({ platform: 'darwin', arch: 'arm64', adapterId: ADAPTERS.MACOS_METAL, device: 'metal', minimumOsMajor: 14 }),
]);

// The base adapter needs no optional GPU runtime: CPU int8 on Windows/Linux and
// MLX on Apple Silicon. Direct builds bundle its runtime (H-1), so first run
// downloads only model and VAD weights.
const BASE_ADAPTERS = Object.freeze({
  'win32:x64': ADAPTERS.WINDOWS_CPU,
  'linux:x64': ADAPTERS.LINUX_CPU,
  'darwin:arm64': ADAPTERS.MACOS_METAL,
});

// AvaNevis's Linux managed CUDA 12 tree, shared by Speaker ID and Summaries &
// Chat. Parakeet keeps its own pinned runtime outside it.
const MANAGED_CUDA12_ROOT = 'ai-addons/cuda/python';
const SPEAKRS_ORT_MARKERS = Object.freeze(['onnxruntime-1.27.1', 'libonnxruntime.so.1.27.1']);

function freezeDeep(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  for (const nested of Object.values(value)) {
    freezeDeep(nested);
  }
  return Object.freeze(value);
}

function isPinnedSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function lockFailure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function managedCuda12CudnnWheel() {
  return (LINUX_CUDA12_RUNTIME_CATALOG.wheels || []).find((wheel) => wheel.packageName === 'nvidia-cudnn-cu12') || null;
}

function filesMatch(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    return false;
  }
  return expected.every((file, index) => {
    const candidate = actual[index];
    return candidate
      && candidate.path === file.path
      && candidate.sizeBytes === file.sizeBytes
      && candidate.sha256 === file.sha256;
  });
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function canonicalLockDigest(lock) {
  const payload = {
    adapterId: lock.adapterId,
    executionPrecision: lock.executionPrecision || EXECUTION_PRECISION,
    modelRevision: lock.model && lock.model.revision,
    vadRevision: lock.vad ? lock.vad.revision : null,
    wheels: (lock.wheels || []).map((wheel) => ({
      fileName: wheel.fileName,
      sha256: wheel.sha256,
      sizeBytes: wheel.sizeBytes,
    })),
  };
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function assertNoSharedCudnn(wheel) {
  const managed = managedCuda12CudnnWheel();
  const haystack = `${wheel.packageName || ''} ${wheel.version || ''} ${wheel.fileName || ''} ${wheel.url || ''} ${wheel.sha256 || ''}`;
  if (wheel.version === '9.22.0.52' || haystack.includes('9.22.0.52')) {
    throw lockFailure('LOCK_SHARED_CUDNN', 'Parakeet must not pin the managed CUDA 12 cuDNN 9.22.0.52.');
  }
  if (managed && wheel.sha256 === managed.sha256) {
    throw lockFailure('LOCK_SHARED_CUDNN', 'Parakeet must not reuse the managed CUDA 12 cuDNN wheel hash.');
  }
  if (String(wheel.url || '').includes(MANAGED_CUDA12_ROOT)) {
    throw lockFailure('LOCK_SHARED_CUDNN', 'Parakeet wheel URL must not point at the managed CUDA 12 tree.');
  }
}

function assertWheelClosed(wheel, adapterId) {
  if (!wheel || typeof wheel !== 'object') {
    throw lockFailure('LOCK_WHEEL_INCOMPLETE', 'Parakeet lock wheel is missing.');
  }
  const fileName = String(wheel.fileName || '');
  const packageName = String(wheel.packageName || '');
  const identity = `${packageName} ${wheel.version || ''} ${fileName}`.toLowerCase();
  if (!fileName.endsWith('.whl') || fileName.endsWith('.tar.gz') || fileName.endsWith('.zip')) {
    throw lockFailure('LOCK_SDIST', `Parakeet lock refuses non-wheel artifact ${fileName || packageName}.`);
  }
  if (/cu13|cuda[-_]?13|cudnn[-_]?cu13/.test(identity)) {
    throw lockFailure('LOCK_CUDA13', `Parakeet lock refuses CUDA 13 artifact ${fileName || packageName}.`);
  }
  for (const marker of SPEAKRS_ORT_MARKERS) {
    if (identity.includes(marker)) {
      throw lockFailure('LOCK_SHARED_ORT', 'Parakeet lock must not use the Speakrs ONNX Runtime tree.');
    }
  }
  if (!isPinnedSha256(wheel.sha256) || !Number.isInteger(wheel.sizeBytes) || wheel.sizeBytes <= 0) {
    throw lockFailure('LOCK_MISSING_HASH', `Parakeet wheel is missing a size or SHA-256: ${fileName || packageName}.`);
  }
  if (!String(wheel.url || '').startsWith('https://files.pythonhosted.org/')) {
    throw lockFailure('LOCK_URL', `Parakeet wheel URL must be a direct PyPI object: ${fileName || packageName}.`);
  }
  if (!String(wheel.license || '').trim()) {
    throw lockFailure('LOCK_LICENSE', `Parakeet wheel is missing a license: ${fileName || packageName}.`);
  }
  if (!Array.isArray(wheel.extractedFiles) || wheel.extractedFiles.length === 0) {
    throw lockFailure('LOCK_MISSING_HASH', `Parakeet wheel is missing extracted-file hashes: ${fileName || packageName}.`);
  }
  for (const extracted of wheel.extractedFiles) {
    const member = String(extracted && extracted.path || '');
    if (!member || member.startsWith('/') || member.split('/').includes('..')) {
      throw lockFailure('LOCK_PATH', `Parakeet extracted path is unsafe: ${member || fileName}.`);
    }
    if (member === MANAGED_CUDA12_ROOT || member.startsWith(`${MANAGED_CUDA12_ROOT}/`)) {
      throw lockFailure('LOCK_SHARED_CUDNN', 'Parakeet extracted files must not live in the managed CUDA 12 tree.');
    }
    if (!isPinnedSha256(extracted.sha256) || !Number.isInteger(extracted.sizeBytes) || extracted.sizeBytes < 0) {
      throw lockFailure('LOCK_MISSING_HASH', `Parakeet extracted file is missing a hash: ${member}.`);
    }
  }
  if (packageName === 'nvidia-cudnn-cu12' && wheel.version !== '9.26.0.51') {
    throw lockFailure('LOCK_SHARED_CUDNN', 'Parakeet cuDNN must be the isolated 9.26.0.51 pin.');
  }
  if (packageName === 'onnxruntime-gpu' && wheel.version !== '1.23.2') {
    throw lockFailure('LOCK_ORT', 'Parakeet ONNX Runtime GPU must stay pinned to 1.23.2.');
  }
  assertNoSharedCudnn(wheel);
  const required = REQUIRED_WHEEL_HASHES[adapterId] && REQUIRED_WHEEL_HASHES[adapterId][packageName];
  if (required && wheel.sha256 !== required) {
    throw lockFailure('LOCK_HASH_MISMATCH', `Parakeet wheel hash drifted for ${packageName}.`);
  }
}

function parseWheelFileName(fileName) {
  const match = /^(.+?)-([^-]+)(?:-\d[^-]*)?-([^-]+)-([^-]+)-([^-]+)\.whl$/.exec(String(fileName || ''));
  if (!match) {
    return null;
  }
  return {
    distribution: match[1],
    version: match[2],
    pythonTag: match[3],
    abiTag: match[4],
    platformTag: match[5],
  };
}

function cpythonTag(tag) {
  const match = /^cp(\d)(\d+)$/.exec(tag);
  if (!match) {
    return null;
  }
  return { major: Number(match[1]), minor: Number(match[2]) };
}

function platformTagMatches(tag, platform, arch) {
  if (tag === 'any') {
    return true;
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return /^macosx_\d+_\d+_(?:arm64|universal2)$/.test(tag);
  }
  if (platform === 'win32' && arch === 'x64') {
    return tag === 'win_amd64';
  }
  if (platform === 'linux' && arch === 'x64') {
    return /^(?:manylinux_\d+_\d+|manylinux\d+|linux)_x86_64$/.test(tag);
  }
  return false;
}

function wheelTagsMatchTarget(parsed, target) {
  const python = String(target && target.python || '');
  const [majorText, minorText] = python.split('.');
  const major = Number(majorText);
  const minor = Number(minorText);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) {
    return false;
  }
  const pyTags = parsed.pythonTag.split('.');
  const abiTags = parsed.abiTag.split('.');
  const platformTags = parsed.platformTag.split('.');
  if (!platformTags.some((tag) => platformTagMatches(tag, target.platform, target.arch))) {
    return false;
  }
  const exact = `cp${major}${minor}`;
  if (abiTags.includes('none') && (pyTags.includes(`py${major}`) || pyTags.includes(exact))) {
    return true;
  }
  if (abiTags.includes(exact) && pyTags.includes(exact)) {
    return true;
  }
  if (abiTags.includes('abi3')) {
    return pyTags.some((tag) => {
      const version = cpythonTag(tag);
      return version && version.major === major && version.minor <= minor;
    });
  }
  return false;
}

function assertWheelTargetCompatible(fileName, target) {
  const parsed = parseWheelFileName(fileName);
  const python = target && target.python ? target.python : 'target';
  const platform = target && target.platform ? target.platform : 'target';
  const arch = target && target.arch ? target.arch : '';
  if (!parsed || !wheelTagsMatchTarget(parsed, target || {})) {
    throw lockFailure(
      'LOCK_WHEEL_TARGET',
      `Parakeet wheel ${fileName} is not compatible with CPython ${python} on ${platform} ${arch}.`,
    );
  }
}

function assertParakeetLockIntegrity(lock) {
  if (!lock || lock.schemaVersion !== SCHEMA_VERSION) {
    throw lockFailure('LOCK_SCHEMA', 'Parakeet lock schema is not version 1.');
  }
  if (!Object.values(ADAPTERS).includes(lock.adapterId)) {
    throw lockFailure('LOCK_ADAPTER', 'Parakeet lock adapter is unknown.');
  }
  if (lock.executionPrecision !== EXECUTION_PRECISION && lock.executionPrecision !== EXECUTION_PRECISION_INT8) {
    throw lockFailure('LOCK_PRECISION', 'Parakeet execution precision must be float32 or int8.');
  }
  if (!Array.isArray(lock.wheels) || lock.wheels.length === 0) {
    throw lockFailure('LOCK_WHEEL_INCOMPLETE', 'Parakeet lock has no wheels.');
  }
  const names = new Set();
  for (const wheel of lock.wheels) {
    assertWheelClosed(wheel, lock.adapterId);
    assertWheelTargetCompatible(wheel.fileName, lock);
    if (names.has(wheel.packageName)) {
      throw lockFailure('LOCK_WHEEL_INCOMPLETE', `Duplicate Parakeet wheel ${wheel.packageName}.`);
    }
    names.add(wheel.packageName);
  }
  const requiredHashes = REQUIRED_WHEEL_HASHES[lock.adapterId] || {};
  for (const packageName of Object.keys(requiredHashes)) {
    if (!names.has(packageName)) {
      throw lockFailure('LOCK_WHEEL_INCOMPLETE', `Parakeet lock is missing ${packageName}.`);
    }
  }
  if (lock.adapterId === ADAPTERS.MACOS_METAL) {
    if (lock.platform !== 'darwin' || lock.arch !== 'arm64' || lock.device !== 'metal' || lock.cudaMajor != null) {
      throw lockFailure('LOCK_TARGET', 'macOS Parakeet lock must target arm64 Metal.');
    }
    if (lock.decoding !== 'greedy' || lock.attention !== 'full') {
      throw lockFailure('LOCK_DECODING', 'macOS Parakeet decoding must stay greedy full attention.');
    }
    if (lock.vad != null) {
      throw lockFailure('LOCK_VAD', 'macOS Parakeet does not use the ONNX VAD.');
    }
    if (!lock.model || lock.model.repository !== MLX_MODEL_REPOSITORY || lock.model.revision !== MLX_MODEL_REVISION) {
      throw lockFailure('LOCK_REVISION', 'macOS Parakeet model revision is not the pinned MLX tree.');
    }
    if (!filesMatch(lock.model.files, MLX_MODEL_FILES)) {
      throw lockFailure('LOCK_REVISION', 'macOS Parakeet model files do not match the pinned MLX tree.');
    }
    for (const packageName of ['mlx', 'mlx-metal']) {
      const wheel = lock.wheels.find((item) => item.packageName === packageName);
      if (!wheel || !wheel.fileName.includes('macosx_14_0_arm64')) {
        throw lockFailure('LOCK_TARGET', `${packageName} must use a macOS 14 arm64 wheel.`);
      }
    }
    if (lock.executionPrecision !== EXECUTION_PRECISION) {
      throw lockFailure('LOCK_PRECISION', 'macOS Parakeet execution precision must be float32.');
    }
    const parakeetWheel = lock.wheels.find((item) => item.packageName === 'parakeet-mlx');
    if (!parakeetWheel || parakeetWheel.version !== '0.8.0') {
      throw lockFailure('LOCK_TARGET', 'parakeet-mlx must stay pinned to 0.8.0.');
    }
  } else if (lock.adapterId === ADAPTERS.WINDOWS_CPU || lock.adapterId === ADAPTERS.LINUX_CPU) {
    const expectedPlatform = lock.adapterId === ADAPTERS.WINDOWS_CPU ? 'win32' : 'linux';
    if (
      lock.platform !== expectedPlatform
      || lock.arch !== 'x64'
      || lock.device !== 'cpu'
      || lock.cudaMajor != null
      || lock.executionPrecision !== EXECUTION_PRECISION_INT8
    ) {
      throw lockFailure('LOCK_TARGET', 'CPU ONNX Parakeet locks must target cpu int8 without CUDA.');
    }
    if (lock.usesBundledOnnxRuntime !== true) {
      throw lockFailure('LOCK_TARGET', 'CPU ONNX Parakeet locks must use bundled ONNX Runtime.');
    }
    if (!lock.model || lock.model.repository !== ONNX_MODEL_REPOSITORY || lock.model.revision !== ONNX_MODEL_REVISION) {
      throw lockFailure('LOCK_REVISION', 'ONNX Parakeet model revision is not the pinned community tree.');
    }
    if (!filesMatch(lock.model.files, ONNX_INT8_MODEL_FILES)) {
      throw lockFailure('LOCK_REVISION', 'ONNX Parakeet int8 model files do not match the pinned community tree.');
    }
    if (!lock.vad || lock.vad.repository !== VAD_REPOSITORY || lock.vad.revision !== VAD_REVISION) {
      throw lockFailure('LOCK_VAD', 'ONNX Parakeet VAD revision is not the pinned Silero tree.');
    }
    if (!filesMatch(lock.vad.files, VAD_FILES)) {
      throw lockFailure('LOCK_VAD', 'ONNX Parakeet VAD file does not match the pinned Silero tree.');
    }
    for (const wheel of lock.wheels) {
      const pkg = String(wheel.packageName || '').toLowerCase();
      if (pkg === 'onnxruntime-gpu' || pkg.startsWith('nvidia-') || /cuda|cudnn|cublas|cufft|curand|nvrtc|nvjitlink/.test(pkg)) {
        throw lockFailure('LOCK_TARGET', `CPU Parakeet lock must not include GPU/NVIDIA wheel ${wheel.packageName}.`);
      }
    }
    const onnxAsrWheel = lock.wheels.find((item) => item.packageName === 'onnx-asr');
    if (!onnxAsrWheel || onnxAsrWheel.version !== '0.12.0' || lock.wheels.length !== 1) {
      throw lockFailure('LOCK_WHEEL_INCOMPLETE', 'CPU Parakeet lock must pin only onnx-asr 0.12.0.');
    }
  } else {
    if (lock.device !== 'cuda' || lock.cudaMajor !== 12 || lock.executionPrecision !== 'float32') {
      throw lockFailure('LOCK_TARGET', 'ONNX Parakeet locks must target CUDA 12 float32.');
    }
    if (!lock.model || lock.model.repository !== ONNX_MODEL_REPOSITORY || lock.model.revision !== ONNX_MODEL_REVISION) {
      throw lockFailure('LOCK_REVISION', 'ONNX Parakeet model revision is not the pinned community tree.');
    }
    if (!filesMatch(lock.model.files, ONNX_MODEL_FILES)) {
      throw lockFailure('LOCK_REVISION', 'ONNX Parakeet model files do not match the pinned community tree.');
    }
    if (!lock.vad || lock.vad.repository !== VAD_REPOSITORY || lock.vad.revision !== VAD_REVISION) {
      throw lockFailure('LOCK_VAD', 'ONNX Parakeet VAD revision is not the pinned Silero tree.');
    }
    if (!filesMatch(lock.vad.files, VAD_FILES)) {
      throw lockFailure('LOCK_VAD', 'ONNX Parakeet VAD file does not match the pinned Silero tree.');
    }
    if (lock.adapterId === ADAPTERS.WINDOWS_CUDA && !names.has('pyreadline3')) {
      throw lockFailure('LOCK_WHEEL_INCOMPLETE', 'Windows Parakeet lock must include pyreadline3.');
    }
    if (lock.adapterId === ADAPTERS.LINUX_CUDA && names.has('pyreadline3')) {
      throw lockFailure('LOCK_WHEEL_INCOMPLETE', 'Linux Parakeet lock must not include pyreadline3.');
    }
  }
  if (lock.model.id !== PARAKEET_MODEL_ID) {
    throw lockFailure('LOCK_REVISION', 'Parakeet model id drifted.');
  }
  if (canonicalLockDigest(lock) !== lock.lockDigest) {
    throw lockFailure('LOCK_DIGEST', 'Parakeet lock digest does not match its wheel closure.');
  }
  return lock;
}

function locksDirectory() {
  return path.join(__dirname, '..', '..', 'build', 'parakeet');
}

const loadedLocks = new Map();

function loadLock(adapterId) {
  if (loadedLocks.has(adapterId)) {
    return loadedLocks.get(adapterId);
  }
  const fileName = LOCK_FILE_NAMES[adapterId];
  if (!fileName) {
    throw lockFailure('LOCK_ADAPTER', `Unknown Parakeet adapter ${adapterId}.`);
  }
  const raw = JSON.parse(fs.readFileSync(path.join(locksDirectory(), fileName), 'utf8'));
  const lock = freezeDeep(assertParakeetLockIntegrity(raw));
  loadedLocks.set(adapterId, lock);
  return lock;
}

function listSupportedTargets() {
  return TARGETS.map((target) => ({ ...target }));
}

function resolveAdaptersForTarget({ platform, arch, osRelease } = {}) {
  const normalizedPlatform = String(platform || '');
  const normalizedArch = String(arch || '');
  const matches = TARGETS.filter((target) => target.platform === normalizedPlatform && target.arch === normalizedArch);
  if (matches.length === 0) {
    return [];
  }
  const results = [];
  for (const match of matches) {
    if (match.minimumOsMajor && osRelease != null && osRelease !== '') {
      const major = Number.parseInt(String(osRelease).split('.')[0], 10);
      if (!Number.isFinite(major) || major < match.minimumOsMajor) {
        continue;
      }
    }
    results.push({
      adapterId: match.adapterId,
      device: match.device,
      platform: match.platform,
      arch: match.arch,
    });
  }
  return results;
}

function resolveAdapterForTarget({ platform, arch, osRelease, device } = {}) {
  const normalizedPlatform = String(platform || '');
  const normalizedArch = String(arch || '');
  const matches = TARGETS.filter((target) => target.platform === normalizedPlatform && target.arch === normalizedArch);
  if (matches.length === 0) {
    return {
      ok: false,
      code: 'PARAKEET_UNSUPPORTED_TARGET',
      message: unsupportedTargetMessage(normalizedPlatform, normalizedArch),
    };
  }
  let match;
  const normalizedDevice = device == null ? '' : String(device).trim().toLowerCase();
  if (normalizedPlatform === 'darwin' && normalizedArch === 'arm64') {
    match = matches[0];
  } else if (normalizedDevice === 'cuda') {
    match = matches.find((target) => target.device === 'cuda') || matches[0];
  } else if (!normalizedDevice || normalizedDevice === 'cpu') {
    // No device or CPU: the base adapter. A GPU adapter is chosen only when the
    // caller asks for it explicitly or has proved its runtime is set up.
    match = matches.find((target) => target.adapterId === BASE_ADAPTERS[`${normalizedPlatform}:${normalizedArch}`])
      || matches[0];
  } else {
    return {
      ok: false,
      code: 'PARAKEET_SELECTION_UNAVAILABLE',
      message: `Unsupported Parakeet device "${normalizedDevice}" for ${normalizedPlatform} ${normalizedArch}.`,
    };
  }
  if (match.minimumOsMajor && osRelease != null && osRelease !== '') {
    const major = Number.parseInt(String(osRelease).split('.')[0], 10);
    if (!Number.isFinite(major) || major < match.minimumOsMajor) {
      return {
        ok: false,
        code: 'PARAKEET_UNSUPPORTED_TARGET',
        message: 'Parakeet requires macOS 14 or newer on Apple Silicon.',
      };
    }
  }
  return {
    ok: true,
    adapterId: match.adapterId,
    device: match.device,
    platform: match.platform,
    arch: match.arch,
  };
}

function getBaseAdapterId({ platform, arch } = {}) {
  return BASE_ADAPTERS[`${String(platform || '')}:${String(arch || '')}`] || null;
}

function isBaseAdapter(adapterId) {
  return Object.values(BASE_ADAPTERS).includes(adapterId);
}

function unsupportedTargetMessage(platform, arch) {
  if (platform === 'darwin') {
    return 'Parakeet requires Apple Silicon (arm64) on macOS 14 or newer.';
  }
  if (platform === 'win32') {
    return 'Parakeet requires Windows 10/11 x64.';
  }
  if (platform === 'linux') {
    return 'Parakeet requires Linux x86_64.';
  }
  return `Parakeet is not available on ${platform || 'this'} ${arch || 'system'}.`;
}

function modelRelativeDir(revision, executionPrecision = EXECUTION_PRECISION) {
  const suffix = executionPrecision === EXECUTION_PRECISION_INT8
    ? `${String(revision || '')}-int8`
    : String(revision || '');
  return path.posix.join('ai-addons/models/transcription/parakeet', suffix);
}

function runtimeRelativeDir(adapterId, lockDigest) {
  return path.posix.join('ai-addons/runtimes/parakeet', String(adapterId || ''), String(lockDigest || ''));
}

function getAdapterSpec(adapterId) {
  const lock = loadLock(adapterId);
  const target = TARGETS.find((item) => item.adapterId === adapterId);
  return freezeDeep({
    adapterId,
    engine: ENGINE_PARAKEET,
    modelId: PARAKEET_MODEL_ID,
    device: target.device,
    platform: target.platform,
    arch: target.arch,
    artifactRevision: lock.model.revision,
    runtimeLockId: lock.lockDigest,
    boundaryPolicy: BOUNDARY_POLICY,
    executionPrecision: lock.executionPrecision,
    usesBundledOnnxRuntime: Boolean(lock.usesBundledOnnxRuntime),
    modelRepository: lock.model.repository,
    modelRelativeDir: modelRelativeDir(lock.model.revision, lock.executionPrecision),
    runtimeRelativeDir: runtimeRelativeDir(adapterId, lock.lockDigest),
    lock,
  });
}

module.exports = {
  ADAPTERS,
  BASE_ADAPTERS,
  BOUNDARY_POLICY,
  ENGINE_PARAKEET,
  ENGINE_WHISPER,
  EXECUTION_PRECISION,
  EXECUTION_PRECISION_INT8,
  LEGACY_PARAKEET_MODEL_ID,
  LEGACY_PARAKEET_MODEL_REVISIONS,
  MLX_MODEL_FILES,
  MLX_MODEL_REVISION,
  ONNX_INT8_MODEL_FILES,
  ONNX_MODEL_FILES,
  ONNX_MODEL_REVISION,
  PARAKEET_MODEL_ID,
  PARAKEET_SUPPORTED_LANGUAGES,
  TARGETS,
  VAD_REVISION,
  MANAGED_CUDA12_ROOT,
  assertParakeetLockIntegrity,
  assertWheelTargetCompatible,
  canonicalLockDigest,
  parseWheelFileName,
  getAdapterSpec,
  getBaseAdapterId,
  isBaseAdapter,
  listSupportedTargets,
  loadLock,
  modelRelativeDir,
  resolveAdapterForTarget,
  resolveAdaptersForTarget,
  runtimeRelativeDir,
};
