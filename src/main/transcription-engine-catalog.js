'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { LINUX_CUDA12_RUNTIME_CATALOG } = require('../main-process/linux-cuda-runtime-catalog');
const {
  ENGINE_QWEN3_ASR,
  QWEN3_ASR_BOUNDARY_POLICY,
  QWEN3_ASR_DEFAULT_MODEL_ID,
  QWEN3_ASR_MAX_CONTEXT_CHARS,
  QWEN3_ASR_MODELS,
  QWEN3_ASR_SUPPORTED_LANGUAGES,
  QWEN3_ASR_VARIANTS,
} = require('./qwen3-asr-catalog');
const { ENGINE_PARAKEET, PARAKEET_MODEL_ID, PARAKEET_SUPPORTED_LANGUAGES } = require('../renderer/language-model-helpers');

const ENGINE_WHISPER = 'whisper';
const LEGACY_PARAKEET_MODEL_ID = 'parakeet-tdt-0.6b-v2';
const LEGACY_PARAKEET_MODEL_REVISIONS = Object.freeze([
  '0bbb45a3365852604aef28b538a8f066f4ccaa85',
  '8ae155301e23d820d82aa60d24817c900e69e487',
]);
const BOUNDARY_POLICY = 'parakeet-boundaries-v1';
const EXECUTION_PRECISION = 'float32';
const EXECUTION_PRECISION_INT8 = 'int8';
const EXECUTION_PRECISION_BFLOAT16 = 'bfloat16';
const SCHEMA_VERSION = 1;
// Parakeet GPU runtime pins (H-5): the PyPI onnxruntime-gpu 1.32.0 x86_64 wheels
// are the CUDA 13.0 build (libcudart.so.13 / cudart64_13.dll); cuDNN 9 for CUDA 13.
const PARAKEET_CUDA_MAJOR = 13;
const PARAKEET_ORT_GPU_VERSION = '1.32.0';
const PARAKEET_CUDNN_VERSION = '9.29.0.40';

const ADAPTERS = Object.freeze({
  WINDOWS_CUDA: 'parakeet-onnx-win-cuda-v1',
  WINDOWS_CPU: 'parakeet-onnx-win-cpu-v1',
  LINUX_CUDA: 'parakeet-onnx-linux-cuda-v1',
  LINUX_CPU: 'parakeet-onnx-linux-cpu-v1',
  MACOS_METAL: 'parakeet-mlx-metal-v1',
});

const ONNX_MODEL_REVISION = '12905fe4f1766394867ef901b8ef4673a1f4fe2b';
// Used through v0.5.0. Saved transcripts and queued jobs may still name it; Repair replaces
// the installed files. Download locations are in src/ai-addon/model-mirrors.json.
const PREVIOUS_ONNX_MODEL_REVISION = '8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce';
const ONNX_MODEL_REPOSITORY = 'istupakov/parakeet-tdt-0.6b-v3-onnx';
const VAD_REVISION = 'b3e3ee3cce4c11ceb63b1a0b229d916069c1ddf6';
const VAD_REPOSITORY = 'istupakov/silero-vad-onnx';
const MLX_MODEL_REVISION = 'ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15';
const MLX_MODEL_REPOSITORY = 'mlx-community/parakeet-tdt-0.6b-v3';

