'use strict';

const path = require('path');

const SPEAKRS_MODEL_FILES = require('./speakrs-model-files.json');
const { huggingFaceFileUrl, modelFileUrls } = require('./model-mirrors');

const SPEAKRS_MODELS_REPO = 'avencera/speakrs-models';
const SPEAKRS_MODEL_PACK_REVISION = '67f963b6a1d94fcd4678948237b3cc8bd69bf1d8';
const SPEAKRS_MODEL_PACK_REVISION_SHORT = '67f963b';
const SPEAKRS_DIARIZATION_MODEL_ID = 'speakrs-community1-vbx';
const SPEAKRS_DIARIZATION_ENGINES = Object.freeze(['speakrs']);

const SPEAKRS_ORT_DLL_NAMES = Object.freeze([
  'onnxruntime.dll',
  'onnxruntime_providers_shared.dll',
  'onnxruntime_providers_cuda.dll',
]);

const SPEAKRS_CUDA_RUNTIME_DLL_NAMES = Object.freeze([
  'cudart64_12.dll',
  'cufft64_11.dll',
]);

function normalizeSpeakrsRelativePath(value) {
  if (typeof value !== 'string' || !value || value !== value.trim()) {
    throw new Error('Speakrs model-pack paths must be non-empty relative paths.');
  }
  if (
    value.includes('\0')
    || value.includes('\\')
    || value.startsWith('/')
    || /^[A-Za-z]:/.test(value)
    || path.posix.isAbsolute(value)
  ) {
    throw new Error(`Unsafe Speakrs model-pack path: ${value}`);
  }
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes(':'))) {
    throw new Error(`Unsafe Speakrs model-pack path: ${value}`);
  }
  const normalized = path.posix.normalize(value);
  if (normalized !== value || normalized === '.' || normalized.startsWith('../')) {
    throw new Error(`Unsafe Speakrs model-pack path: ${value}`);
  }
  return normalized;
}

function resolveContainedSpeakrsPath(rootDir, relativePath) {
  const normalized = normalizeSpeakrsRelativePath(relativePath);
  const resolvedRoot = path.resolve(rootDir);
  const resolvedPath = path.resolve(resolvedRoot, ...normalized.split('/'));
  const relative = path.relative(resolvedRoot, resolvedPath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    if (resolvedPath === resolvedRoot) {
      throw new Error('Speakrs model-pack path must identify a file below its root.');
    }
    throw new Error(`Speakrs model-pack path escapes its root: ${relativePath}`);
  }
  return resolvedPath;
}

const SPEAKRS_MODEL_PACK_ARTIFACTS = Object.freeze({
  'win32-x64': Object.freeze({ id: `speakrs-models-${SPEAKRS_MODEL_PACK_REVISION_SHORT}-win32-x64-cuda`, kind: 'model-pack', transport: 'files' }),
  'darwin-arm64': Object.freeze({ id: `speakrs-models-${SPEAKRS_MODEL_PACK_REVISION_SHORT}-darwin-arm64-coreml`, kind: 'model-pack', transport: 'files' }),
  'linux-x64': Object.freeze({ id: `speakrs-models-${SPEAKRS_MODEL_PACK_REVISION_SHORT}-linux-x64-cuda`, kind: 'model-pack', transport: 'files', architecture: 'x64' }),
});

function assertPinnedRevision() {
  if (SPEAKRS_MODEL_PACK_REVISION !== '67f963b6a1d94fcd4678948237b3cc8bd69bf1d8') {
    throw new Error('Speakrs model-pack revision does not match the binding plan.');
  }
  if (!SPEAKRS_MODEL_PACK_REVISION.startsWith(SPEAKRS_MODEL_PACK_REVISION_SHORT)) {
    throw new Error('Speakrs short revision does not match the full pinned revision.');
  }
}

function platformKey(platform, arch) {
  return `${platform}-${arch}`;
}

function clonePinnedFile(file) {
  const relativePath = normalizeSpeakrsRelativePath(file.path);
  return {
    path: relativePath,
    fileName: path.posix.basename(relativePath),
    sizeBytes: file.sizeBytes,
    sha256: file.sha256,
  };
}

function getSpeakrsSourceFiles(platformOrKey, arch) {
  const key = arch ? platformKey(platformOrKey, arch) : platformOrKey;
  if (key === 'win32-x64' || key === 'linux-x64') {
    return SPEAKRS_MODEL_FILES.cudaPins.map(clonePinnedFile);
  }
  if (key === 'darwin-arm64') {
    return SPEAKRS_MODEL_FILES.coremlPins.map(clonePinnedFile);
  }
  return [];
}

function isPinnedSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function cloneExtractedFiles(files) {
  if (!files || typeof files !== 'object') {
    return {};
  }
  const cloned = {};
  for (const [name, pin] of Object.entries(files)) {
    cloned[name] = {
      sha256: pin && pin.sha256,
      sizeBytes: pin && pin.sizeBytes,
    };
  }
  return cloned;
}

// Only the legacy Windows ORT pack (before the native files transport) had a
// private runtime directory. Linux Speakrs never had a usable one after the
// managed CUDA 12 runtime was retired (H-7).
function getSpeakrsRequiredRuntimeLibraryNames(platformOrKey, arch) {
  const key = arch ? platformKey(platformOrKey, arch) : platformOrKey;
  if (key === 'win32-x64' || !platformOrKey) {
    return [...SPEAKRS_ORT_DLL_NAMES, ...SPEAKRS_CUDA_RUNTIME_DLL_NAMES];
  }
  return [];
}

function getSpeakrsRequiredRuntimeDllNames() {
  return getSpeakrsRequiredRuntimeLibraryNames('win32-x64');
}

