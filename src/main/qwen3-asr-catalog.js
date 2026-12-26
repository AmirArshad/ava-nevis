'use strict';

const fs = require('fs');
const path = require('path');

const ENGINE_QWEN3_ASR = 'qwen3-asr';
const QWEN3_ASR_MODELS = Object.freeze([
  'qwen3-asr-0.6b',
  'qwen3-asr-1.7b',
]);
const QWEN3_ASR_VARIANTS = Object.freeze([
  '0.6b',
  '1.7b',
]);
const QWEN3_ASR_DEFAULT_MODEL_ID = 'qwen3-asr-0.6b';
const QWEN3_ASR_BOUNDARY_POLICY = 'qwen3-asr-boundaries-v1';
const QWEN3_ASR_MAX_CONTEXT_CHARS = 1000;
const SCHEMA_VERSION = 1;

// 30 base ISO language codes supported by Qwen3-ASR (covering 30 languages + 22
// Chinese dialects, including `fa` for Persian/Farsi).
const QWEN3_ASR_SUPPORTED_LANGUAGES = Object.freeze([
  'ar', 'cs', 'da', 'de', 'el', 'en', 'es', 'fa', 'fi', 'fil',
  'fr', 'hi', 'hu', 'id', 'it', 'ja', 'ko', 'mk', 'ms', 'nl',
  'pl', 'pt', 'ro', 'ru', 'sv', 'th', 'tr', 'vi', 'yue', 'zh',
]);

const VALID_ARCHIVE_TYPES = new Set(['zip', 'tar.gz']);
const VALID_DEVICES = new Set(['cpu', 'cuda', 'metal']);

function freezeDeep(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  for (const nested of Object.values(value)) {
    freezeDeep(nested);
  }
  return Object.freeze(value);
}

function lockFailure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isPinnedSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isPinnedRevision(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

function isSafeRelativePosixPath(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return false;
  }
  const segments = trimmed.split('/');
  return segments.every((segment) => segment && segment !== '.' && segment !== '..');
}

function isValidHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && Boolean(parsed.hostname);
  } catch (_error) {
    return false;
  }
}

function assertQwen3AsrLockIntegrity(lock) {
  if (!lock || typeof lock !== 'object' || lock.schemaVersion !== SCHEMA_VERSION) {
    throw lockFailure('QWEN3_ASR_LOCK_SCHEMA', 'Qwen3-ASR lock schema must be version 1.');
  }
  if (!lock.models || typeof lock.models !== 'object') {
    throw lockFailure('QWEN3_ASR_LOCK_MODELS', 'Qwen3-ASR lock is missing models.');
  }
  for (const requiredId of QWEN3_ASR_MODELS) {
    const model = lock.models[requiredId];
    if (!model || typeof model !== 'object') {
      throw lockFailure('QWEN3_ASR_LOCK_MODELS', `Qwen3-ASR lock is missing model ${requiredId}.`);
    }
    if (model.id !== requiredId) {
      throw lockFailure('QWEN3_ASR_LOCK_MODELS', `Qwen3-ASR model id mismatch for ${requiredId}.`);
    }
    if (!QWEN3_ASR_VARIANTS.includes(model.variant)) {
      throw lockFailure('QWEN3_ASR_LOCK_MODELS', `Qwen3-ASR model ${requiredId} has an unsupported variant.`);
    }
    if (typeof model.repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(model.repository)) {
      throw lockFailure('QWEN3_ASR_LOCK_MODELS', `Qwen3-ASR model ${requiredId} has an invalid repository.`);
    }
    if (!isPinnedRevision(model.revision)) {
      throw lockFailure('QWEN3_ASR_LOCK_REVISION', `Qwen3-ASR model ${requiredId} must pin a 40-character commit revision.`);
    }
    if (!Array.isArray(model.files) || model.files.length === 0) {
      throw lockFailure('QWEN3_ASR_LOCK_FILES', `Qwen3-ASR model ${requiredId} has no pinned files.`);
    }
    for (const file of model.files) {
      if (!file || !isSafeRelativePosixPath(file.path)) {
        throw lockFailure('QWEN3_ASR_LOCK_PATH', `Qwen3-ASR model ${requiredId} has an unsafe file path.`);
      }
      if (!Number.isInteger(file.sizeBytes) || file.sizeBytes <= 0) {
        throw lockFailure('QWEN3_ASR_LOCK_SIZE', `Qwen3-ASR model ${requiredId} file ${file.path} is missing a valid sizeBytes.`);
      }
      if (!isPinnedSha256(file.sha256)) {
        throw lockFailure('QWEN3_ASR_LOCK_HASH', `Qwen3-ASR model ${requiredId} file ${file.path} is missing a valid SHA-256.`);
      }
    }
  }

  if (!lock.runtimes || typeof lock.runtimes !== 'object' || Object.keys(lock.runtimes).length === 0) {
    throw lockFailure('QWEN3_ASR_LOCK_RUNTIMES', 'Qwen3-ASR lock is missing runtimes.');
  }
  for (const [key, runtime] of Object.entries(lock.runtimes)) {
    if (!runtime || typeof runtime !== 'object' || runtime.id !== key) {
      throw lockFailure('QWEN3_ASR_LOCK_RUNTIMES', `Qwen3-ASR runtime entry ${key} has a mismatched id.`);
    }
    if (!['win32', 'linux', 'darwin'].includes(runtime.platform)) {
      throw lockFailure('QWEN3_ASR_LOCK_TARGET', `Qwen3-ASR runtime ${key} has an unsupported platform.`);
    }
    if (!['x64', 'arm64'].includes(runtime.arch)) {
      throw lockFailure('QWEN3_ASR_LOCK_TARGET', `Qwen3-ASR runtime ${key} has an unsupported arch.`);
    }
    if (!VALID_DEVICES.has(runtime.device)) {
      throw lockFailure('QWEN3_ASR_LOCK_TARGET', `Qwen3-ASR runtime ${key} has an unsupported device.`);
    }
    if (!VALID_ARCHIVE_TYPES.has(runtime.archiveType)) {
      throw lockFailure('QWEN3_ASR_LOCK_ARCHIVE', `Qwen3-ASR runtime ${key} has an unsupported archiveType.`);
    }
    if (!isSafeRelativePosixPath(runtime.executableRelativePath)) {
      throw lockFailure('QWEN3_ASR_LOCK_PATH', `Qwen3-ASR runtime ${key} has an unsafe executableRelativePath.`);
    }
    if (!isSafeRelativePosixPath(runtime.fileName) || runtime.fileName.includes('/')) {
      throw lockFailure('QWEN3_ASR_LOCK_PATH', `Qwen3-ASR runtime ${key} has an unsafe fileName.`);
    }
    if (!isValidHttpsUrl(runtime.url)) {
      throw lockFailure('QWEN3_ASR_LOCK_URL', `Qwen3-ASR runtime ${key} URL must be a valid HTTPS URL.`);
    }
    if (!Number.isInteger(runtime.sizeBytes) || runtime.sizeBytes <= 0) {
      throw lockFailure('QWEN3_ASR_LOCK_SIZE', `Qwen3-ASR runtime ${key} is missing a valid sizeBytes.`);
    }
    if (!isPinnedSha256(runtime.sha256) || !isPinnedSha256(runtime.extractedSha256)) {
      throw lockFailure('QWEN3_ASR_LOCK_HASH', `Qwen3-ASR runtime ${key} is missing a valid SHA-256.`);
    }
    if (typeof runtime.license !== 'string' || !runtime.license.trim()) {
      throw lockFailure('QWEN3_ASR_LOCK_LICENSE', `Qwen3-ASR runtime ${key} is missing a license.`);
    }
  }
  return lock;
}

