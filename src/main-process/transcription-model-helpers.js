'use strict';

// Retired Whisper model cache locations (Whisper left the app in v0.5.0, H-3).
// Kept only so Storage can still count and clear model folders an earlier
// version downloaded; nothing here downloads, loads or validates a model.
// Orphaned-cache cleanup is owned by H-4.

const path = require('path');

const ALLOWED_WHISPER_MODELS = Object.freeze(['tiny', 'base', 'small', 'medium', 'large', 'large-v3']);

function getModelDownloadCacheDir(homeDir) {
  return path.join(homeDir, '.cache', 'huggingface', 'hub');
}

function getMacMLXCacheDir(homeDir) {
  return path.join(homeDir, 'Library', 'Caches', 'avanevis', 'mlx_models');
}

function getMacMLXModelStorageDirs(modelSize = 'small') {
  const size = modelSize || 'small';

  switch (size) {
    case 'tiny':
      return ['whisper-tiny-mlx'];
    case 'base':
      return ['whisper-base-mlx'];
    case 'small':
      return ['whisper-small-mlx'];
    case 'medium':
      return ['whisper-medium-mlx'];
    case 'large':
    case 'large-v3':
      return ['whisper-large-v3-mlx'];
    default:
      return [`distil-${size}.en`, `whisper-${size}-mlx`, `whisper-${size}`];
  }
}

function getModelDownloadPatterns(platform, arch, modelSize = 'small') {
  const size = modelSize === 'large' ? 'large-v3' : (modelSize || 'small');
  const isMacArm = platform === 'darwin' && arch === 'arm64';

  if (isMacArm) {
    return getMacMLXModelStorageDirs(size);
  }

  return [
    `models--Systran--faster-whisper-${size}`,
    `models--guillaumekln--faster-whisper-${size}`,
  ];
}

module.exports = {
  ALLOWED_WHISPER_MODELS,
  getMacMLXModelStorageDirs,
  getModelDownloadCacheDir,
  getMacMLXCacheDir,
  getModelDownloadPatterns,
};
