'use strict';

// The Speakrs command line, its spawn environment and its model and runtime cache checks.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { AI_MODEL_CATALOG, getSpeakrsSetupArtifactsForPlatform } = require('../ai-addon-state');
const {
  SPEAKRS_DIARIZATION_ENGINES,
  SPEAKRS_MODEL_PACK_REVISION,
  resolveContainedSpeakrsPath,
} = require('./speakrs-pack-spec');
const {
  SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
  getPackagedSpeakrsIntegrityError,
} = require('./speakrs-cli-integrity');
const {
  getSpeakrsModelCacheDir,
  getSpeakrsOrtRuntimeDir,
  getSpeakrsModelRevisionDir,
  getNativeSpeakrsModelDir,
  validateSpeakrsModelTransport,
  inspectNativeSpeakrsPath,
  getSpeakrsCliExecutableName,
  getBundledSpeakrsCliPath,
  bindFsMethod,
  loadManifest,
  hashFileSha256,
} = require('./manifest-paths');
const { HUGGING_FACE_ENV_KEY_PATTERN } = require('../main-process/transcription-runtime-helpers');

const HUGGING_FACE_ENV_KEYS = Object.freeze([
  'HF_HOME',
  'HF_HUB_CACHE',
  'HUGGINGFACE_HUB_CACHE',
  'TRANSFORMERS_CACHE',
  'TRANSFORMERS_OFFLINE',
  'HF_HUB_OFFLINE',
  'HF_TOKEN',
  'HUGGINGFACE_HUB_TOKEN',
  'HUGGING_FACE_HUB_TOKEN',
  'HF_TOKEN_PATH',
  'HF_ENDPOINT',
  'HF_HUB_ENABLE_HF_TRANSFER',
  'HF_HUB_DISABLE_TELEMETRY',
  'HF_HUB_DISABLE_XET',
  'HF_XET_CACHE',
  'HF_HUB_VERBOSITY',
]);

function resolveSpeakrsCliPath({
  platform = process.platform,
  env = process.env,
  fsModule = fs,
  resourcesPath = process.resourcesPath,
  projectRoot = path.join(__dirname, '..', '..'),
} = {}) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  if (!existsSync) {
    return null;
  }
  const executableName = getSpeakrsCliExecutableName(platform);
  const packaged = env?.AVANEVIS_PACKAGED === '1';
  const packagedCandidate = getBundledSpeakrsCliPath({ platform, resourcesPath });
  if (packaged) {
    return packagedCandidate && existsSync(packagedCandidate) ? packagedCandidate : null;
  }
  const candidates = [];
  if (env && typeof env.SPEAKRS_CLI_PATH === 'string' && env.SPEAKRS_CLI_PATH.trim()) {
    candidates.push(env.SPEAKRS_CLI_PATH.trim());
  }
  if (packagedCandidate) {
    candidates.push(packagedCandidate);
  }
  if (projectRoot) {
    candidates.push(path.join(projectRoot, 'native', 'speakrs-cli', 'target', 'release', executableName));
  }
  for (const pathDir of String(env?.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(pathDir, executableName));
  }
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

function getSpeakrsCliMissingMessage(env = process.env) {
  return env?.AVANEVIS_PACKAGED === '1'
    ? SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE
    : 'The program for Speaker Identification is missing.';
}

function getPackagedSpeakrsCliPreflightError({
  engine,
  env = process.env,
  platform = process.platform,
  resourcesPath = process.resourcesPath,
  fsModule = fs,
  applyQaOverride = true,
} = {}) {
  const resolvedEngine = applyQaOverride
    ? resolveSpawnDiarizationEngine(engine, env)
    : (engine === 'speakrs' ? engine : null);
  if (resolvedEngine !== 'speakrs' || env?.AVANEVIS_PACKAGED !== '1') {
    return null;
  }
  return getPackagedSpeakrsIntegrityError({ platform, resourcesPath, fsModule });
}