function defaultLockPath() {
  return path.join(__dirname, '..', '..', 'build', 'qwen3-asr', 'qwen3-asr-models.lock.json');
}

let cachedDefaultLock = null;

function loadQwen3AsrLock(lockPath = null) {
  if (!lockPath && cachedDefaultLock) {
    return cachedDefaultLock;
  }
  const targetPath = lockPath || defaultLockPath();
  const raw = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
  const validated = freezeDeep(assertQwen3AsrLockIntegrity(raw));
  if (!lockPath) {
    cachedDefaultLock = validated;
  }
  return validated;
}

function getQwen3AsrModelSpec(modelIdOrVariant) {
  const token = String(modelIdOrVariant == null ? '' : modelIdOrVariant).trim().toLowerCase();
  if (!token) {
    return null;
  }
  const lock = loadQwen3AsrLock();
  if (lock.models[token]) {
    return lock.models[token];
  }
  for (const model of Object.values(lock.models)) {
    if (String(model.variant || '').toLowerCase() === token) {
      return model;
    }
  }
  return null;
}

function listQwen3AsrModelSpecs() {
  const lock = loadQwen3AsrLock();
  return QWEN3_ASR_MODELS.map((id) => lock.models[id]).filter(Boolean);
}

function unsupportedTargetMessage(platform, arch) {
  if (platform === 'darwin') {
    return 'Qwen3-ASR requires Apple Silicon (arm64) on macOS.';
  }
  if (platform === 'win32') {
    return 'Qwen3-ASR requires Windows 10/11 x64.';
  }
  if (platform === 'linux') {
    return 'Qwen3-ASR requires Linux x86_64.';
  }
  return `Qwen3-ASR is not available on ${platform || 'this'} ${arch || 'system'}.`;
}