const ONNX_MODEL_FILES = Object.freeze([
  Object.freeze({ path: 'config.json', sizeBytes: 221, sha256: 'eaab520009b972fb278a2ecdadb80661031aac7d14cda8b23b6a89eefe1ddd1c' }),
  Object.freeze({ path: 'vocab.txt', sizeBytes: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' }),
  Object.freeze({ path: 'nemo128.onnx', sizeBytes: 138778, sha256: '52a876971ab68a567d3654ae5790234601146ca2808381204e00fdc5b99a3c07' }),
  Object.freeze({ path: 'decoder_joint-model.onnx', sizeBytes: 72520894, sha256: '71908bef686a06e9be1c75479cc9137bd577709ad1384bd197e432c1dc1da583' }),
  Object.freeze({ path: 'encoder-model.onnx', sizeBytes: 3410015, sha256: '81107a685fe531b58219307cc59d10028d9253c65eade7aafac4f5c1827c86e9' }),
  Object.freeze({ path: 'encoder-model.onnx.data', sizeBytes: 2476376064, sha256: '81b62fa5b3f59c1efa380f7f8cf7ad58b524b77b1a7a4885b0f215212d0fc949' }),
]);

const ONNX_INT8_MODEL_FILES = Object.freeze([
  Object.freeze({ path: 'config.json', sizeBytes: 221, sha256: 'eaab520009b972fb278a2ecdadb80661031aac7d14cda8b23b6a89eefe1ddd1c' }),
  Object.freeze({ path: 'vocab.txt', sizeBytes: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' }),
  Object.freeze({ path: 'nemo128.onnx', sizeBytes: 138778, sha256: '52a876971ab68a567d3654ae5790234601146ca2808381204e00fdc5b99a3c07' }),
  Object.freeze({ path: 'decoder_joint-model.int8.onnx', sizeBytes: 30045854, sha256: 'f47653b884df8e3ff8fb8153140398c2e3cbc76ef90d1265e2051041e6822c2c' }),
  Object.freeze({ path: 'encoder-model.int8.onnx', sizeBytes: 636386400, sha256: 'e8d4ad9e39f32d3fa75d7b688bd125fb9e4e471f84ef633254d8407982c80642' }),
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
    'onnxruntime-gpu': '98a4ec16dd3c39cff09f1fcbc11fe7cd8074d9953ee6ca3827d5c2847c2a92db',
    'nvidia-cublas': 'f174229685d908a1c98313d1ac6c9acb7e5072d6c8c3830c237deb8ea3789ad8',
    'nvidia-cuda-nvrtc': '6aa9dc4ff34175ec50027965859672e10adeab03aecf8b1cf67ca37b2764b313',
    'nvidia-cuda-runtime': '9b23c3a1cfd00e47ab730c5f74c5ae75521feb803bf4e65b7870e8b6bbff5f13',
    'nvidia-cudnn-cu13': '281e8733cf5fa4b43c062d39b4286a053567ac21f786de87a7c1794bd5e92c82',
    'nvidia-cufft': 'f56d38bf5c3bd3cb31328384f4070700fd145cce6e62efc3e39f587855cae4bc',
    'nvidia-curand': '7a1dc0a6779b2a2f16822b420f36b2c6b1e67efb9f498af913cd21a8acfda16b',
    'nvidia-nvjitlink': 'a5921ccc7a3b110952e60bfac6b4886d296f526d51c07beeef7e51113651dcf0',
    numpy: 'c48960d420e90cf305cb1fde0d4e6082cc90512cda87a9acf0b6e04e91cf4abe',
    protobuf: 'bd78ca54d30a0569dafd4230d20891906145c06a98343e83bf71b186fca81417',
    flatbuffers: 'd66fbef33012bcb895eed8254f91ced8c3d5ef4ed6019ae3fe96195edd53e6b3',
    packaging: '81383611a09c1bc0b08b76e0fd5829d7c6824c65b27a6aee339da133f4233ea2',
    coloredlogs: '612ee75c546f53e92e70049c9dbfcc18c935a2b9a53b66085ce9ef6a6e5c0934',
    humanfriendly: '4b81ab6caae69668d04ba85f5446bf193a96e98ecc585ed211043892e912ac87',
    sympy: 'e091cc3e99d2141a0ba2847328f5479b05d94a6635cb96148ccb3f34671bd8f5',
    mpmath: 'a0b2b9fe80bbcd81a6647ff13108738cfb482d481d826cc0e02f5b35e5c88d2c',
  }),
  [ADAPTERS.WINDOWS_CUDA]: Object.freeze({
    'onnxruntime-gpu': '03905e264ed72ac091b8b77acbfa7cc191cedf912c27c6fd26ee25e7b877b53b',
    'nvidia-cublas': 'd588500dea1bbb55139862456cfb9d869c984ffd408a28f04351a47f19eec3b0',
    'nvidia-cuda-nvrtc': '2c0103d6359b7e4cc772545e61cc0e0c7eb2cc5c20065bd6439293f20eea969f',
    'nvidia-cuda-runtime': '424d690b162ede9cfca058fb9f48a195d34cd67a424040a75fceb467b5caf9c8',
    'nvidia-cudnn-cu13': '62d58751d449331dd064c94935a8c89b39c8812b27c10b793e1c457f7a87b0c5',
    'nvidia-cufft': '4c14de5c90208d5d50c1e2edaa2be6777d9bc7938974a55add94606c0ce20ef7',
    'nvidia-curand': '8f74e097b9e3670f5caebf6fe244e89966bbbfb8c1b622da87f0be1b5e9adf1a',
    'nvidia-nvjitlink': '999db16f69b485ca0ce1c81fbdd28a308137662d8f6585790ab75b49510c83b8',
  }),
  [ADAPTERS.WINDOWS_CPU]: Object.freeze({
    'onnx-asr': '5e7ceca454609819ea7833f61e2302e0c8f6ece4f8a78b66c5daba53cb51de4a',
  }),
  [ADAPTERS.LINUX_CPU]: Object.freeze({
    'onnx-asr': '5e7ceca454609819ea7833f61e2302e0c8f6ece4f8a78b66c5daba53cb51de4a',
  }),
  [ADAPTERS.MACOS_METAL]: Object.freeze({
    'parakeet-mlx': '11625f3a01dc7255619355bbb8492c1f02b3cb13206ee8d059f8f621dab8d6ef',
    mlx: '0c5750e11d220126ee12feb91d592326c3b37675966df9b006da7e4ed9d038f4',
    'mlx-metal': 'fa23fed91f314ab5582aafc3aef731d16b4f0ac311322363fa604817cdbaa193',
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

// Explicit upgrade-compatibility aliases for prior lock digests of a runtime
// that ships inside the app, with the same model and package versions. On macOS
// v0.5.1 moved MLX from float32 to bfloat16 (second digest) and then from the
// CPython 3.13 to the 3.14 build of the same wheels. Saved pending/failed jobs and
// recovery handoffs normalize onto the active lock while unknown/foreign
// digests continue to fail closed with PARAKEET_SELECTION_UNAVAILABLE.
// The one of v0.5.5 differs only in httpx2 and httpcore2 (2.18.2, now 2.18.4), which no transcription uses.
// Windows/Linux CPU digests moved in v0.5.1 with the int8 model (ONNX_MODEL_REVISION).
const COMPATIBLE_RUNTIME_LOCK_ALIASES = Object.freeze({
  [ADAPTERS.WINDOWS_CPU]: Object.freeze(['bef26e4c2a92bc5dcbfa6b2710438504bf2287e8ce1cf270b6e8fb6059b10ebc']),
  [ADAPTERS.LINUX_CPU]: Object.freeze(['f3132fb200157aa8049aef2dca0c4d32803b45b5f294239891031a214e5fb290']),
  // v0.5.1 to v0.5.4: the same CUDA major, older packages.
  [ADAPTERS.WINDOWS_CUDA]: Object.freeze(['e0a81f95ed6073c00eb68a0e41a646b09a2fdfc93cfc703f856b144261cbaa35']),
  [ADAPTERS.LINUX_CUDA]: Object.freeze(['810110f2dd6b3eed1aba2dba39aa62d5e1bd8efc2095445ba44cafd3ce0208c0']),
  [ADAPTERS.MACOS_METAL]: Object.freeze([
    'f80912e27d21f83167a1dce222fed0612c61d48cdefe8f15829b0480c86207b7',
    '603f70ed8d522f267efcd6c535dc08593c617ba1cb2df8397d633fe78a46012b',
    '5e9c1506d671a51c33efffbd1876065bbc58c3b0b349c6653e6ed93a01838c95',
    'd83407bc2d9760c1b2bac6d667c535ba247bc80d4480308525db60d657bb17d5',
  ]),
});

/** True for the active model revision, or the one this release replaces through Repair. */
function isCompatibleModelRevision(revision, activeRevision) {
  return revision === activeRevision
    || (activeRevision === ONNX_MODEL_REVISION && revision === PREVIOUS_ONNX_MODEL_REVISION);
}

function isCompatibleRuntimeLockId(adapterId, runtimeLockId, activeLockId) {
  const candidate = String(runtimeLockId == null ? '' : runtimeLockId).trim().toLowerCase();
  const expected = String(activeLockId == null ? '' : activeLockId).trim().toLowerCase();
  if (!candidate || !expected) {
    return false;
  }
  if (candidate === expected) {
    return true;
  }
  const aliases = COMPATIBLE_RUNTIME_LOCK_ALIASES[adapterId];
  return Array.isArray(aliases) && aliases.includes(candidate);
}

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
  // The Linux managed CUDA 12 tree (Speaker ID, Summaries & Chat) stays CUDA 12
  // until H-6/H-7; Parakeet's CUDA 13 runtime must never borrow its wheels.
  if ((LINUX_CUDA12_RUNTIME_CATALOG.wheels || []).some((item) => item.sha256 === wheel.sha256)) {
    throw lockFailure('LOCK_SHARED_CUDNN', 'Parakeet must not reuse a managed CUDA 12 tree wheel.');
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
  // Decision C1: no CUDA 12 path remains for anything the user installs.
  if (/cu12|cuda[-_]?12|cudnn[-_]?cu12/.test(identity)) {
    throw lockFailure('LOCK_CUDA12', `Parakeet lock refuses CUDA 12 artifact ${fileName || packageName}.`);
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
  if (packageName === 'nvidia-cudnn-cu13' && wheel.version !== PARAKEET_CUDNN_VERSION) {
    throw lockFailure('LOCK_CUDNN', `Parakeet cuDNN must be the isolated ${PARAKEET_CUDNN_VERSION} pin.`);
  }
  if (packageName === 'onnxruntime-gpu' && wheel.version !== PARAKEET_ORT_GPU_VERSION) {
    throw lockFailure('LOCK_ORT', `Parakeet ONNX Runtime GPU must stay pinned to ${PARAKEET_ORT_GPU_VERSION}.`);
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
  if (
    lock.executionPrecision !== EXECUTION_PRECISION
    && lock.executionPrecision !== EXECUTION_PRECISION_INT8
    && lock.executionPrecision !== EXECUTION_PRECISION_BFLOAT16
  ) {
    throw lockFailure('LOCK_PRECISION', 'Parakeet execution precision must be float32, bfloat16, or int8.');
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
    if (lock.wheels.some((wheel) => /^nvidia-|^onnxruntime-gpu$/.test(String(wheel.packageName || '').toLowerCase()))) {
      throw lockFailure('LOCK_TARGET', 'macOS Parakeet lock must not include GPU/NVIDIA wheels.');
    }
    for (const packageName of ['mlx', 'mlx-metal']) {
      const wheel = lock.wheels.find((item) => item.packageName === packageName);
      if (!wheel || !wheel.fileName.includes('macosx_15_0_arm64')) {
        throw lockFailure('LOCK_TARGET', `${packageName} must use a macOS 15 arm64 wheel.`);
      }
    }
    if (lock.executionPrecision !== EXECUTION_PRECISION_BFLOAT16) {
      throw lockFailure('LOCK_PRECISION', 'macOS Parakeet execution precision must be bfloat16.');
    }
    const parakeetWheel = lock.wheels.find((item) => item.packageName === 'parakeet-mlx');
    if (!parakeetWheel || parakeetWheel.version !== '0.8.2') {
      throw lockFailure('LOCK_TARGET', 'parakeet-mlx must stay pinned to 0.8.2.');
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
    if (lock.device !== 'cuda' || lock.cudaMajor !== PARAKEET_CUDA_MAJOR || lock.executionPrecision !== 'float32') {
      throw lockFailure('LOCK_TARGET', `ONNX Parakeet locks must target CUDA ${PARAKEET_CUDA_MAJOR} float32.`);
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
        message: 'Parakeet requires macOS 15 or newer on Apple Silicon.',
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
    return 'Parakeet requires Apple Silicon (arm64) on macOS 15 or newer.';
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
  COMPATIBLE_RUNTIME_LOCK_ALIASES,
  ENGINE_PARAKEET,
  ENGINE_QWEN3_ASR,
  ENGINE_WHISPER,
  QWEN3_ASR_BOUNDARY_POLICY,
  QWEN3_ASR_DEFAULT_MODEL_ID,
  QWEN3_ASR_MAX_CONTEXT_CHARS,
  QWEN3_ASR_MODELS,
  QWEN3_ASR_SUPPORTED_LANGUAGES,
  QWEN3_ASR_VARIANTS,
  EXECUTION_PRECISION,
  EXECUTION_PRECISION_BFLOAT16,
  EXECUTION_PRECISION_INT8,
  LEGACY_PARAKEET_MODEL_ID,
  LEGACY_PARAKEET_MODEL_REVISIONS,
  MLX_MODEL_FILES,
  MLX_MODEL_REVISION,
  ONNX_INT8_MODEL_FILES,
  ONNX_MODEL_FILES,
  PREVIOUS_ONNX_MODEL_REVISION,
  ONNX_MODEL_REVISION,
  PARAKEET_MODEL_ID,
  PARAKEET_SUPPORTED_LANGUAGES,
  TARGETS,
  VAD_REVISION,
  MANAGED_CUDA12_ROOT,
  PARAKEET_CUDA_MAJOR,
  PARAKEET_CUDNN_VERSION,
  PARAKEET_ORT_GPU_VERSION,
  assertParakeetLockIntegrity,
  assertWheelTargetCompatible,
  canonicalLockDigest,
  parseWheelFileName,
  platformTagMatches,
  getAdapterSpec,
  getBaseAdapterId,
  isBaseAdapter,
  isCompatibleModelRevision,
  isCompatibleRuntimeLockId,
  listSupportedTargets,
  loadLock,
  modelRelativeDir,
  resolveAdapterForTarget,
  resolveAdaptersForTarget,
  runtimeRelativeDir,
};