function resolveSpeakrsCliPathForSpawn({
  platform = process.platform,
  env = process.env,
  fsModule = fs,
  resourcesPath = process.resourcesPath,
  projectRoot = path.join(__dirname, '..', '..'),
} = {}) {
  const packaged = env?.AVANEVIS_PACKAGED === '1';
  const bundled = getBundledSpeakrsCliPath({ platform, resourcesPath });
  if (packaged) {
    return bundled;
  }
  return resolveSpeakrsCliPath({ platform, env, fsModule, resourcesPath, projectRoot }) || bundled;
}

function resolveSpawnDiarizationEngine(manifestEngine, env = process.env) {
  const qaEngine = String(env?.AVANEVIS_DIARIZATION_ENGINE || '').trim().toLowerCase();
  if (SPEAKRS_DIARIZATION_ENGINES.includes(qaEngine)) {
    return qaEngine;
  }
  const engine = String(manifestEngine || '').trim().toLowerCase();
  return SPEAKRS_DIARIZATION_ENGINES.includes(engine) ? engine : null;
}

function assertSpeakrsOnlyEngine(engine) {
  if (engine !== 'speakrs') {
    const error = new Error('Unknown speaker engine.');
    error.code = 'UNKNOWN_DIARIZATION_ENGINE';
    throw error;
  }
  return engine;
}

function resolveSpeakrsMode(requiredDevice, env = process.env) {
  const raw = String(requiredDevice || '').trim().toLowerCase();
  if (raw === 'cuda') {
    return 'cuda';
  }
  if (raw === 'mps' || raw === 'coreml') {
    return 'coreml';
  }
  const envMode = String(env?.SPEAKRS_MODE || '').trim().toLowerCase();
  if (envMode === 'cpu' || envMode === 'coreml' || envMode === 'cuda') {
    return envMode;
  }
  return null;
}

function canStartGuidedDiarization({
  status,
  setupComplete,
  engine,
  env = process.env,
} = {}) {
  if (status !== 'ready' || !setupComplete) {
    return false;
  }
  const resolvedEngine = resolveSpawnDiarizationEngine(engine, env);
  return resolvedEngine === 'speakrs';
}

function clearHuggingFaceEnvVars(target, extra = {}, env = process.env) {
  const keys = new Set(HUGGING_FACE_ENV_KEYS);
  for (const source of [extra, env, target]) {
    if (!source || typeof source !== 'object') {
      continue;
    }
    for (const key of Object.keys(source)) {
      if (HUGGING_FACE_ENV_KEY_PATTERN.test(key)) {
        keys.add(key);
      }
    }
  }
  for (const key of keys) {
    target[key] = undefined;
  }
  return target;
}