function resolveQwen3AsrRuntimeSpec({
  platform = process.platform,
  arch = process.arch,
  device = null,
  cpuSupportsAvx2 = false,
} = {}) {
  const normalizedPlatform = String(platform || '').trim().toLowerCase();
  const normalizedArch = String(arch || '').trim().toLowerCase();
  const rawDevice = device == null ? '' : String(device).trim().toLowerCase();
  const normalizedDevice = rawDevice === 'mps' ? 'metal' : rawDevice;

  const lock = loadQwen3AsrLock();
  const platformRuntimes = Object.values(lock.runtimes).filter(
    (item) => item.platform === normalizedPlatform && item.arch === normalizedArch,
  );
  if (platformRuntimes.length === 0) {
    return {
      ok: false,
      code: 'QWEN3_ASR_UNSUPPORTED_TARGET',
      message: unsupportedTargetMessage(normalizedPlatform, normalizedArch),
    };
  }

  let runtime = null;
  if (normalizedPlatform === 'darwin' && normalizedArch === 'arm64') {
    if (normalizedDevice && normalizedDevice !== 'metal') {
      return {
        ok: false,
        code: 'QWEN3_ASR_SELECTION_UNAVAILABLE',
        message: `Unsupported Qwen3-ASR device "${rawDevice}" for ${normalizedPlatform} ${normalizedArch}.`,
      };
    }
    runtime = platformRuntimes.find((item) => item.device === 'metal') || null;
  } else if (normalizedDevice === 'cuda') {
    runtime = platformRuntimes.find((item) => item.device === 'cuda') || null;
  } else if (!normalizedDevice || normalizedDevice === 'cpu') {
    // Default conservatively to legacy (AVX1-safe) when AVX2 is false or unknown.
    const desiredIsa = cpuSupportsAvx2 === true ? 'avx2' : 'legacy';
    runtime = platformRuntimes.find((item) => item.device === 'cpu' && item.cpuIsa === desiredIsa) || null;
  } else {
    return {
      ok: false,
      code: 'QWEN3_ASR_SELECTION_UNAVAILABLE',
      message: `Unsupported Qwen3-ASR device "${rawDevice}" for ${normalizedPlatform} ${normalizedArch}.`,
    };
  }

  if (!runtime) {
    return {
      ok: false,
      code: 'QWEN3_ASR_UNSUPPORTED_TARGET',
      message: unsupportedTargetMessage(normalizedPlatform, normalizedArch),
    };
  }

  return {
    ok: true,
    runtime,
    runtimeId: runtime.id,
    platform: runtime.platform,
    arch: runtime.arch,
    device: runtime.device,
    cpuIsa: runtime.cpuIsa,
  };
}

function isSupportedQwen3AsrLanguage(language) {
  const normalized = String(language == null ? '' : language).trim().toLowerCase();
  return normalized === '' || normalized === 'auto' || QWEN3_ASR_SUPPORTED_LANGUAGES.includes(normalized);
}

function sanitizeContextTerms(raw) {
  if (typeof raw !== 'string') {
    return '';
  }
  // Replace line breaks/tabs with spaces, strip all other control chars
  // (0x00-0x1F, 0x7F-0x9F), collapse whitespace, trim, and cap to max length.
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F-\x9F]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    return '';
  }
  if (cleaned.length <= QWEN3_ASR_MAX_CONTEXT_CHARS) {
    return cleaned;
  }
  // Slice by code points so surrogate pairs are never split.
  return Array.from(cleaned).slice(0, QWEN3_ASR_MAX_CONTEXT_CHARS).join('').trimEnd();
}

function modelRelativeDir(modelId, revision) {
  return path.posix.join('ai-addons/models/transcription/qwen3-asr', String(modelId || ''), String(revision || ''));
}

function runtimeRelativeDir(runtimeId) {
  return path.posix.join('ai-addons/runtimes/qwen3-asr', String(runtimeId || ''));
}

const RUNTIME_ID_VERSION = /-v\d+\.\d+\.\d+$/;

/** True for the runtime itself, and for another version of the same build (system, device and processor kind). */
function isCompatibleQwen3AsrRuntimeId(runtimeId, activeRuntimeId) {
  const saved = String(runtimeId || '').trim();
  const active = String(activeRuntimeId || '');
  if (!saved || !active) return false;
  return saved === active || (RUNTIME_ID_VERSION.test(saved) && RUNTIME_ID_VERSION.test(active)
    && saved.replace(RUNTIME_ID_VERSION, '') === active.replace(RUNTIME_ID_VERSION, ''));
}

/** True for the folder name of a runtime that an earlier or later app pins, and this one does not. */
function isSupersededQwen3AsrRuntimeId(name) {
  const runtimes = Object.values(loadQwen3AsrLock().runtimes);
  return !runtimes.some((runtime) => runtime.id === name)
    && runtimes.some((runtime) => isCompatibleQwen3AsrRuntimeId(name, runtime.id));
}

module.exports = {
  ENGINE_QWEN3_ASR,
  QWEN3_ASR_BOUNDARY_POLICY,
  QWEN3_ASR_DEFAULT_MODEL_ID,
  QWEN3_ASR_MAX_CONTEXT_CHARS,
  QWEN3_ASR_MODELS,
  QWEN3_ASR_SUPPORTED_LANGUAGES,
  QWEN3_ASR_VARIANTS,
  assertQwen3AsrLockIntegrity,
  getQwen3AsrModelSpec,
  isCompatibleQwen3AsrRuntimeId,
  isSupersededQwen3AsrRuntimeId,
  isSupportedQwen3AsrLanguage,
  listQwen3AsrModelSpecs,
  loadQwen3AsrLock,
  modelRelativeDir,
  resolveQwen3AsrRuntimeSpec,
  runtimeRelativeDir,
  sanitizeContextTerms,
};
