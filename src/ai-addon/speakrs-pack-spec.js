'use strict';

const path = require('path');

const SPEAKRS_MODEL_FILES = require('./speakrs-model-files.json');
const { huggingFaceFileUrl, modelFileUrls } = require('./model-mirrors');

const SPEAKRS_MODELS_REPO = 'avencera/speakrs-models';
const SPEAKRS_MODEL_PACK_REVISION = '67f963b6a1d94fcd4678948237b3cc8bd69bf1d8';
const SPEAKRS_MODEL_PACK_REVISION_SHORT = '67f963b';
const SPEAKRS_DIARIZATION_MODEL_ID = 'speakrs-community1-vbx';
const SPEAKRS_DIARIZATION_ENGINES = Object.freeze(['speakrs']);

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

assertPinnedRevision();

module.exports = {
  SPEAKRS_DIARIZATION_ENGINES,
  SPEAKRS_DIARIZATION_MODEL_ID,
  SPEAKRS_MODEL_PACK_REVISION,
  SPEAKRS_MODEL_PACK_REVISION_SHORT,
  SPEAKRS_MODELS_REPO,
  SPEAKRS_MODEL_PACK_ARTIFACTS,
  buildSpeakrsSourceArtifacts,
  buildSpeakrsSourceDownloadUrl,
  getSpeakrsPackFileName,
  getSpeakrsModelPackArtifact,
  getSpeakrsSourceFiles,
  getSpeakrsSourceTotalBytes,
  normalizeSpeakrsRelativePath,
  platformKey,
  resolveContainedSpeakrsPath,
};