function buildSpeakrsSpawnEnv({
  userDataDir,
  requiredDevice,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  fsModule = fs,
  resourcesPath = process.resourcesPath,
  projectRoot = path.join(__dirname, '..', '..'),
  extra = {},
  cliPath = null,
  stagedModelsDir = null,
} = {}) {
  const packaged = env?.AVANEVIS_PACKAGED === '1';
  const bundledCliPath = getBundledSpeakrsCliPath({ platform, resourcesPath });
  // Packaged spawns pin Resources/bin exactly. Ignore cliPath, SPEAKRS_CLI_PATH,
  // PATH lookup, and native-named decoys — including missing bundled files.
  const resolvedCliPath = packaged
    ? bundledCliPath
    : (cliPath || resolveSpeakrsCliPathForSpawn({
      platform,
      env,
      fsModule,
      resourcesPath,
      projectRoot,
    }));
  const artifact = getSpeakrsSetupArtifactsForPlatform(platform, arch);
  const directFiles = artifact?.modelPack?.transport === 'files';
  const installId = directFiles
    ? loadManifest({ userDataDir, fsModule }).features.diarization.speakrsInstallId
    : null;
  const modelsDir = stagedModelsDir || (directFiles
    ? getNativeSpeakrsModelDir(userDataDir, artifact.revision, installId)
    : getSpeakrsModelRevisionDir(userDataDir));
  const mode = directFiles
    ? artifact.runtime.modeByPlatform[`${platform}-${arch}`]
    : platform === 'linux' ? 'cuda' : resolveSpeakrsMode(requiredDevice, env);
  const { LD_LIBRARY_PATH: _ignoredLibraryPath, ...restExtra } = extra || {};
  const speakrsEnv = {
    ...restExtra,
    SPEAKRS_EXCLUSIVE: '1',
  };
  if (directFiles) {
    for (const key of new Set([...Object.keys(env), ...Object.keys(extra)])) {
      if (/^(SPEAKRS_(?:CUDA|COREML)_|CUDA_|LD_|DYLD_)/i.test(key)
          || ['GLIBC_TUNABLES', 'GCONV_PATH', 'LOCPATH', 'MALLOC_TRACE', 'SPEAKRS_AHC_THREADS', 'MATMUL_NUM_THREADS'].includes(key)) {
        speakrsEnv[key] = undefined;
      }
    }
    speakrsEnv.SPEAKRS_CUDA_TUNE_FILE = os.devNull;
    speakrsEnv.ORT_DYLIB_PATH = undefined;
    speakrsEnv.SPEAKRS_NUM_SPEAKERS = undefined;
    speakrsEnv.SPEAKRS_MODELS_DIR = undefined;
  }
  clearHuggingFaceEnvVars(speakrsEnv, extra, env);
  if (resolvedCliPath) {
    speakrsEnv.SPEAKRS_CLI_PATH = resolvedCliPath;
  } else if (packaged) {
    speakrsEnv.SPEAKRS_CLI_PATH = undefined;
  }
  if (modelsDir) {
    speakrsEnv.SPEAKRS_MODELS_DIR = modelsDir;
  }
  if (mode) {
    speakrsEnv.SPEAKRS_MODE = mode;
  }
  if (packaged) {
    speakrsEnv.AVANEVIS_PACKAGED = '1';
  }
  if (platform === 'linux') {
    // Linux Speakrs is driver-only (H-7): speakrs-cli dlopens only the
    // driver's libcuda.so.1 through the system loader. No managed CUDA 12 or
    // ambient library directory may reach the child.
    speakrsEnv.LD_LIBRARY_PATH = undefined;
    speakrsEnv.ORT_DYLIB_PATH = undefined;
  }
  return speakrsEnv;
}

const speakrsChecksumFingerprintCache = new Map();

function getArtifactFingerprint(filePath, fsModule = fs) {
  try {
    const statSync = bindFsMethod(fsModule, 'statSync');
    if (!statSync) {
      return null;
    }
    const stat = statSync(filePath);
    if (!stat) {
      return null;
    }
    return `${filePath}\0${Number(stat.size)}\0${Number(stat.mtimeMs)}\0${Number(stat.ctimeMs)}`;
  } catch (_error) {
    return null;
  }
}