function getSpeakrsExtractedRuntimeDllPins(runtimeArtifacts, platformOrKey, arch) {
  const expectedNames = getSpeakrsRequiredRuntimeLibraryNames(platformOrKey, arch);
  const pins = {};
  if (!Array.isArray(runtimeArtifacts) || runtimeArtifacts.length === 0) {
    return null;
  }
  for (const artifact of runtimeArtifacts) {
    const files = artifact && artifact.extractedFiles;
    const keepFileNames = Array.isArray(artifact && artifact.keepFileNames) ? artifact.keepFileNames : [];
    if (!files || keepFileNames.length === 0) {
      return null;
    }
    for (const name of keepFileNames) {
      const pin = files[name];
      if (
        !pin
        || !isPinnedSha256(pin.sha256)
        || !Number.isInteger(pin.sizeBytes)
        || pin.sizeBytes <= 0
        || Object.prototype.hasOwnProperty.call(pins, name)
      ) {
        return null;
      }
      pins[name] = {
        sha256: pin.sha256,
        sizeBytes: pin.sizeBytes,
      };
    }
  }
  if (expectedNames.some((name) => !pins[name]) || Object.keys(pins).length !== expectedNames.length) {
    return null;
  }
  return pins;
}

function getSpeakrsModelPackArtifact(platformOrKey, arch) {
  const key = arch ? platformKey(platformOrKey, arch) : platformOrKey;
  const artifact = SPEAKRS_MODEL_PACK_ARTIFACTS[key];
  if (!artifact) {
    return null;
  }
  return {
    ...artifact,
    requiredFiles: getSpeakrsSourceFiles(key),
    files: buildSpeakrsSourceArtifacts(key),
    sizeBytes: getSpeakrsSourceTotalBytes(key),
  };
}

function getSpeakrsSourceTotalBytes(platformOrKey, arch) {
  return getSpeakrsSourceFiles(platformOrKey, arch)
    .reduce((total, file) => total + (Number(file.sizeBytes) || 0), 0);
}

function buildSpeakrsSourceDownloadUrl(filePath) {
  return huggingFaceFileUrl(
    SPEAKRS_MODELS_REPO, SPEAKRS_MODEL_PACK_REVISION, normalizeSpeakrsRelativePath(filePath),
  );
}

function getSpeakrsPackFileName(platformOrKey, arch) {
  const key = arch ? platformKey(platformOrKey, arch) : platformOrKey;
  const artifact = SPEAKRS_MODEL_PACK_ARTIFACTS[key];
  return artifact ? `${artifact.id}.tar.gz` : null;
}

function buildSpeakrsSourceArtifacts(platformOrKey, arch) {
  return getSpeakrsSourceFiles(platformOrKey, arch).map((file) => ({
    ...file,
    id: `speakrs-source-${file.path.replace(/[^A-Za-z0-9._-]+/g, '_')}`,
    // The upstream address identifies the file; downloads try `downloadUrls` in order.
    downloadUrl: buildSpeakrsSourceDownloadUrl(file.path),
    downloadUrls: modelFileUrls(SPEAKRS_MODELS_REPO, SPEAKRS_MODEL_PACK_REVISION, file.path),
  }));
}

function formatSpeakrsProgressSize(sizeBytes) {
  const bytes = Number(sizeBytes);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '';
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) {
    const rounded = mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10;
    return `${rounded} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function getSpeakrsSetupProgressCopy(artifact = {}) {
  const sizeLabel = formatSpeakrsProgressSize(artifact.sizeBytes);
  const sized = (label) => (sizeLabel ? `${label} (${sizeLabel}).` : `${label}.`);
  switch (artifact.kind) {
    case 'model-pack':
      return {
        downloading: sized('Downloading Speakrs speaker model'),
        installing: 'Installing Speakrs speaker model.',
      };
    case 'ort-archive':
      return {
        downloading: sized('Downloading ONNX Runtime for Speakrs CUDA'),
        installing: 'Installing ONNX Runtime for Speakrs CUDA.',
      };
    case 'cuda-runtime-wheel':
      return {
        downloading: sized('Downloading CUDA runtime library (cudart)'),
        installing: 'Installing CUDA runtime library (cudart).',
      };
    case 'cufft-wheel':
      return {
        downloading: sized('Downloading CUDA FFT library (cufft)'),
        installing: 'Installing CUDA FFT library (cufft).',
      };
    default:
      return {
        downloading: sized('Downloading Speakrs runtime'),
        installing: 'Installing Speakrs runtime.',
      };
  }
}

assertPinnedRevision();

module.exports = {
  SPEAKRS_CUDA_RUNTIME_DLL_NAMES,
  SPEAKRS_DIARIZATION_ENGINES,
  SPEAKRS_DIARIZATION_MODEL_ID,
  SPEAKRS_MODEL_FILES,
  SPEAKRS_MODEL_PACK_REVISION,
  SPEAKRS_MODEL_PACK_REVISION_SHORT,
  SPEAKRS_MODELS_REPO,
  SPEAKRS_MODEL_PACK_ARTIFACTS,
  SPEAKRS_ORT_DLL_NAMES,
  buildSpeakrsSourceArtifacts,
  buildSpeakrsSourceDownloadUrl,
  getSpeakrsExtractedRuntimeDllPins,
  getSpeakrsPackFileName,
  getSpeakrsModelPackArtifact,
  getSpeakrsRequiredRuntimeDllNames,
  getSpeakrsRequiredRuntimeLibraryNames,
  getSpeakrsSetupProgressCopy,
  getSpeakrsSourceFiles,
  getSpeakrsSourceTotalBytes,
  isPinnedSha256,
  normalizeSpeakrsRelativePath,
  platformKey,
  resolveContainedSpeakrsPath,
};