async function checkSpeakrsModelCache({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  verifyChecksum = false,
  verifyChecksumIfChanged = false,
  manifest,
} = {}) {
  const artifact = getSpeakrsSetupArtifactsForPlatform(platform, arch, catalog);
  const modelPack = artifact?.modelPack;
  const revision = artifact?.revision || SPEAKRS_MODEL_PACK_REVISION;
  const modelCacheDir = getSpeakrsModelCacheDir(userDataDir);
  const directFiles = modelPack?.transport === 'files';
  const installId = directFiles
    ? (manifest || loadManifest({ userDataDir, fsModule, catalog })).features.diarization.speakrsInstallId
    : null;
  const revisionDir = directFiles
    ? getNativeSpeakrsModelDir(userDataDir, revision, installId)
    : getSpeakrsModelRevisionDir(userDataDir, revision);
  const resolveModelFile = (file) => revisionDir && resolveContainedSpeakrsPath(revisionDir, file.path);
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const files = artifact?.modelFiles || [];
  const missing = [];
  const sizeMismatches = [];
  let unsafePathError = null;
  for (const file of files) {
    let filePath;
    try {
      filePath = resolveModelFile(file);
      if (filePath) {
        const stats = inspectNativeSpeakrsPath(userDataDir, filePath, fsModule);
        if (!stats.isFile() || stats.size !== file.sizeBytes) sizeMismatches.push(file.path);
        continue;
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        missing.push(file.path);
        continue;
      }
      unsafePathError = error;
      break;
    }
    missing.push(file.path);
  }
  const installed = !unsafePathError && files.length > 0 && missing.length === 0 && sizeMismatches.length === 0;
  const partial = Boolean(revisionDir && existsSync && existsSync(revisionDir) && !installed);
  const base = {
    supported: Boolean(artifact),
    installed,
    partial,
    valid: false,
    checksumStatus: 'notChecked',
    validationStatus: installed ? 'installed' : partial ? 'notConfigured' : 'notConfigured',
    reason: unsafePathError?.message || (installed ? null : 'Run speaker setup or repair to install the current Speakrs models.'),
    modelCacheDir,
    revisionDir,
    revision,
    expectedFiles: files.length,
    missingFiles: missing,
    artifact,
  };

  if (unsafePathError) {
    return {
      ...base,
      supported: false,
      validationStatus: 'error',
    };
  }
  const modelPackPinned = validateSpeakrsModelTransport(modelPack, files);
  if (!artifact || files.length === 0 || !modelPackPinned) {
    return {
      ...base,
      supported: false,
      valid: false,
      reason: 'No complete pinned Speakrs model set is configured for this platform.',
      validationStatus: 'unsupported',
    };
  }
  if (!installed) {
    return base;
  }
  if (!verifyChecksum) {
    return {
      ...base,
      valid: true,
      validationStatus: 'installed',
    };
  }

  for (const file of files) {
    const filePath = resolveModelFile(file);
    const fingerprint = verifyChecksumIfChanged ? getArtifactFingerprint(filePath, fsModule) : null;
    if (fingerprint) {
      const cached = speakrsChecksumFingerprintCache.get(fingerprint);
      if (cached && cached.expectedSha256 === file.sha256 && cached.actualSha256 === file.sha256) {
        continue;
      }
    }
    const actualSha256 = await hashFileSha256(filePath, fsModule);
    if (actualSha256 !== file.sha256) {
      if (fingerprint) {
        speakrsChecksumFingerprintCache.delete(fingerprint);
      }
      return {
        ...base,
        valid: false,
        checksumStatus: 'mismatch',
        validationStatus: 'error',
        reason: `Speakrs model file checksum does not match the pinned checksum: ${file.path}.`,
        actualSha256,
      };
    }
    if (fingerprint) {
      speakrsChecksumFingerprintCache.set(fingerprint, {
        expectedSha256: file.sha256,
        actualSha256,
      });
    }
  }

  return {
    ...base,
    valid: true,
    checksumStatus: 'match',
    validationStatus: 'ready',
    reason: null,
  };
}

// Speakrs has no private runtime to check: on Windows and Linux it loads only the
// NVIDIA driver, on macOS Core ML. A `runtimes/speakrs-ort` tree of an earlier
// version is not read, only counted and removed.
async function checkSpeakrsRuntimeCache({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  catalog = AI_MODEL_CATALOG,
} = {}) {
  return {
    supported: true,
    installed: true,
    partial: false,
    valid: true,
    skipped: true,
    validationStatus: 'ready',
    reason: null,
    runtimeDir: getSpeakrsOrtRuntimeDir(userDataDir),
    artifact: getSpeakrsSetupArtifactsForPlatform(platform, arch, catalog),
  };
}

module.exports = {
  resolveSpeakrsCliPath,
  getSpeakrsCliMissingMessage,
  getPackagedSpeakrsCliPreflightError,
  resolveSpeakrsCliPathForSpawn,
  resolveSpawnDiarizationEngine,
  assertSpeakrsOnlyEngine,
  resolveSpeakrsMode,
  canStartGuidedDiarization,
  buildSpeakrsSpawnEnv,
  checkSpeakrsModelCache,
  checkSpeakrsRuntimeCache,
};
