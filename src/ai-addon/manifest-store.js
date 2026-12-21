'use strict';

const crypto = require('crypto');
const { getSummaryLanguagePolicy } = require('../summary-language-policy');
const { getSummaryModelFit } = require('./summary-device-fit');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  AI_MODEL_CATALOG,
  buildAiAddonStatus,
  getAiAddonPaths,
  getCompatibleLegacySummaryRuntimes,
  getKnownSummaryModelById,
  getRetiredSummaryModelById,
  getRetiredSummaryModelList,
  getSpeakrsSetupArtifactsForPlatform,
  getSummaryArtifactForPlatform,
  getSummaryAvailability,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeCudaMajor,
  isLegacyCuda12SummaryRuntime,
  loadAiAddonManifest,
  normalizeAiAddonManifest,
} = require('../ai-addon-state');
const {
  SPEAKRS_DIARIZATION_ENGINES,
  SPEAKRS_MODEL_PACK_REVISION,
  getSpeakrsExtractedRuntimeDllPins,
  getSpeakrsRequiredRuntimeLibraryNames,
  resolveContainedSpeakrsPath,
} = require('./speakrs-pack-spec');
const {
  getManagedLinuxCudaLibraryDirs,
  getManagedLinuxCudaRuntimeTarget,
} = require('../main-process/cuda-runtime-helpers');
const {
  buildContainedLinuxCudaLibraryPath,
  isWorldWritableMode,
  lstatRejectSymlink,
  resolveRequiredLinuxCudaLibraryPath,
  resolveLinuxCudaDriverLibraryDirs,
  validateLinuxCudaManagedRoot,
} = require('../main-process/linux-cuda-runtime-helpers');
const {
  verifyRegularNonSymlinkDirectory,
} = require('../main-process/system-cuda-detector');
const {
  getLinuxCudaDriverLibraryAllowlist,
  getLinuxCudaRequiredLibraries,
} = require('../main-process/linux-cuda-runtime-catalog');
const {
  SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
  getPackagedSpeakrsIntegrityError,
  inspectPackagedSpeakrsLayout,
} = require('./speakrs-cli-integrity');
const { isAllowedDownloadUrl } = require('./download-helpers');
const {
  STORE_BUNDLED_RUNTIME_MISSING,
  normalizeDistributionCapabilities,
} = require('../main/distribution-mode');

const HASH_YIELD_BYTES = 8 * 1024 * 1024;
const HUGGING_FACE_ENV_KEY_PATTERN = /^(HF_|HUGGINGFACE_|HUGGING_FACE_|TRANSFORMERS_)/i;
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

function getDirectorySizeBytes(dirPath, fsModule = fs) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  if (!dirPath || !existsSync || !readdirSync || !statSync || !existsSync(dirPath)) {
    return 0;
  }

  let total = 0;
  const queue = [dirPath];
  while (queue.length) {
    const currentDir = queue.shift();
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = path.join(currentDir, entry.name);
      const entryStats = statSync(entryPath);
      const isDirectory = typeof entry.isDirectory === 'function'
        ? entry.isDirectory()
        : entryStats.isDirectory();
      if (isDirectory) {
        queue.push(entryPath);
      } else if (typeof entryStats.size === 'number') {
        total += entryStats.size;
      }
    }
  }

  return total;
}

function getFileSizeBytes(filePath, fsModule = fs) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  if (!filePath || !existsSync || !statSync || !existsSync(filePath)) {
    return 0;
  }

  const stats = statSync(filePath);
  if (stats && typeof stats.isDirectory === 'function' && stats.isDirectory()) {
    return 0;
  }
  return typeof stats.size === 'number' ? stats.size : 0;
}

function safePathSegment(value) {
  return String(value || 'model')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'model';
}

function getSummaryModelCacheDir(userDataDir, modelId) {
  return path.join(getAiAddonPaths(userDataDir).summaryModelCacheDir, safePathSegment(modelId));
}

function getDiarizationModelCacheDir(userDataDir, modelId) {
  return path.join(getAiAddonPaths(userDataDir).diarizationModelCacheDir, safePathSegment(modelId));
}

function getSpeakrsModelCacheDir(userDataDir) {
  return getAiAddonPaths(userDataDir).speakrsModelCacheDir;
}

function getSpeakrsOrtRuntimeDir(userDataDir) {
  return getAiAddonPaths(userDataDir).speakrsOrtRuntimeDir;
}

function getSpeakrsModelRevisionDir(userDataDir, revision = SPEAKRS_MODEL_PACK_REVISION) {
  return path.join(getSpeakrsModelCacheDir(userDataDir), safePathSegment(revision));
}

function getNativeSpeakrsModelDir(userDataDir, revision, installId) {
  return installId && /^[0-9a-f]{32}$/.test(installId)
    ? path.join(getSpeakrsModelRevisionDir(userDataDir, revision), installId)
    : null;
}

function validateSpeakrsModelTransport(modelPack, requiredFiles) {
  if (modelPack?.transport !== 'files') {
    return Boolean(modelPack?.fileName && modelPack.archiveFormat && modelPack.downloadUrl
      && isAllowedDownloadUrl(modelPack.downloadUrl) && isPinnedSha256(modelPack.sha256)
      && Number(modelPack.sizeBytes) > 0);
  }
  const sources = modelPack.files;
  if (!Array.isArray(sources) || sources.length === 0 || sources.length !== requiredFiles.length) {
    return false;
  }
  const pins = new Map(requiredFiles.map((file) => [file.path, file]));
  return pins.size === sources.length && sources.every((file) => {
    const pin = pins.get(file.path);
    pins.delete(file.path);
    return pin && file.sizeBytes === pin.sizeBytes && Number.isSafeInteger(file.sizeBytes)
      && file.sizeBytes > 0 && file.sha256 === pin.sha256 && isPinnedSha256(file.sha256)
      && isAllowedDownloadUrl(file.downloadUrl);
  });
}

function inspectNativeSpeakrsPath(userDataDir, filePath, fsModule = fs) {
  const relative = path.relative(path.resolve(userDataDir), path.resolve(filePath));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Speakrs model path is outside the managed profile.');
  }
  const parts = relative.split(path.sep);
  let candidate = path.resolve(userDataDir);
  let stats;
  for (const [index, part] of parts.entries()) {
    candidate = path.join(candidate, part);
    stats = fsModule.lstatSync(candidate);
    if (stats.isSymbolicLink() || (index < parts.length - 1 && !stats.isDirectory())) {
      throw new Error('Speakrs model path contains an unsafe file or directory.');
    }
  }
  return stats;
}

function getSpeakrsSourceFilePath(userDataDir, file, revision = SPEAKRS_MODEL_PACK_REVISION) {
  if (!file || !file.path) {
    return null;
  }
  return resolveContainedSpeakrsPath(getSpeakrsModelRevisionDir(userDataDir, revision), file.path);
}

function getSpeakrsCliExecutableName(platform = process.platform) {
  return platform === 'win32' ? 'speakrs-cli.exe' : 'speakrs-cli';
}

function getBundledSpeakrsCliPath({
  platform = process.platform,
  resourcesPath = process.resourcesPath,
} = {}) {
  if (!resourcesPath) {
    return null;
  }
  return path.join(resourcesPath, 'bin', getSpeakrsCliExecutableName(platform));
}

function isNativeSpeakrsCliPath(cliPath, platform = process.platform) {
  if (!cliPath || typeof cliPath !== 'string') {
    return false;
  }
  const baseName = path.basename(cliPath);
  if (baseName.toLowerCase().endsWith('.py')) {
    return false;
  }
  return baseName === getSpeakrsCliExecutableName(platform);
}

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
    : 'Speakrs CLI is not available.';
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

function linuxAllowlistedLibraryExists(fileName, fsModule = fs) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync') || fs.realpathSync;
  const statSync = bindFsMethod(fsModule, 'statSync');
  if (!fileName || !existsSync || !realpathSync || !statSync) {
    return false;
  }
  for (const dir of getLinuxCudaDriverLibraryAllowlist()) {
    const candidate = path.join(dir, fileName);
    if (!existsSync(candidate)) {
      continue;
    }
    try {
      const realFile = realpathSync(candidate);
      const stats = statSync(realFile);
      if (!stats || typeof stats.isFile !== 'function' || !stats.isFile()) {
        continue;
      }
      for (const allowed of getLinuxCudaDriverLibraryAllowlist()) {
        try {
          const realAllowed = realpathSync(allowed);
          const relative = path.relative(realAllowed, realFile);
          if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
            return true;
          }
        } catch (_error) {
          // Candidate allowlist directory may be absent.
        }
      }
    } catch (_error) {
      continue;
    }
  }
  return false;
}

function prependUniquePathEntry(currentPath, entry, delimiter = path.delimiter) {
  if (!entry) {
    return currentPath || '';
  }
  const parts = String(currentPath || '').split(delimiter).filter(Boolean);
  const normalizedEntry = path.normalize(entry);
  const filtered = parts.filter((part) => path.normalize(part) !== normalizedEntry);
  return [entry, ...filtered].join(delimiter);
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
  if (platform === 'win32' && !directFiles) {
    const ortDir = getSpeakrsOrtRuntimeDir(userDataDir);
    const currentPath = extra.PATH || env.PATH || process.env.PATH || '';
    speakrsEnv.PATH = prependUniquePathEntry(currentPath, ortDir);
    speakrsEnv.ORT_DYLIB_PATH = path.join(ortDir, 'onnxruntime.dll');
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

function isSafeSummaryArtifactFileName(fileName) {
  return typeof fileName === 'string'
    && fileName.length > 0
    && !fileName.includes('\0')
    && !fileName.includes(':')
    && !fileName.includes('/')
    && !fileName.includes('\\')
    && fileName !== '.'
    && fileName !== '..'
    && path.basename(fileName) === fileName;
}

function isSafeSummaryRepoPath(repoPath) {
  if (
    typeof repoPath !== 'string'
    || repoPath.length === 0
    || repoPath.includes('\0')
    || repoPath.includes(':')
    || repoPath.includes('\\')
    || repoPath.startsWith('/')
    || repoPath.endsWith('/')
  ) {
    return false;
  }
  const parts = repoPath.split('/');
  return parts.every((part) => (
    part.length > 0
    && part !== '.'
    && part !== '..'
    && path.basename(part) === part
  ));
}

function getSummaryArtifactFiles(artifact) {
  if (!artifact) {
    return [];
  }
  if (Array.isArray(artifact.files) && artifact.files.length > 0) {
    return artifact.files;
  }
  if (!artifact.fileName) {
    return [];
  }
  return [{
    fileName: artifact.fileName,
    ...(artifact.source?.repoPath ? { repoPath: artifact.source.repoPath } : {}),
    sha256: artifact.sha256 || null,
    sizeBytes: Number(artifact.estimatedSizeBytes || artifact.source?.sizeBytes) || null,
    downloadUrl: artifact.downloadUrl || null,
  }];
}

function getSummaryArtifactFilePaths(userDataDir, artifact) {
  if (!artifact) {
    return [];
  }
  const modelCacheDir = getSummaryModelCacheDir(userDataDir, artifact.modelId);
  return getSummaryArtifactFiles(artifact).map((file) => ({
    ...file,
    filePath: isSafeSummaryArtifactFileName(file?.fileName)
      ? path.join(modelCacheDir, file.fileName)
      : null,
  }));
}

function getSummaryArtifactPath(userDataDir, artifact) {
  if (!artifact || !isSafeSummaryArtifactFileName(artifact.fileName)) {
    return null;
  }

  return path.join(getSummaryModelCacheDir(userDataDir, artifact.modelId), artifact.fileName);
}

// Legacy archives lack expansion pins; reserve three times their compressed size.
function getSummaryRuntimePeakBytes(runtimeArtifact) {
  return (runtimeArtifact?.artifacts || []).reduce((sum, archive) => {
    const compressed = Number(archive.sizeBytes) || 0;
    const expanded = Number(archive.expandedBytes);
    return sum + compressed + (Number.isSafeInteger(expanded) && expanded > 0 ? expanded : compressed * 2);
  }, 0);
}

// Count only allocated regular-file blocks that removing the temporary tree will
// actually free. Do not follow symlinks, cross mounts, or count hard links.
function getReclaimableAllocatedBytes(target, device, fsModule = fs) {
  try {
    const stats = fsModule.lstatSync(target);
    if (stats.dev !== device || stats.isSymbolicLink()) return 0;
    if (stats.isDirectory()) {
      return fsModule.readdirSync(target).reduce((sum, name) =>
        sum + getReclaimableAllocatedBytes(path.join(target, name), device, fsModule), 0);
    }
    if (!stats.isFile() || stats.nlink !== 1 || !Number.isFinite(stats.blocks)) return 0;
    return Math.min(Number(stats.size) || 0, Math.max(0, stats.blocks * 512));
  } catch (_) {
    return 0;
  }
}

function getCommittedMultiShardBytes(artifactFiles, device, fsModule = fs) {
  if (!Array.isArray(artifactFiles) || artifactFiles.length <= 1) {
    return 0;
  }
  let committed = 0;
  for (const file of artifactFiles) {
    const expectedSize = Number(file?.sizeBytes) || 0;
    if (!file?.filePath || expectedSize <= 0) {
      continue;
    }
    try {
      const stats = fsModule.lstatSync(file.filePath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        continue;
      }
      if (device != null && stats.dev !== device) {
        continue;
      }
      if (Number(stats.size) === expectedSize) {
        committed += expectedSize;
      }
    } catch (_) {
      // Shard is not yet committed on disk.
    }
  }
  return committed;
}

// Setup removes runtime staging before creating it again. Direct downloads
// truncate their temporary file; HF downloads keep it until the new file has
// been fetched and verified, so it cannot pay for that download.
function getSummaryStorageFit({
  userDataDir,
  artifact,
  runtimeArtifact,
  cache,
  runtimeCache,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  distributionMode = null,
}) {
  if (!artifact || !runtimeArtifact) return null;
  const isStore = !normalizeDistributionCapabilities(distributionMode).allowsRuntimeCodeDownload
    || Boolean(runtimeCache && runtimeCache.bundledRuntime);
  const modelPath = getSummaryArtifactPath(userDataDir, artifact);
  const runtimeDir = isStore ? null : getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
  if (!modelPath || (!isStore && !runtimeDir)) return null;
  const artifactFiles = getSummaryArtifactFilePaths(userDataDir, artifact);
  const pinnedFilesTotalBytes = Array.isArray(artifact.files) && artifact.files.length > 0
    ? artifactFiles.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0)
    : 0;
  const modelBytes = Math.max(Number(artifact.estimatedSizeBytes) || 0, pinnedFilesTotalBytes);
  const runtimeReadyForInstall = Boolean(runtimeCache?.valid && !runtimeCache?.runtimeOutdated);
  const directReclaimPaths = artifactFiles
    .map((file) => (file.filePath ? `${file.filePath}.download` : null))
    .filter(Boolean);
  const parts = [
    { target: path.dirname(modelPath), required: cache?.valid ? 0 : modelBytes,
      committedShards: !cache?.valid && cache?.checksumStatus !== 'mismatch' && artifactFiles.length > 1 ? artifactFiles : null,
      reclaim: artifact.source?.provider === 'huggingface' || (!isStore && !runtimeReadyForInstall)
        ? null
        : (directReclaimPaths.length > 0 ? directReclaimPaths : [`${modelPath}.download`]) },
    ...(isStore ? [] : [{
      target: path.dirname(runtimeDir),
      required: runtimeReadyForInstall ? 0 : getSummaryRuntimePeakBytes(runtimeArtifact),
      reclaim: [`${runtimeDir}.staging`],
    }]),
  ];
  const volumes = new Map();
  let unknownRequired = 0;
  for (const part of parts.filter((item) => item.required > 0)) {
    try {
      let existing = part.target;
      while (!fsModule.existsSync(existing)) {
        const parent = path.dirname(existing);
        if (parent === existing) throw new Error('Destination volume unavailable');
        existing = parent;
      }
      const volume = fsModule.statfsSync(existing);
      const available = Number(volume.bavail) * Number(volume.bsize);
      if (!Number.isFinite(available) || available < 0) throw new Error('Invalid free space');
      let device = null;
      try {
        device = fsModule.statSync(existing).dev ?? null;
      } catch (_) {
        device = null;
      }
      const reclaimTargets = Array.isArray(part.reclaim) ? part.reclaim : (part.reclaim ? [part.reclaim] : []);
      const reclaimable = device != null
        ? reclaimTargets.reduce((sum, targetPath) => sum + getReclaimableAllocatedBytes(targetPath, device, fsModule), 0)
        : 0;
      const committedBytes = device != null && Array.isArray(part.committedShards)
        ? getCommittedMultiShardBytes(part.committedShards, device, fsModule)
        : 0;
      const required = Math.max(0, part.required - committedBytes - reclaimable);
      const key = device == null ? existing : device;
      const group = volumes.get(key) || { requiredBytes: 0, availableBytes: available };
      group.requiredBytes += required;
      group.availableBytes = Math.min(group.availableBytes, available);
      volumes.set(key, group);
    } catch (_) {
      unknownRequired += part.required;
    }
  }
  const groups = [...volumes.values()];
  const blockedGroups = groups.filter((group) => group.requiredBytes > group.availableBytes);
  if (blockedGroups.length) {
    const worst = blockedGroups.reduce((a, b) => (b.requiredBytes - b.availableBytes > a.requiredBytes - a.availableBytes ? b : a));
    return { ...worst, blocked: true, reason: 'Not enough free disk space for the summary model download and setup.' };
  }
  if (unknownRequired) return { requiredBytes: unknownRequired + groups.reduce((sum, group) => sum + group.requiredBytes, 0), availableBytes: null, blocked: false, reason: null };
  if (!groups.length) return { requiredBytes: 0, availableBytes: null, blocked: false, reason: null };
  const limiting = groups.reduce((a, b) => (b.requiredBytes - b.availableBytes > a.requiredBytes - a.availableBytes ? b : a));
  return { ...limiting, blocked: false, reason: null };
}

function getBundledSummaryRuntimeDir(resourcesPath = process.resourcesPath) {
  if (typeof resourcesPath !== 'string' || !resourcesPath.trim()) {
    return null;
  }
  return path.join(resourcesPath, 'runtimes', 'llama-cpp');
}

function isStoreSummaryDistribution(distributionMode) {
  return !normalizeDistributionCapabilities(distributionMode).allowsRuntimeCodeDownload;
}

function getSharedSummaryRuntimeDir(userDataDir, artifact, catalog = AI_MODEL_CATALOG) {
  if (!artifact) {
    return null;
  }
  const runtime = getSummaryRuntimeArtifactForPlatform(artifact.platform, artifact.arch, catalog, artifact.modelId);
  const runtimeId = artifact.runtimeArtifactId || runtime?.id;
  if (!runtimeId) {
    return null;
  }
  return path.join(getAiAddonPaths(userDataDir).rootDir, 'runtimes', 'llama-cpp', safePathSegment(runtimeId));
}

function getLegacySummaryRuntimeDir(userDataDir, artifact) {
  if (!artifact) {
    return null;
  }
  return path.join(
    getSummaryModelCacheDir(userDataDir, artifact.modelId),
    'runtime',
    artifact.platform ? `${artifact.platform}-${artifact.arch}` : 'current',
  );
}

function getSummaryRuntimeDir(userDataDir, artifact, fsModule = fs, catalog = AI_MODEL_CATALOG) {
  if (artifact?.runtimeDirOverride) return artifact.runtimeDirOverride;
  if (!artifact) return null;
  const shared = getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
  const legacy = getLegacySummaryRuntimeDir(userDataDir, artifact);
  if (!shared) {
    return legacy && fsModule.existsSync?.(legacy) ? legacy : null;
  }
  // Legacy installs stay readable until explicitly adopted after verification.
  return fsModule.existsSync?.(shared) || !fsModule.existsSync?.(legacy) ? shared : legacy;
}

function getSummaryRuntimeExecutablePath(userDataDir, artifact, runtimeArtifact, fsModule = fs, catalog = AI_MODEL_CATALOG) {
  const executableName = runtimeArtifact && runtimeArtifact.executableName;
  const runtimeTarget = runtimeArtifact?.id && artifact
    ? { ...artifact, runtimeArtifactId: runtimeArtifact.id }
    : artifact;
  const runtimeDir = executableName ? getSummaryRuntimeDir(userDataDir, runtimeTarget, fsModule, catalog) : null;
  return runtimeDir && executableName ? path.join(runtimeDir, executableName) : null;
}

function getSummaryRuntimeExtractDir(userDataDir, artifact, runtimeArtifact, fsModule = fs, catalog = AI_MODEL_CATALOG) {
  const runtimeDir = getSummaryRuntimeDir(userDataDir, artifact, fsModule, catalog);
  return runtimeDir ? path.join(runtimeDir, 'extract') : null;
}

function getSummaryRuntimeArchiveDir(userDataDir, artifact, fsModule = fs, catalog = AI_MODEL_CATALOG) {
  const runtimeDir = getSummaryRuntimeDir(userDataDir, artifact, fsModule, catalog);
  return runtimeDir ? path.join(runtimeDir, 'archives') : null;
}

function getSummaryRuntimeArchivePath(userDataDir, artifact, runtimeArchive, fsModule = fs, catalog = AI_MODEL_CATALOG) {
  if (!runtimeArchive || !runtimeArchive.fileName) {
    return null;
  }
  const archiveDir = getSummaryRuntimeArchiveDir(userDataDir, artifact, fsModule, catalog);
  return archiveDir ? path.join(archiveDir, runtimeArchive.fileName) : null;
}

function findRuntimeExecutablePath(runtimeDir, executableName, fsModule = fs) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  if (!runtimeDir || !executableName || !existsSync || !readdirSync || !statSync || !existsSync(runtimeDir)) {
    return null;
  }

  const visited = new Set();
  const searchRoot = (rootDir) => {
    const queue = [rootDir];
    while (queue.length) {
      const currentDir = queue.shift();
      const normalizedDir = path.normalize(currentDir);
      if (visited.has(normalizedDir)) {
        continue;
      }
      visited.add(normalizedDir);
      for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
        const entryPath = path.join(currentDir, entry.name);
        const isDirectory = typeof entry.isDirectory === 'function'
          ? entry.isDirectory()
          : statSync(entryPath).isDirectory();
        if (!isDirectory && entry.name === executableName) {
          return entryPath;
        }
        if (isDirectory) {
          queue.push(entryPath);
        }
      }
    }

    return null;
  };

  const extractDir = path.join(runtimeDir, 'extract');
  const extractMatch = existsSync(extractDir) ? searchRoot(extractDir) : null;
  if (extractMatch) {
    return extractMatch;
  }

  return searchRoot(runtimeDir);
}

function bindFsMethod(fsModule, methodName) {
  const method = fsModule && fsModule[methodName];
  return typeof method === 'function' ? method.bind(fsModule) : undefined;
}

function loadManifest({ userDataDir, fsModule = fs, catalog = AI_MODEL_CATALOG } = {}) {
  const manifest = loadAiAddonManifest({
    userDataDir,
    existsSync: bindFsMethod(fsModule, 'existsSync'),
    readFileSync: bindFsMethod(fsModule, 'readFileSync'),
    catalog,
  }).manifest;
  return dropHiddenRetiredSummaryRecords(manifest, { userDataDir, fsModule, catalog });
}

// A retired model is never downloaded again. A record of one with no files, not
// ready and no pending removal (such as an old download error) is hidden from
// the library, so it is treated as absent: not the default and not the feature
// status. Only the record goes; nothing on disk is touched.
function dropHiddenRetiredSummaryRecords(manifest, { userDataDir, fsModule, catalog }) {
  const models = manifest?.summaryLibrary?.models || {};
  const hiddenIds = getRetiredSummaryModelList(catalog)
    .map((retired) => retired.id)
    .filter((id) => {
      const entry = models[id];
      return entry && entry.status !== 'ready' && entry.removalPending !== true
        && getDirectorySizeBytes(getSummaryModelCacheDir(userDataDir, id), fsModule) === 0;
    });
  if (!hiddenIds.length) {
    return manifest;
  }
  const nextModels = { ...models };
  for (const id of hiddenIds) delete nextModels[id];
  const summary = manifest.features?.summary;
  return normalizeAiAddonManifest({
    ...manifest,
    features: {
      ...manifest.features,
      summary: summary && hiddenIds.includes(summary.modelId)
        ? { status: 'notConfigured', modelId: summary.modelId, profile: summary.profile }
        : summary,
    },
    summaryLibrary: {
      ...manifest.summaryLibrary,
      defaultModelId: hiddenIds.includes(manifest.summaryLibrary.defaultModelId) ? null : manifest.summaryLibrary.defaultModelId,
      models: nextModels,
    },
  }, catalog);
}

function writeFileAtomicSync(fsModule, targetPath, contents) {
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  const writeFileSync = bindFsMethod(fsModule, 'writeFileSync');
  const renameSync = bindFsMethod(fsModule, 'renameSync');
  const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');

  if (!writeFileSync) {
    throw new Error('File system does not support writing AI add-on state.');
  }

  try {
    writeFileSync(tempPath, contents, 'utf8');
    if (renameSync) {
      renameSync(tempPath, targetPath);
    } else {
      writeFileSync(targetPath, contents, 'utf8');
      if (unlinkSync) {
        unlinkSync(tempPath);
      }
    }
  } finally {
    const existsSync = bindFsMethod(fsModule, 'existsSync');
    if (existsSync && unlinkSync && existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch (error) {
        // Best effort cleanup only.
      }
    }
  }
}

function saveAiAddonManifest({ userDataDir, manifest, fsModule = fs, catalog = AI_MODEL_CATALOG } = {}) {
  const paths = getAiAddonPaths(userDataDir);
  const mkdirSync = bindFsMethod(fsModule, 'mkdirSync');
  const normalized = normalizeAiAddonManifest(manifest, catalog);

  if (mkdirSync) {
    mkdirSync(paths.rootDir, { recursive: true });
  }

  writeFileAtomicSync(fsModule, paths.manifestPath, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

function updateManifestFeature({ userDataDir, feature, updates, fsModule = fs, catalog = AI_MODEL_CATALOG } = {}) {
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  const library = manifest.summaryLibrary;
  let syncedSummaryUpdate = updates;
  if (feature === 'summary' && updates.modelId) {
    const entry = { ...(library.models[updates.modelId] || {}), ...updates };
    library.models[updates.modelId] = entry;
    // A retired model stays the default only for someone who already chose it.
    if (!library.defaultModelId && updates.status === 'ready' && !getRetiredSummaryModelById(updates.modelId, catalog)) {
      library.defaultModelId = updates.modelId;
    }
    if (library.defaultModelId && library.models[library.defaultModelId]) {
      syncedSummaryUpdate = library.models[library.defaultModelId];
    }
  }
  const nextManifest = normalizeAiAddonManifest({
    ...manifest,
    features: {
      ...manifest.features,
      [feature]: feature === 'summary' && library.defaultModelId && library.models[library.defaultModelId]
        ? syncedSummaryUpdate
        : {
          ...manifest.features[feature],
          ...updates,
        },
    },
  }, catalog);

  return saveAiAddonManifest({ userDataDir, manifest: nextManifest, fsModule, catalog });
}

function checkDiarizationCache({ userDataDir }) {
  return {
    cacheDir: getSpeakrsModelCacheDir(userDataDir),
    provider: 'huggingface',
    managedBy: 'speakrs',
  };
}

function buildDiarizationStorageFootprint({
  userDataDir,
  packCache,
  runtimeCache,
  fsModule = fs,
  includeSizes = false,
} = {}) {
  const addonPaths = getAiAddonPaths(userDataDir);
  const modelCacheDir = addonPaths.speakrsModelCacheDir;
  const runtimeDir = addonPaths.speakrsOrtRuntimeDir;
  const modelCacheBytes = includeSizes ? getDirectorySizeBytes(modelCacheDir, fsModule) : null;
  const runtimeBytes = includeSizes ? getDirectorySizeBytes(runtimeDir, fsModule) : null;
  const estimatedPackBytes = Array.isArray(packCache?.artifact?.modelFiles)
    ? packCache.artifact.modelFiles.reduce((total, file) => total + (Number(file.sizeBytes) || 0), 0)
    : null;
  const directFiles = packCache?.artifact?.modelPack?.transport === 'files';
  const estimatedRuntimeBytes = !directFiles && Array.isArray(runtimeCache?.artifact?.runtimeArtifacts)
    ? runtimeCache.artifact.runtimeArtifacts.reduce((total, file) => total + (Number(file.sizeBytes) || 0), 0)
    : null;
  const runtimeFamilies = directFiles ? [] : ['speakrs-ort'];
  const estimatedInstalledBytes = (estimatedPackBytes || 0) + (estimatedRuntimeBytes || 0) || null;

  return {
    modelCacheDir,
    dependencyDir: null,
    runtimeDir,
    modelCacheBytes,
    dependencyBytes: null,
    runtimeBytes,
    installedBytes: includeSizes
      ? (modelCacheBytes || 0) + (runtimeBytes || 0)
      : null,
    installedBytesAccuracy: includeSizes ? 'actual' : 'notScanned',
    estimatedInstalledBytes,
    estimatedDownloadBytes: (estimatedPackBytes || 0) + (estimatedRuntimeBytes || 0) || null,
    runtimeFamilies,
  };
}

function buildSummaryStorageFootprint({
  userDataDir,
  modelId,
  cache,
  runtimeCache,
  fsModule = fs,
  includeSizes = false,
  distributionMode = null,
} = {}) {
  const isBundledRuntime = Boolean(runtimeCache?.bundledRuntime) || isStoreSummaryDistribution(distributionMode);
  const modelCacheDir = cache?.modelCacheDir || getSummaryModelCacheDir(userDataDir, modelId);
  const runtimeDir = runtimeCache?.runtimeDir || null;
  const cacheBytes = includeSizes ? getDirectorySizeBytes(modelCacheDir, fsModule) : null;
  const runtimeBytes = includeSizes ? (isBundledRuntime ? 0 : getDirectorySizeBytes(runtimeDir, fsModule)) : null;
  const artifactFilePaths = includeSizes && cache?.installed && cache?.artifact
    ? getSummaryArtifactFilePaths(userDataDir, cache.artifact).map((file) => file.filePath).filter(Boolean)
    : [];
  const artifactSize = includeSizes && cache?.installed
    ? (artifactFilePaths.length > 0
      ? artifactFilePaths.reduce((sum, filePath) => sum + getFileSizeBytes(filePath, fsModule), 0)
      : (typeof cache?.artifactPath === 'string' ? getFileSizeBytes(cache.artifactPath, fsModule) : 0))
    : 0;
  const modelBytes = artifactSize || (cache?.installed ? cache?.estimatedSizeBytes || 0 : 0);
  const estimatedModelBytes = cache?.artifact?.estimatedSizeBytes || null;
  const estimatedRuntimeBytes = isBundledRuntime
    ? 0
    : (Array.isArray(runtimeCache?.runtimeArtifact?.artifacts)
      ? runtimeCache.runtimeArtifact.artifacts.reduce((total, artifact) => total + (Number(artifact.sizeBytes) || 0), 0)
      : null);
  const estimatedInstalledBytes = (estimatedModelBytes || 0) + (estimatedRuntimeBytes || 0) || null;

  return {
    modelCacheDir,
    runtimeDir,
    modelBytes,
    runtimeBytes,
    cacheBytes,
    bundledRuntime: isBundledRuntime,
    installedBytes: includeSizes ? cacheBytes : null,
    installedBytesAccuracy: includeSizes ? 'actual' : 'notScanned',
    estimatedInstalledBytes,
    estimatedModelBytes,
    estimatedRuntimeBytes,
    runtimeFamilies: runtimeCache?.runtimeArtifact?.runtimeFamilies || ['llama.cpp'],
  };
}

function buildGpuRuntimeFootprint({ platform, diarization, summary }) {
  return {
    platform,
    warnings: [],
    totalInstalledBytes: (diarization?.storage?.installedBytes || 0) + (summary?.storage?.installedBytes || 0),
    estimatedTotalInstalledBytes: (diarization?.storage?.estimatedInstalledBytes || 0) + (summary?.storage?.estimatedInstalledBytes || 0),
  };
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
      if (filePath && directFiles) {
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
    if (!filePath || !existsSync?.(filePath)) {
      missing.push(file.path);
      continue;
    }
    const actualSize = getFileSizeBytes(filePath, fsModule);
    if (Number(file.sizeBytes) && actualSize !== Number(file.sizeBytes)) {
      sizeMismatches.push(file.path);
    }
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
    reason: unsafePathError?.message || (installed ? null : directFiles
      ? 'Run speaker setup or repair to install the current Speakrs models.'
      : 'Speakrs model pack is not installed.'),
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

function findNamedFiles(rootDir, fileNames, fsModule = fs) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  const wanted = new Set(fileNames);
  const found = new Map();
  if (!rootDir || !existsSync || !readdirSync || !statSync || !existsSync(rootDir) || wanted.size === 0) {
    return found;
  }
  const queue = [rootDir];
  while (queue.length && found.size < wanted.size) {
    const currentDir = queue.shift();
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = path.join(currentDir, entry.name);
      const isDirectory = typeof entry.isDirectory === 'function'
        ? entry.isDirectory()
        : statSync(entryPath).isDirectory();
      if (isDirectory) {
        queue.push(entryPath);
      } else if (wanted.has(entry.name)) {
        found.set(entry.name, entryPath);
      }
    }
  }
  return found;
}

async function hashPinnedSpeakrsFile({
  filePath,
  pin,
  name,
  fsModule,
  verifyChecksum,
  verifyChecksumIfChanged,
  missing,
  invalid,
} = {}) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  if (!existsSync?.(filePath)) {
    missing.push(name);
    return;
  }
  const actualSize = getFileSizeBytes(filePath, fsModule);
  if (actualSize !== pin.sizeBytes) {
    invalid.add(name);
  }
  if (!verifyChecksum) {
    return;
  }
  const fingerprint = verifyChecksumIfChanged ? getArtifactFingerprint(filePath, fsModule) : null;
  const cached = fingerprint ? speakrsChecksumFingerprintCache.get(fingerprint) : null;
  if (cached && cached.expectedSha256 === pin.sha256 && cached.actualSha256 === pin.sha256) {
    return;
  }
  const actualSha256 = await hashFileSha256(filePath, fsModule);
  if (actualSha256 !== pin.sha256) {
    invalid.add(name);
    if (fingerprint) {
      speakrsChecksumFingerprintCache.delete(fingerprint);
    }
    return;
  }
  if (fingerprint) {
    speakrsChecksumFingerprintCache.set(fingerprint, {
      expectedSha256: pin.sha256,
      actualSha256,
    });
  }
}

function collectUnexpectedSpeakrsRuntimeLoaderFiles({
  runtimeDir,
  platform = process.platform,
  expectedNames = [],
  fsModule = fs,
} = {}) {
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  if (!runtimeDir || !readdirSync) {
    throw new Error('File system cannot inspect the Speakrs runtime loader directory.');
  }
  if (existsSync && !existsSync(runtimeDir)) {
    return [];
  }
  const expected = new Set(expectedNames.map((name) => (
    platform === 'win32' ? String(name).toLowerCase() : String(name)
  )));
  const isLoaderFile = platform === 'win32'
    ? (name) => /\.dll$/i.test(name)
    : (name) => /\.so(?:\.|$)/.test(name);
  let entries;
  try {
    entries = readdirSync(runtimeDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  return entries
    .map((entry) => String(entry.name || ''))
    .filter((name) => isLoaderFile(name) && !expected.has(platform === 'win32' ? name.toLowerCase() : name))
    .sort();
}

async function checkSpeakrsRuntimeCache({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  verifyChecksum = false,
  verifyChecksumIfChanged = false,
} = {}) {
  const artifact = getSpeakrsSetupArtifactsForPlatform(platform, arch, catalog);
  const runtimeDir = getSpeakrsOrtRuntimeDir(userDataDir);
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const readFileSync = bindFsMethod(fsModule, 'readFileSync');
  const runtimeArtifacts = artifact?.runtimeArtifacts || [];
  const directFiles = artifact?.modelPack?.transport === 'files';
  // Only the legacy Windows ORT archive pack used an extracted runtime. Linux
  // Speakrs is driver-only since H-7 and never reads a private runtime.
  const requiresExtractedRuntime = !directFiles && platform === 'win32' && arch === 'x64';
  if (!requiresExtractedRuntime) {
    return {
      supported: true,
      installed: true,
      partial: false,
      valid: true,
      skipped: true,
      validationStatus: 'ready',
      reason: null,
      runtimeDir,
      artifact,
    };
  }
  const expectedNames = getSpeakrsRequiredRuntimeLibraryNames(platform, arch);
  const expectedDllPins = getSpeakrsExtractedRuntimeDllPins(runtimeArtifacts, platform, arch);
  const incompleteReason = 'No complete Speakrs ONNX Runtime artifact is configured for Windows.';
  if (!artifact || runtimeArtifacts.length === 0 || runtimeArtifacts.some((entry) => (
    !entry.id || !entry.fileName || !isPinnedSha256(entry.sha256) || !Number(entry.sizeBytes)
  )) || !expectedDllPins) {
    return {
      supported: false,
      installed: false,
      partial: Boolean(runtimeDir && existsSync?.(runtimeDir)),
      valid: false,
      skipped: false,
      validationStatus: 'unsupported',
      reason: incompleteReason,
      runtimeDir,
      missingFiles: expectedNames,
      artifact,
    };
  }

  const runtimeManifestPath = path.join(runtimeDir, 'install.json');
  let runtimeManifest = null;
  try {
    runtimeManifest = existsSync?.(runtimeManifestPath) && readFileSync
      ? JSON.parse(readFileSync(runtimeManifestPath, 'utf8'))
      : null;
  } catch (_error) {
    runtimeManifest = null;
  }
  const expectedArtifactPins = runtimeArtifacts.map((entry) => ({
    id: entry.id,
    sha256: entry.sha256,
  }));
  const manifestPinsMatch = JSON.stringify(runtimeManifest?.artifacts || null) === JSON.stringify(expectedArtifactPins);
  const missing = [];
  const invalid = new Set();
  for (const name of expectedNames) {
    await hashPinnedSpeakrsFile({
      filePath: path.join(runtimeDir, name),
      pin: expectedDllPins[name],
      name,
      fsModule,
      verifyChecksum,
      verifyChecksumIfChanged,
      missing,
      invalid,
    });
  }
  const unexpectedLoaderFiles = collectUnexpectedSpeakrsRuntimeLoaderFiles({
    runtimeDir,
    platform,
    expectedNames,
    fsModule,
  });
  for (const name of unexpectedLoaderFiles) {
    invalid.add(name);
  }

  const invalidFiles = [...invalid];
  const installed = manifestPinsMatch && missing.length === 0 && invalidFiles.length === 0;
  const partial = Boolean(runtimeDir && existsSync && existsSync(runtimeDir) && !installed);
  return {
    supported: true,
    installed,
    partial,
    valid: installed,
    skipped: false,
    validationStatus: installed ? 'ready' : (invalidFiles.length || (runtimeManifest && !manifestPinsMatch)) ? 'error' : 'notConfigured',
    reason: installed
      ? null
      : invalidFiles.length || (runtimeManifest && !manifestPinsMatch)
        ? 'Speakrs ONNX Runtime files failed integrity validation.'
        : missing.length
          ? `Speakrs ONNX Runtime is not installed. Missing: ${missing.join(', ')}.`
          : 'Speakrs ONNX Runtime is not installed.',
    runtimeDir,
    missingFiles: missing,
    invalidFiles,
    runtimeManifestPath,
    runtimeManifest,
    artifact,
  };
}

function hasSpeakrsLocalState({ userDataDir, packCache, runtimeCache, fsModule = fs } = {}) {
  const runtimePresent = Boolean(
    runtimeCache
    && runtimeCache.skipped !== true
    && (runtimeCache.installed || runtimeCache.partial)
  );
  if (packCache?.installed || packCache?.partial || runtimePresent) {
    return true;
  }
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const modelDir = getSpeakrsModelCacheDir(userDataDir);
  const runtimeDir = getSpeakrsOrtRuntimeDir(userDataDir);
  return Boolean(existsSync && ((modelDir && existsSync(modelDir)) || (runtimeDir && existsSync(runtimeDir))));
}

function hasLegacyDiarizationLocalState({ userDataDir, fsModule = fs } = {}) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  return Boolean(existsSync && getLegacyDiarizationUninstallPaths(userDataDir)
    .some((candidate) => candidate && existsSync(candidate)));
}

function getSpeakrsUninstallPaths(userDataDir) {
  return [
    getSpeakrsModelCacheDir(userDataDir),
    getSpeakrsOrtRuntimeDir(userDataDir),
  ];
}

function getLegacyDiarizationTokenPath(userDataDir) {
  return path.join(getAiAddonPaths(userDataDir).rootDir, 'tokens', 'diarization-huggingface-token.bin');
}

function getLegacyDiarizationUninstallPaths(userDataDir) {
  const paths = getAiAddonPaths(userDataDir);
  const cacheRoot = paths.diarizationModelCacheDir;
  return [
    paths.diarizationDependencyCacheDir,
    path.join(cacheRoot, 'hub'),
    path.join(cacheRoot, 'xet'),
    path.join(cacheRoot, '.locks'),
    getLegacyDiarizationTokenPath(userDataDir),
  ];
}

async function hashFileSha256(filePath, fsModule = fs) {
  const createReadStream = bindFsMethod(fsModule, 'createReadStream');
  if (!createReadStream) {
    return crypto.createHash('sha256').update(fsModule.readFileSync(filePath)).digest('hex');
  }

  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let stream;
    try {
      stream = createReadStream(filePath);
    } catch (error) {
      reject(error);
      return;
    }
    let bytesSinceYield = 0;
    let resuming = false;
    stream.on('error', reject);
    stream.on('data', (chunk) => {
      hash.update(chunk);
      bytesSinceYield += chunk.length;
      if (bytesSinceYield >= HASH_YIELD_BYTES && !resuming) {
        bytesSinceYield = 0;
        resuming = true;
        stream.pause();
        setImmediate(() => {
          resuming = false;
          stream.resume();
        });
      }
    });
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function isPinnedSha256(value) {
  return /^[a-f0-9]{64}$/i.test(String(value || ''));
}

function isPinnedByteSize(value) {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function validateBundledLinuxSummaryCuda(runtimeArtifact) {
  const cudaMajor = Number(runtimeArtifact.cudaMajor) === 13 ? 13 : 12;
  const cudaArchive = runtimeArtifact.artifacts.find((archive) => archive.kind === 'cuda-runtime-archive');
  if (!cudaArchive?.dynamicLibraryDir || !Array.isArray(cudaArchive.requiredFiles)) {
    return cudaMajor === 13
      ? 'Linux summary runtime must include a pinned CUDA 13.5 archive.'
      : 'Linux summary runtime must include a pinned CUDA 12.8 archive.';
  }
  const libraries = runtimeArtifact.requiredDynamicLibraries;
  for (const fileName of [`libcudart.so.${cudaMajor}`, `libcublas.so.${cudaMajor}`, `libcublasLt.so.${cudaMajor}`]) {
    const relativePath = `${cudaArchive.dynamicLibraryDir}/${fileName}`;
    if (!libraries.some((library) => library.fileName === fileName
      && library.source === 'summary-runtime' && library.relativePath === relativePath)
      || !cudaArchive.requiredFiles.some((file) => file.path === relativePath)) {
      return `Linux summary runtime must declare and pin its bundled CUDA dependency: ${fileName}`;
    }
  }
  if (!libraries.some((library) => library.fileName === 'libcuda.so.1' && library.source === 'nvidia-driver')) {
    return 'Linux summary runtime must declare its NVIDIA driver dependency.';
  }
  return null;
}

// One CUDA source (H-6): a CUDA 13 runtime must carry exactly the catalog's
// pinned archives and must not reference a CUDA 12 or managed-tree library.
function validateLinuxCuda13SummaryRuntimePins(runtimeArtifact, auditedRuntimes) {
  const audited = auditedRuntimes.find((candidate) => candidate.id === runtimeArtifact.id);
  const archiveIdentity = (archive) => [archive?.kind, archive?.fileName, archive?.downloadUrl, archive?.sha256, archive?.sizeBytes];
  if (!audited
    || audited.artifacts.length !== runtimeArtifact.artifacts.length
    || audited.artifacts.some((archive, index) => (
      JSON.stringify(archiveIdentity(archive)) !== JSON.stringify(archiveIdentity(runtimeArtifact.artifacts[index]))
      || JSON.stringify(archive.requiredFiles || []) !== JSON.stringify(runtimeArtifact.artifacts[index].requiredFiles || [])
    ))) {
    return 'Linux CUDA 13 summary runtime does not match its pinned archives.';
  }
  const wrongMajor = /\.so\.12(?:\.|$)|cuda-12\./;
  for (const library of runtimeArtifact.requiredDynamicLibraries || []) {
    if (library?.source === 'managed-cuda12' || wrongMajor.test(String(library?.fileName || '')) || wrongMajor.test(String(library?.relativePath || ''))) {
      return `Linux CUDA 13 summary runtime must not load CUDA 12 libraries: ${library?.fileName || 'unknown'}`;
    }
  }
  return null;
}

function getAuditedLinuxSummaryRuntimes() {
  return [
    AI_MODEL_CATALOG.summary.currentRuntimeArtifacts?.['linux-x64'],
    AI_MODEL_CATALOG.summary.b13023RuntimeArtifacts?.['linux-x64'],
    AI_MODEL_CATALOG.summary.cuda13RuntimeArtifacts?.['linux-x64'],
    AI_MODEL_CATALOG.summary.b12631RuntimeArtifacts?.['linux-x64'],
  ].filter(Boolean);
}

function validateSummaryRuntimeArtifact(runtimeArtifact) {
  if (!runtimeArtifact) {
    return 'Pinned llama.cpp runtime artifact is not configured for this platform.';
  }
  if (!runtimeArtifact.executableName) {
    return 'Pinned llama.cpp runtime executable name is not configured.';
  }
  if (!Array.isArray(runtimeArtifact.artifacts) || runtimeArtifact.artifacts.length === 0) {
    return 'Pinned llama.cpp runtime archives are not configured.';
  }
  if (runtimeArtifact.platform === 'linux') {
    const auditedRuntimes = getAuditedLinuxSummaryRuntimes();
    const usesAuditedClosure = auditedRuntimes.some((audited) => (
      runtimeArtifact.id === audited.id
      && runtimeArtifact.repository === audited.repository
      && runtimeArtifact.version === audited.version
      && runtimeArtifact.commit === audited.commit
      && runtimeArtifact.cudaMajor === audited.cudaMajor
    ));
    if (runtimeArtifact.arch !== 'x64' || runtimeArtifact.acceleration !== 'cuda'
      || (runtimeArtifact.cudaMajor !== 12 && !(runtimeArtifact.cudaMajor === 13 && usesAuditedClosure))) {
      return 'Linux summary runtime must be a pinned x86_64 CUDA build.';
    }
    const libraries = runtimeArtifact.requiredDynamicLibraries;
    if (!Array.isArray(libraries) || libraries.length === 0
      || libraries.some((library) => !library?.fileName || !library.source)) {
      return 'Linux summary runtime must declare its required shared-library dependencies.';
    }
    if (usesAuditedClosure) {
      if (libraries.some((library) => library.fileName === 'libnccl.so.2')) {
        return 'The audited Linux summary runtime does not use NCCL.';
      }
      const error = validateBundledLinuxSummaryCuda(runtimeArtifact)
        || (runtimeArtifact.cudaMajor === 13 ? validateLinuxCuda13SummaryRuntimePins(runtimeArtifact, auditedRuntimes) : null);
      if (error) return error;
    } else {
      if (!runtimeArtifact.artifacts.some((archive) => archive.kind === 'nccl-wheel')) {
        return 'Linux summary runtime must include a pinned NCCL CUDA 12 dependency.';
      }
      if (!libraries.some((library) => library.fileName === 'libnccl.so.2')) {
        return 'Linux summary runtime must declare its NCCL shared-library dependency.';
      }
    }
    const pinnedRuntimeFiles = getSummaryRuntimeRequiredFiles(runtimeArtifact);
    const managedLibraries = new Map(getLinuxCudaRequiredLibraries().map((library) => [library.fileName, library]));
    for (const library of libraries) {
      if (library.source === 'summary-runtime') {
        if (!library.relativePath) {
          return 'Linux summary runtime dependency metadata is incomplete.';
        }
        if (!pinnedRuntimeFiles.some((file) => file.path === library.relativePath)) {
          return `Linux summary runtime dependency is not pinned: ${library.fileName}`;
        }
      } else if (library.source === 'managed-cuda12') {
        if (!library.relativePath) {
          return 'Linux summary runtime dependency metadata is incomplete.';
        }
        const managedPin = managedLibraries.get(library.fileName);
        if (!managedPin || managedPin.relativePath !== library.relativePath) {
          return `Linux summary runtime dependency is not pinned in the managed CUDA catalog: ${library.fileName}`;
        }
      } else if (library.source !== 'nvidia-driver' && library.source !== 'system') {
        return `Unknown Linux summary runtime dependency source: ${library.source}`;
      }
    }
  }
  for (const archive of runtimeArtifact.artifacts) {
    if (!archive.fileName || !archive.downloadUrl || !isPinnedSha256(archive.sha256) || !isPinnedByteSize(archive.sizeBytes)) {
      return 'Pinned llama.cpp runtime archive metadata is incomplete.';
    }
    if (!isAllowedDownloadUrl(archive.downloadUrl)) {
      return 'Pinned llama.cpp runtime archive host is not allowed.';
    }
    if (!['zip', 'tar.gz'].includes(archive.archiveFormat)) {
      return 'Pinned llama.cpp runtime archive format is not supported.';
    }
    for (const file of archive.requiredFiles || []) {
      if (!file.path || !isPinnedSha256(file.sha256) || !isPinnedByteSize(file.sizeBytes)) {
        return 'Pinned llama.cpp runtime extracted-file metadata is incomplete.';
      }
    }
    for (const [fileName, file] of Object.entries(archive.extractedFiles || {})) {
      if (!fileName || !file.path || !isPinnedSha256(file.sha256) || !isPinnedByteSize(file.sizeBytes)) {
        return 'Pinned llama.cpp runtime library metadata is incomplete.';
      }
    }
  }

  return null;
}

function getSummaryRuntimeRequiredFiles(runtimeArtifact) {
  const files = [];
  for (const archive of runtimeArtifact?.artifacts || []) {
    for (const file of archive.requiredFiles || []) {
      files.push({ ...file });
    }
    for (const [fileName, file] of Object.entries(archive.extractedFiles || {})) {
      files.push({
        path: file.path || `${archive.dynamicLibraryDir || ''}/${fileName}`,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
      });
    }
  }
  return files;
}

const summaryRuntimeChecksumFingerprintCache = new Map();
const summaryRuntimeDependencyFingerprintCache = new Map();

function getSummaryRuntimeLoaderDirectories(rootPath, runtimeArtifact, requiredFiles, executablePath) {
  const directories = new Map();
  const addDirectory = (relativeDirectory, expectedNames = [], allowRoot = false) => {
    const normalized = String(relativeDirectory || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if ((!normalized && !allowRoot) || normalized.startsWith('/') || normalized.split('/').some((part) => part === '..')) {
      throw new Error('Summary runtime loader directory is unsafe.');
    }
    const directoryPath = path.resolve(rootPath, ...normalized.split('/'));
    if (!directories.has(directoryPath)) {
      directories.set(directoryPath, new Set());
    }
    for (const name of expectedNames) {
      if (name) {
        directories.get(directoryPath).add(name);
      }
    }
  };

  for (const file of requiredFiles || []) {
    const relativePath = String(file.path || '').replace(/\\/g, '/');
    const baseName = path.posix.basename(relativePath);
    if (!isSummaryRuntimeLoaderLibraryName(baseName)) {
      continue;
    }
    const relativeDirectory = path.posix.dirname(relativePath) === '.' ? '' : path.posix.dirname(relativePath);
    // The Windows archives keep their DLLs at the top of extract/.
    addDirectory(relativeDirectory, [baseName], true);
  }
  for (const archive of runtimeArtifact?.artifacts || []) {
    if (archive.dynamicLibraryDir) {
      addDirectory(archive.dynamicLibraryDir);
    }
  }
  if (executablePath) {
    const relativeExecutableDir = path.relative(rootPath, path.dirname(executablePath));
    addDirectory(relativeExecutableDir, [], true);
  }

  return directories;
}

// Names a dynamic loader can resolve: ELF .so on Linux, .dylib on macOS and .dll
// on Windows. Windows and macOS file systems usually ignore case.
function isSummaryRuntimeLoaderLibraryName(name) {
  return /\.so(?:\.|$)/.test(name) || /\.(?:dylib|dll)$/i.test(name);
}

function isCaseInsensitiveSummaryRuntimePlatform(platform) {
  return platform === 'win32' || platform === 'darwin';
}

function readSummaryRuntimeFileIdentity(filePath, fsModule) {
  const statSync = bindFsMethod(fsModule, 'statSync');
  try {
    const stats = statSync(filePath, { bigint: true });
    const ino = stats?.ino;
    if (ino === undefined || ino === null || ino === 0 || ino === 0n) return null;
    return `${String(stats.dev)}:${String(ino)}`;
  } catch (_error) {
    return null;
  }
}

// The real paths and file identities of every pinned file, for deciding whether
// a symbolic link or a differently cased name is one of them.
function getPinnedSummaryRuntimeFileSet(rootPath, requiredFiles, fsModule) {
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  const realPaths = new Set();
  const identities = new Set();
  for (const file of requiredFiles || []) {
    const relativePath = String(file.path || '').replace(/\\/g, '/');
    if (!relativePath) continue;
    try {
      const realFile = path.resolve(realpathSync(path.join(rootPath, ...relativePath.split('/'))));
      realPaths.add(realFile);
      const identity = readSummaryRuntimeFileIdentity(realFile, fsModule);
      if (identity) identities.add(identity);
    } catch (_error) {
      // A missing pinned file has already failed verification.
    }
  }
  return {
    has(realFile) {
      if (realPaths.has(realFile)) return true;
      const identity = readSummaryRuntimeFileIdentity(realFile, fsModule);
      return Boolean(identity && identities.has(identity));
    },
  };
}

// Windows and macOS: every symbolic link under the extract root must resolve to
// a pinned file inside it. A link to an unpinned file, a link out of the root and
// a directory link are all refused. Links are not followed.
function collectUnpinnedSummaryRuntimeSymlinks({ runtimeDir, requiredFiles, fsModule = fs } = {}) {
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  if (!readdirSync || !lstatSync || !realpathSync) {
    throw new Error('File system cannot inspect the summary runtime links.');
  }
  const rootPath = path.resolve(runtimeDir);
  const realRoot = path.resolve(realpathSync(rootPath));
  const pinned = getPinnedSummaryRuntimeFileSet(rootPath, requiredFiles, fsModule);
  const refused = [];
  const queue = [rootPath];
  while (queue.length) {
    const currentDir = queue.shift();
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = path.join(currentDir, String(entry.name));
      const stats = lstatSync(entryPath);
      if (stats.isSymbolicLink?.()) {
        let realTarget = null;
        try {
          realTarget = path.resolve(realpathSync(entryPath));
        } catch (_error) {
          realTarget = null;
        }
        if (!realTarget || !isContainedRealPath(realRoot, realTarget) || !pinned.has(realTarget)) {
          refused.push(path.relative(rootPath, entryPath).split(path.sep).join('/'));
        }
        continue;
      }
      if (stats.isDirectory?.()) {
        queue.push(entryPath);
      }
    }
  }
  return refused;
}

function getSummaryRuntimeAllowedSymlinkNames(expectedNames) {
  const aliases = new Set();
  for (const name of expectedNames) {
    const match = String(name).match(/^(.*\.so)(?:\.\d.*)?$/);
    if (!match) {
      continue;
    }
    aliases.add(match[1]);
    const major = String(name).match(/\.so\.(\d+)/)?.[1];
    if (major) aliases.add(`${match[1]}.${major}`);
  }
  return aliases;
}

function collectUnexpectedSummaryRuntimeLoaderFiles({
  runtimeDir,
  runtimeArtifact,
  requiredFiles,
  executablePath,
  fsModule = fs,
} = {}) {
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  if (!readdirSync || !lstatSync || !realpathSync) {
    throw new Error('File system cannot inspect the summary runtime loader directories.');
  }
  const rootPath = path.resolve(runtimeDir);
  const realRoot = path.resolve(realpathSync(rootPath));
  const directories = getSummaryRuntimeLoaderDirectories(rootPath, runtimeArtifact, requiredFiles, executablePath);
  const caseInsensitive = isCaseInsensitiveSummaryRuntimePlatform(runtimeArtifact?.platform);
  const pinned = caseInsensitive ? getPinnedSummaryRuntimeFileSet(rootPath, requiredFiles, fsModule) : null;
  const unexpected = [];

  for (const [directoryPath, expectedNames] of directories) {
    let directoryStats;
    try {
      directoryStats = lstatSync(directoryPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    if (!directoryStats?.isDirectory?.()) {
      throw new Error(`Summary runtime loader directory is not a directory: ${path.basename(directoryPath)}`);
    }
    const allowedAliases = getSummaryRuntimeAllowedSymlinkNames(expectedNames);
    for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
      const name = String(entry.name || '');
      if (!isSummaryRuntimeLoaderLibraryName(name) || expectedNames.has(name)) {
        continue;
      }
      const candidate = path.join(directoryPath, name);
      const stats = lstatSync(candidate);
      if (caseInsensitive) {
        // A differently cased name is allowed only when it is a pinned file
        // itself; a link only when it resolves to a pinned file inside the root.
        let realCandidate = null;
        try {
          realCandidate = path.resolve(realpathSync(candidate));
        } catch (_error) {
          realCandidate = null;
        }
        if (realCandidate && isContainedRealPath(realRoot, realCandidate) && pinned.has(realCandidate)) {
          continue;
        }
        unexpected.push(path.relative(rootPath, candidate).split(path.sep).join('/'));
        continue;
      }
      if (allowedAliases.has(name) && stats.isSymbolicLink?.()) {
        const realCandidate = path.resolve(realpathSync(candidate));
        const relative = path.relative(realRoot, realCandidate);
        if (!relative.startsWith('..') && !path.isAbsolute(relative) && expectedNames.has(path.basename(realCandidate))) {
          continue;
        }
      }
      unexpected.push(path.relative(rootPath, candidate).split(path.sep).join('/'));
    }
  }
  return unexpected;
}

async function verifySummaryPinnedFile({
  filePath,
  pin,
  fsModule,
  verifyChecksum,
  verifyChecksumIfChanged,
} = {}) {
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  if (!lstatSync || !realpathSync || !statSync) {
    return 'File system cannot validate the summary runtime dependency.';
  }
  try {
    const lstat = lstatSync(filePath);
    if (lstat.isSymbolicLink?.()) {
      return `Summary runtime dependency must not be a symbolic link: ${path.basename(filePath)}`;
    }
    const stats = statSync(realpathSync(filePath));
    if (!stats?.isFile?.() || Number(stats.size) !== Number(pin.sizeBytes)) {
      return `Summary runtime dependency size mismatch: ${path.basename(filePath)}`;
    }
    if (!verifyChecksum) {
      return null;
    }
    const realFile = path.resolve(realpathSync(filePath));
    const fingerprint = `${realFile}\0${Number(stats.size)}\0${Number(stats.mtimeMs)}\0${Number(stats.ctimeMs)}`;
    if (verifyChecksumIfChanged) {
      const cached = summaryRuntimeDependencyFingerprintCache.get(fingerprint);
      if (cached && cached.expectedSha256 === pin.sha256 && cached.actualSha256 === pin.sha256) {
        return null;
      }
    }
    const actualSha256 = await hashFileSha256(realFile, fsModule);
    if (actualSha256 !== pin.sha256) {
      summaryRuntimeDependencyFingerprintCache.delete(fingerprint);
      return `Summary runtime dependency hash mismatch: ${path.basename(filePath)}`;
    }
    if (verifyChecksumIfChanged) {
      summaryRuntimeDependencyFingerprintCache.set(fingerprint, {
        expectedSha256: pin.sha256,
        actualSha256,
      });
    }
    return null;
  } catch (error) {
    return error.message || `Summary runtime dependency is missing: ${path.basename(filePath)}`;
  }
}

async function verifySummaryRuntimeDynamicLibraries({
  userDataDir,
  runtimeDir,
  runtimeArtifact,
  requiredFiles,
  fsModule = fs,
  verifyChecksum = false,
  verifyChecksumIfChanged = false,
} = {}) {
  const runtimeLibraries = runtimeArtifact?.requiredDynamicLibraries || [];
  const managedLibraries = getLinuxCudaRequiredLibraries();
  const requiredByPath = new Map((requiredFiles || []).map((file) => [
    String(file.path || '').replace(/\\/g, '/'),
    file,
  ]));
  let managedRoot = null;

  for (const library of runtimeLibraries) {
    const name = String(library.fileName || '');
    if (!name || !library.source) {
      return 'Linux summary runtime dependency metadata is incomplete.';
    }
    if (library.source === 'summary-runtime') {
      const relativePath = String(library.relativePath || '').replace(/\\/g, '/');
      if (!relativePath || relativePath.startsWith('/') || relativePath.split('/').some((part) => part === '..')) {
        return `Unsafe Linux summary runtime dependency path: ${name}`;
      }
      const pin = requiredByPath.get(relativePath);
      if (!pin) {
        return `Summary runtime dependency is not pinned: ${name}`;
      }
      const error = await verifySummaryPinnedFile({
        filePath: path.join(runtimeDir, ...relativePath.split('/')),
        pin,
        fsModule,
        verifyChecksum,
        verifyChecksumIfChanged,
      });
      if (error) {
        return error;
      }
      continue;
    }
    if (library.source === 'managed-cuda12') {
      const pin = managedLibraries.find((entry) => entry.fileName === name);
      if (!pin) {
        return `Summary runtime dependency is not pinned in the managed CUDA catalog: ${name}`;
      }
      if (!managedRoot) {
        managedRoot = getManagedLinuxCudaRuntimeTarget(userDataDir);
        try {
          managedRoot = validateLinuxCudaManagedRoot(managedRoot, fsModule);
        } catch (error) {
          return error.message;
        }
      }
      let filePath;
      try {
        filePath = resolveRequiredLinuxCudaLibraryPath(managedRoot, pin, fsModule);
      } catch (error) {
        return error.message;
      }
      const error = await verifySummaryPinnedFile({
        filePath,
        pin,
        fsModule,
        verifyChecksum,
        verifyChecksumIfChanged,
      });
      if (error) {
        return error;
      }
      continue;
    }
    if (library.source === 'nvidia-driver' || library.source === 'system') {
      if (!linuxAllowlistedLibraryExists(name, fsModule)) {
        return `Required Linux summary system library is not available: ${name}`;
      }
      continue;
    }
    return `Unknown Linux summary runtime dependency source: ${library.source}`;
  }
  return null;
}

// Every launcher (main, Chat, the Python runner) finds the executable by name
// under extract/, so a pinned runtime must hold exactly one file of that name,
// at its pinned path.
function findPinnedSummaryRuntimeExecutableError(rootPath, runtimeArtifact, requiredFiles, fsModule) {
  const executableName = String(runtimeArtifact?.executableName || '');
  const pin = requiredFiles.find((file) => path.posix.basename(String(file.path || '').replace(/\\/g, '/')) === executableName);
  if (!executableName || !pin) {
    return 'Summary runtime pins do not include its executable.';
  }
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const pinnedPath = path.join(rootPath, ...String(pin.path).replace(/\\/g, '/').split('/'));
  const found = [];
  const queue = [rootPath];
  while (queue.length) {
    const currentDir = queue.shift();
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        queue.push(entryPath);
      } else if (String(entry.name).toLowerCase() === executableName.toLowerCase()) {
        found.push(entryPath);
      }
    }
  }
  return found.length === 1 && found[0] === pinnedPath ? null : `Summary runtime does not run the pinned ${executableName}.`;
}

async function verifySummaryRuntimeFiles(runtimeDir, runtimeArtifact, fsModule = fs, verifyChecksum = false, verifyChecksumIfChanged = false) {
  const requiredFiles = getSummaryRuntimeRequiredFiles(runtimeArtifact);
  if (requiredFiles.length === 0) {
    return { ok: true, checksumSkippedUnchanged: false, error: null };
  }
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  if (!existsSync || !lstatSync || !realpathSync || !statSync || !bindFsMethod(fsModule, 'readdirSync')) {
    return { ok: false, checksumSkippedUnchanged: false, error: 'File system cannot validate the summary runtime files.' };
  }

  const rootPath = path.resolve(runtimeDir);
  let realRoot;
  try {
    realRoot = path.resolve(realpathSync(rootPath));
  } catch (error) {
    return { ok: false, checksumSkippedUnchanged: false, error: 'Summary runtime extraction directory is not available.' };
  }
  try {
    const executableError = findPinnedSummaryRuntimeExecutableError(rootPath, runtimeArtifact, requiredFiles, fsModule);
    if (executableError) {
      return { ok: false, checksumSkippedUnchanged: false, error: executableError };
    }
  } catch (error) {
    return { ok: false, checksumSkippedUnchanged: false, error: 'Summary runtime extraction directory cannot be read.' };
  }
  let skippedAll = true;
  for (const file of requiredFiles) {
    const relativePath = String(file.path || '').replace(/\\/g, '/');
    if (!relativePath || relativePath.startsWith('/') || relativePath.split('/').some((part) => part === '..')) {
      return { ok: false, checksumSkippedUnchanged: false, error: `Unsafe summary runtime file path: ${relativePath}` };
    }
    const filePath = path.join(rootPath, ...relativePath.split('/'));
    try {
      const lstat = lstatSync(filePath);
      if (lstat.isSymbolicLink?.()) {
        return { ok: false, checksumSkippedUnchanged: false, error: `Summary runtime file must not be a symbolic link: ${path.basename(filePath)}` };
      }
      const realFile = path.resolve(realpathSync(filePath));
      const relative = path.relative(realRoot, realFile);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        return { ok: false, checksumSkippedUnchanged: false, error: 'Summary runtime file escapes its managed extraction directory.' };
      }
      const stats = statSync(realFile);
      if (!stats?.isFile?.() || Number(stats.size) !== Number(file.sizeBytes)) {
        return { ok: false, checksumSkippedUnchanged: false, error: `Summary runtime file size mismatch: ${path.basename(filePath)}` };
      }
      if (!verifyChecksum) {
        continue;
      }
      const fingerprint = `${realFile}\0${Number(stats.size)}\0${Number(stats.mtimeMs)}\0${Number(stats.ctimeMs)}`;
      if (verifyChecksumIfChanged) {
        const cached = summaryRuntimeChecksumFingerprintCache.get(fingerprint);
        if (cached && cached.expectedSha256 === file.sha256 && cached.actualSha256 === file.sha256) {
          continue;
        }
      }
      skippedAll = false;
      const actualSha256 = await hashFileSha256(realFile, fsModule);
      if (actualSha256 !== file.sha256) {
        return { ok: false, checksumSkippedUnchanged: false, error: `Summary runtime file hash mismatch: ${path.basename(filePath)}` };
      }
      if (verifyChecksumIfChanged) {
        summaryRuntimeChecksumFingerprintCache.set(fingerprint, {
          expectedSha256: file.sha256,
          actualSha256,
        });
      }
    } catch (error) {
      const missing = `Summary runtime file is missing: ${path.basename(filePath)}`;
      return { ok: false, checksumSkippedUnchanged: false, error: (error.code !== 'ENOENT' && error.message) || missing };
    }
  }
  if (!verifyChecksum) {
    return { ok: true, checksumSkippedUnchanged: false, error: null };
  }
  let unexpectedLoaderFiles;
  try {
    unexpectedLoaderFiles = collectUnexpectedSummaryRuntimeLoaderFiles({
      runtimeDir: rootPath,
      runtimeArtifact,
      requiredFiles,
      executablePath: requiredFiles
        .map((file) => path.join(rootPath, ...String(file.path || '').replace(/\\/g, '/').split('/')))
        .find((filePath) => path.basename(filePath) === runtimeArtifact?.executableName),
      fsModule,
    });
  } catch (_error) {
    // Fail closed: a scan that cannot finish leaves the runtime invalid.
    return { ok: false, checksumSkippedUnchanged: false, error: 'Summary runtime loader directories cannot be read.' };
  }
  if (unexpectedLoaderFiles.length > 0) {
    return {
      ok: false,
      checksumSkippedUnchanged: false,
      error: `Unexpected summary runtime loader files: ${unexpectedLoaderFiles.join(', ')}`,
    };
  }
  if (isCaseInsensitiveSummaryRuntimePlatform(runtimeArtifact?.platform)) {
    let unpinnedLinks;
    try {
      unpinnedLinks = collectUnpinnedSummaryRuntimeSymlinks({ runtimeDir: rootPath, requiredFiles, fsModule });
    } catch (_error) {
      return { ok: false, checksumSkippedUnchanged: false, error: 'Summary runtime extraction directory cannot be read.' };
    }
    if (unpinnedLinks.length > 0) {
      return {
        ok: false,
        checksumSkippedUnchanged: false,
        error: `Summary runtime links do not point at pinned files: ${unpinnedLinks.join(', ')}`,
      };
    }
  }
  return { ok: true, checksumSkippedUnchanged: verifyChecksumIfChanged && skippedAll, error: null };
}

async function evaluateSummaryRuntimeCacheAtDir({
  userDataDir,
  platform,
  runtimeDir,
  runtimeArtifact,
  fsModule = fs,
  verifyChecksum = false,
  verifyChecksumIfChanged = false,
} = {}) {
  const expectedExecutablePath = runtimeDir && runtimeArtifact?.executableName
    ? path.join(runtimeDir, runtimeArtifact.executableName)
    : null;
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const validationError = validateSummaryRuntimeArtifact(runtimeArtifact);
  const executablePath = findRuntimeExecutablePath(runtimeDir, runtimeArtifact && runtimeArtifact.executableName, fsModule)
    || (expectedExecutablePath && existsSync && existsSync(expectedExecutablePath) ? expectedExecutablePath : null);
  const installed = Boolean(executablePath && existsSync && existsSync(executablePath));
  const partial = Boolean(runtimeDir && existsSync && existsSync(runtimeDir) && !installed);
  const runtimeIntegrity = installed
    ? await verifySummaryRuntimeFiles(path.join(runtimeDir, 'extract'), runtimeArtifact, fsModule, verifyChecksum, verifyChecksumIfChanged)
    : { ok: false, checksumSkippedUnchanged: false, error: null };
  const runtimeDependencyError = installed && runtimeIntegrity.ok && platform === 'linux'
    ? await verifySummaryRuntimeDynamicLibraries({
      userDataDir,
      runtimeDir: path.join(runtimeDir, 'extract'),
      runtimeArtifact,
      requiredFiles: getSummaryRuntimeRequiredFiles(runtimeArtifact),
      fsModule,
      verifyChecksum,
      verifyChecksumIfChanged,
    })
    : null;

  return {
    installed,
    partial,
    valid: installed && !validationError && runtimeIntegrity.ok && !runtimeDependencyError,
    validationStatus: validationError
      ? 'pendingPinnedRuntime'
      : installed ? (runtimeIntegrity.ok && !runtimeDependencyError ? 'ready' : 'error') : 'notConfigured',
    reason: validationError || (installed
      ? (runtimeIntegrity.error || runtimeDependencyError)
      : 'llama.cpp runtime is not installed.'),
    checksumSkippedUnchanged: runtimeIntegrity.checksumSkippedUnchanged,
    estimatedDownloadBytes: Array.isArray(runtimeArtifact?.artifacts)
      ? runtimeArtifact.artifacts.reduce((total, runtimeArchive) => total + (Number(runtimeArchive.sizeBytes) || 0), 0)
      : null,
    runtimeDir,
    expectedExecutablePath,
    executablePath,
    runtimeArtifact,
  };
}

function isContainedRealPath(realRoot, realCandidate) {
  const relative = path.relative(realRoot, realCandidate);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isAllowedBundledLibrarySymlink(name, platform) {
  if (platform === 'win32') {
    return false;
  }
  return /\.so(?:\.\d+)*$/.test(name) || /\.dylib$/.test(name);
}

function inspectBundledSummaryRuntimeTree({
  bundledDir,
  platform = process.platform,
  executableName,
  serverExecutableName,
  fsModule = fs,
} = {}) {
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  if (!bundledDir || !lstatSync || !statSync || !realpathSync || !readdirSync || !existsSync) {
    return { ok: false, reason: 'The bundled Store llama.cpp runtime is missing or invalid.' };
  }

  let rootLstat;
  try {
    rootLstat = lstatSync(bundledDir);
  } catch (_error) {
    return { ok: false, reason: 'The bundled Store llama.cpp runtime directory is missing.' };
  }
  if (!rootLstat || rootLstat.isSymbolicLink?.() || !rootLstat.isDirectory?.()) {
    return { ok: false, reason: 'The bundled Store llama.cpp runtime directory is invalid.' };
  }

  let realRoot;
  try {
    realRoot = path.resolve(realpathSync(bundledDir));
  } catch (_error) {
    return { ok: false, reason: 'Could not resolve the bundled Store llama.cpp runtime directory.' };
  }

  const visitedDirs = new Set();
  const executableMatches = [];
  const serverMatches = [];
  const queue = [bundledDir];

  while (queue.length > 0) {
    const currentDir = queue.shift();
    let realCurrentDir;
    try {
      realCurrentDir = path.resolve(realpathSync(currentDir));
    } catch (_error) {
      return { ok: false, reason: 'Bundled Store llama.cpp runtime directory could not be resolved.' };
    }
    if (realCurrentDir !== realRoot && !isContainedRealPath(realRoot, realCurrentDir)) {
      return { ok: false, reason: 'Bundled Store llama.cpp runtime directory escaped its bundled root.' };
    }
    if (visitedDirs.has(realCurrentDir)) {
      continue;
    }
    visitedDirs.add(realCurrentDir);

    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (_error) {
      return { ok: false, reason: 'Could not inspect the bundled Store llama.cpp runtime directory.' };
    }

    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);
      let entryLstat;
      try {
        entryLstat = lstatSync(entryPath);
      } catch (_error) {
        return { ok: false, reason: `Could not inspect bundled llama.cpp runtime entry: ${entry.name}` };
      }
      if (entryLstat.isSymbolicLink?.()) {
        if (
          entry.name === executableName
          || entry.name === serverExecutableName
          || !isAllowedBundledLibrarySymlink(entry.name, platform)
        ) {
          return { ok: false, reason: `Bundled llama.cpp runtime must not contain symbolic links: ${entry.name}` };
        }
        let realTarget;
        try {
          realTarget = path.resolve(realpathSync(entryPath));
        } catch (_error) {
          return { ok: false, reason: `Bundled llama.cpp runtime symlink is broken: ${entry.name}` };
        }
        if (!isContainedRealPath(realRoot, realTarget)) {
          return { ok: false, reason: `Bundled llama.cpp runtime symlink escaped the bundled directory: ${entry.name}` };
        }
        if (statSync) {
          let targetStat;
          try {
            targetStat = statSync(realTarget);
          } catch (_error) {
            return { ok: false, reason: `Bundled llama.cpp runtime symlink target is unreadable: ${entry.name}` };
          }
          if (!targetStat?.isFile?.()) {
            return { ok: false, reason: `Bundled llama.cpp runtime symlink target must be a regular file: ${entry.name}` };
          }
        }
        continue;
      }
      if (entryLstat.isDirectory?.()) {
        queue.push(entryPath);
        continue;
      }
      if (!entryLstat.isFile?.()) {
        return { ok: false, reason: `Bundled llama.cpp runtime contains an unsupported file entry: ${entry.name}` };
      }
      let realFile;
      try {
        realFile = path.resolve(realpathSync(entryPath));
      } catch (_error) {
        return { ok: false, reason: `Could not resolve bundled llama.cpp runtime file: ${entry.name}` };
      }
      if (!isContainedRealPath(realRoot, realFile)) {
        return { ok: false, reason: `Bundled llama.cpp runtime file escaped the bundled directory: ${entry.name}` };
      }
      if (entry.name === executableName) {
        executableMatches.push(realFile);
      } else if (entry.name === serverExecutableName) {
        serverMatches.push(realFile);
      }
    }
  }

  const pickPreferred = (matches) => {
    if (!matches.length) {
      return null;
    }
    const extractPrefix = `${path.join(realRoot, 'extract')}${path.sep}`;
    const inExtract = matches.find((candidate) => candidate.startsWith(extractPrefix));
    if (inExtract) {
      return inExtract;
    }
    const direct = matches.find((candidate) => path.dirname(candidate) === realRoot);
    return direct || matches[0];
  };

  const executablePath = pickPreferred(executableMatches);
  if (!executablePath) {
    return { ok: false, reason: `Bundled Store llama.cpp runtime is missing ${executableName}.` };
  }

  const siblingServer = path.join(path.dirname(executablePath), serverExecutableName);
  const serverExecutablePath = serverMatches.includes(siblingServer)
    ? siblingServer
    : pickPreferred(serverMatches);

  return {
    ok: true,
    runtimeDir: realRoot,
    executablePath,
    serverExecutablePath: serverExecutablePath || null,
    reason: null,
  };
}

function evaluateBundledSummaryRuntimeCache({
  platform = process.platform,
  runtimeArtifact,
  resourcesPath = process.resourcesPath,
  fsModule = fs,
} = {}) {
  const bundledDir = getBundledSummaryRuntimeDir(resourcesPath);
  const executableName = (runtimeArtifact && runtimeArtifact.executableName)
    || (platform === 'win32' ? 'llama-cli.exe' : 'llama-cli');
  const serverExecutableName = platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const inspected = inspectBundledSummaryRuntimeTree({
    bundledDir,
    platform,
    executableName,
    serverExecutableName,
    fsModule,
  });

  if (!inspected.ok) {
    return {
      installed: false,
      partial: false,
      valid: false,
      bundledRuntime: true,
      errorCode: STORE_BUNDLED_RUNTIME_MISSING,
      validationStatus: 'error',
      reason: inspected.reason || 'The bundled Store llama.cpp runtime is missing or invalid. Reinstall AvaNevis from the store.',
      checksumSkippedUnchanged: false,
      estimatedDownloadBytes: 0,
      runtimeDir: bundledDir,
      expectedExecutablePath: bundledDir ? path.join(bundledDir, executableName) : null,
      executablePath: null,
      serverExecutablePath: null,
      runtimeArtifact,
    };
  }

  return {
    installed: true,
    partial: false,
    valid: true,
    bundledRuntime: true,
    errorCode: null,
    validationStatus: 'ready',
    reason: null,
    checksumSkippedUnchanged: false,
    estimatedDownloadBytes: 0,
    runtimeDir: inspected.runtimeDir,
    expectedExecutablePath: path.join(inspected.runtimeDir, executableName),
    executablePath: inspected.executablePath,
    serverExecutablePath: inspected.serverExecutablePath,
    runtimeArtifact,
  };
}

function formatSummaryRuntimeDisplayName(runtimeArtifact) {
  if (runtimeArtifact?.runtime && runtimeArtifact?.version) {
    return `${runtimeArtifact.runtime} ${runtimeArtifact.version}`;
  }
  if (typeof runtimeArtifact?.label === 'string' && runtimeArtifact.label.trim()) {
    return runtimeArtifact.label.trim();
  }
  if (typeof runtimeArtifact?.version === 'string' && runtimeArtifact.version.trim()) {
    return runtimeArtifact.version.trim();
  }
  return null;
}

function buildLegacySummaryRuntimeRepairMessage({ isLegacyCuda12, isLegacyMacMetal, targetRuntimeArtifact }) {
  if (isLegacyCuda12) {
    const targetCudaMajor = getSummaryRuntimeCudaMajor(targetRuntimeArtifact) || 13;
    return `This model uses the older CUDA 12 runtime. Run Repair to move it to CUDA ${targetCudaMajor}.`;
  }
  const targetDisplayName = formatSummaryRuntimeDisplayName(targetRuntimeArtifact);
  const targetDescription = targetDisplayName
    ? (/\bruntime$/i.test(targetDisplayName) ? `the shared ${targetDisplayName}` : `the shared ${targetDisplayName} runtime`)
    : 'the latest shared runtime';
  if (isLegacyMacMetal) {
    return `This model uses an older macOS Metal runtime. Run Repair to upgrade to ${targetDescription}.`;
  }
  return `This model uses an older runtime. Run Repair to upgrade to ${targetDescription}.`;
}

// The runtime folder and extract/ are real directories (not links), and extract/
// holds exactly one file named like the executable in any case: a regular file
// whose real path stays inside extract/. Returns that file's path, or null.
function findContainedSummaryRuntimeExecutable(runtimeDir, executableName, fsModule) {
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  if (!readdirSync || !lstatSync || !realpathSync || !executableName) {
    return null;
  }
  try {
    const runtimeStats = lstatSync(runtimeDir);
    if (runtimeStats.isSymbolicLink?.() || !runtimeStats.isDirectory?.()) {
      return null;
    }
    const extractDir = path.join(runtimeDir, 'extract');
    const extractStats = lstatSync(extractDir);
    if (extractStats.isSymbolicLink?.() || !extractStats.isDirectory?.()) {
      return null;
    }
    const realExtract = path.resolve(realpathSync(extractDir));
    const found = [];
    const queue = [extractDir];
    while (queue.length) {
      const currentDir = queue.shift();
      for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
        const entryPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          queue.push(entryPath);
        } else if (String(entry.name).toLowerCase() === executableName.toLowerCase()) {
          found.push(entryPath);
        }
      }
    }
    if (found.length !== 1) {
      return null;
    }
    const stats = lstatSync(found[0]);
    if (stats.isSymbolicLink?.() || !stats.isFile?.()) {
      return null;
    }
    return isContainedRealPath(realExtract, path.resolve(realpathSync(found[0]))) ? found[0] : null;
  } catch (_error) {
    return null;
  }
}

// The build in a per-model folder is not recorded. A pinned legacy build is
// accepted only when its files match. Windows and macOS builds from before
// b13171 have no extracted-file pins, so the folder is taken as the oldest of
// them: it never gets launch flags a newer build would need.
async function evaluatePerModelLegacySummaryRuntime({
  userDataDir,
  platform,
  arch,
  modelId,
  runtimeDir,
  fsModule,
  catalog,
  verifyChecksum,
  verifyChecksumIfChanged,
}) {
  const candidates = getCompatibleLegacySummaryRuntimes(platform, arch, catalog, modelId);
  const pinned = candidates.filter((candidate) => getSummaryRuntimeRequiredFiles(candidate).length > 0);
  const unpinned = candidates.filter((candidate) => !pinned.includes(candidate));
  for (const legacyRuntime of [...pinned, ...unpinned.slice(-1)]) {
    const containedExecutable = findContainedSummaryRuntimeExecutable(runtimeDir, legacyRuntime.executableName, fsModule);
    if (!containedExecutable) {
      continue;
    }
    const legacyResult = await evaluateSummaryRuntimeCacheAtDir({
      userDataDir,
      platform,
      runtimeDir,
      runtimeArtifact: legacyRuntime,
      fsModule,
      verifyChecksum,
      verifyChecksumIfChanged,
    });
    // Every launcher must start the very file checked above.
    if (legacyResult.valid && legacyResult.executablePath
      && path.resolve(legacyResult.executablePath) === path.resolve(containedExecutable)) {
      return legacyResult;
    }
  }
  return null;
}

async function checkSummaryRuntimeCache({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  modelId,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  verifyChecksum = false,
  verifyChecksumIfChanged = false,
  runtimeDirOverride = null,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
} = {}) {
  const sourceArtifact = getSummaryArtifactForPlatform(modelId, platform, arch, catalog);
  const runtimeArtifact = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, modelId);
  if (isStoreSummaryDistribution(distributionMode) && !runtimeDirOverride) {
    const bundled = evaluateBundledSummaryRuntimeCache({
      platform,
      runtimeArtifact,
      resourcesPath,
      fsModule,
    });
    return {
      supported: Boolean(sourceArtifact && runtimeArtifact),
      ...bundled,
    };
  }
  const artifact = sourceArtifact && { ...sourceArtifact, runtimeArtifactId: runtimeArtifact?.id, ...(runtimeDirOverride ? { runtimeDirOverride } : {}) };
  const runtimeDir = artifact ? getSummaryRuntimeDir(userDataDir, artifact, fsModule, catalog) : null;
  const primary = await evaluateSummaryRuntimeCacheAtDir({
    userDataDir,
    platform,
    runtimeDir,
    runtimeArtifact,
    fsModule,
    verifyChecksum,
    verifyChecksumIfChanged,
  });

  // A per-model folder from before shared runtimes is never the current runtime.
  // It runs as a legacy runtime that needs Repair, like a legacy shared folder.
  if (primary.installed && !primary.valid && !runtimeDirOverride && sourceArtifact && runtimeArtifact
    && runtimeDir === getLegacySummaryRuntimeDir(userDataDir, artifact)) {
    const legacyResult = await evaluatePerModelLegacySummaryRuntime({
      userDataDir,
      platform,
      arch,
      modelId,
      runtimeDir,
      fsModule,
      catalog,
      verifyChecksum,
      verifyChecksumIfChanged,
    });
    if (legacyResult) {
      const isLegacyCuda12 = (platform === 'win32' || platform === 'linux')
        && isLegacyCuda12SummaryRuntime(legacyResult.runtimeArtifact);
      return {
        supported: true,
        ...legacyResult,
        legacyPerModelRuntime: true,
        runtimeOutdated: true,
        ...(isLegacyCuda12 ? { legacyCudaMajor: 12 } : {}),
        repairMessage: buildLegacySummaryRuntimeRepairMessage({
          isLegacyCuda12,
          isLegacyMacMetal: platform === 'darwin',
          targetRuntimeArtifact: runtimeArtifact,
        }),
      };
    }
  }

  if (!primary.installed && !runtimeDirOverride && sourceArtifact) {
    const existsSync = bindFsMethod(fsModule, 'existsSync');
    const legacyCandidates = getCompatibleLegacySummaryRuntimes(platform, arch, catalog, modelId);
    for (const legacyRuntime of legacyCandidates) {
      const legacySharedDir = path.join(
        getAiAddonPaths(userDataDir).rootDir,
        'runtimes',
        'llama-cpp',
        safePathSegment(legacyRuntime.id),
      );
      if (!existsSync?.(legacySharedDir)) {
        continue;
      }
      const legacyResult = await evaluateSummaryRuntimeCacheAtDir({
        userDataDir,
        platform,
        runtimeDir: legacySharedDir,
        runtimeArtifact: legacyRuntime,
        fsModule,
        verifyChecksum,
        verifyChecksumIfChanged,
      });
      if (legacyResult.installed) {
        // Every earlier runtime stays installed and is flagged outdated so Repair
        // upgrades it to the pinned one. Jobs wait behind the Repair gate while
        // Repair is reachable. Only CUDA 12 builds set legacyCudaMajor:
        // a v0.5.0 install is already CUDA 13 and needs an ordinary Repair.
        const isLegacyCuda12 = (platform === 'win32' || platform === 'linux')
          && isLegacyCuda12SummaryRuntime(legacyRuntime);
        const isLegacyMacMetal = platform === 'darwin';
        const runtimeOutdated = isLegacyCuda12
          || Boolean(runtimeArtifact?.id && legacyRuntime.id !== runtimeArtifact.id);
        return {
          supported: Boolean(sourceArtifact && legacyRuntime),
          ...legacyResult,
          legacyRuntimeFallback: true,
          ...(runtimeOutdated ? {
            runtimeOutdated: true,
            ...(isLegacyCuda12 ? { legacyCudaMajor: 12 } : {}),
            repairMessage: buildLegacySummaryRuntimeRepairMessage({
              isLegacyCuda12,
              isLegacyMacMetal,
              targetRuntimeArtifact: runtimeArtifact,
            }),
          } : {}),
        };
      }
    }
  }

  return {
    supported: Boolean(artifact && runtimeArtifact),
    ...primary,
  };
}

function buildSummaryRuntimeEnv({
  userDataDir,
  artifact,
  runtimeArtifact,
  platform = process.platform,
  arch = process.arch,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  driverLibraryDirs = null,
  windowsSystemCudaDirs = null,
  baseEnv = process.env,
  runtimeDir: runtimeDirOverride = null,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
} = {}) {
  const isStore = isStoreSummaryDistribution(distributionMode);
  if (platform === 'win32') {
    let systemRoot = '';
    const scrubbedCudaEnv = {
      CUDA_PATH: undefined,
      CUDNN_PATH: undefined,
      HIP_PATH: undefined,
    };
    if (baseEnv && typeof baseEnv === 'object') {
      for (const [envKey, envValue] of Object.entries(baseEnv)) {
        if (envKey.toLowerCase() === 'systemroot' && typeof envValue === 'string' && envValue.trim()) {
          systemRoot = envValue.trim();
        }
        if (/^CUDA_PATH(?:_V\d+_\d+)?$/i.test(envKey) || /^CUDNN_PATH$/i.test(envKey)) {
          scrubbedCudaEnv[envKey] = undefined;
        }
      }
    }
    if (!systemRoot) {
      systemRoot = 'C:\\Windows';
    }
    const joinWin = path.win32 && /^[A-Za-z]:[\\/]/.test(systemRoot) ? path.win32.join : path.join;
    const system32 = joinWin(systemRoot, 'System32');

    const verifyDirs = (candidates) => {
      const verified = [];
      const seen = new Set();
      for (const candidate of Array.isArray(candidates) ? candidates : []) {
        const check = verifyRegularNonSymlinkDirectory(candidate, {
          fsModule,
          pathModule: path,
        });
        if (!check.ok) {
          continue;
        }
        const key = check.path.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          verified.push(check.path);
        }
      }
      return verified;
    };

    if (isStore) {
      const verifiedDirs = verifyDirs(windowsSystemCudaDirs);
      if (verifiedDirs.length === 0) {
        throw new Error('Summaries & Chat requires a compatible NVIDIA GPU and the CUDA 13 Toolkit in Microsoft Store builds.');
      }
      return {
        ...scrubbedCudaEnv,
        PATH: `${verifiedDirs.join(';')};${system32}`,
      };
    }

    // Direct-mode Windows llama.cpp DLL search lockdown (H-8):
    // One child process loads CUDA DLLs from one source only — never inherit
    // ambient PATH or mix system CUDA DLLs into a managed CUDA 13.5 process.
    const selectedRuntimeArtifact = runtimeArtifact
      || (artifact ? getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, artifact.modelId) : null);
    const runtimeTarget = selectedRuntimeArtifact?.id && artifact
      ? { ...artifact, runtimeArtifactId: selectedRuntimeArtifact.id }
      : artifact;
    const resolvedManagedRuntimeDir = runtimeDirOverride
      || (userDataDir && runtimeTarget ? getSummaryRuntimeDir(userDataDir, runtimeTarget, fsModule, catalog) : null);

    const managedCandidates = [];
    if (resolvedManagedRuntimeDir) {
      const extractDir = path.join(resolvedManagedRuntimeDir, 'extract');
      const extractCheck = verifyRegularNonSymlinkDirectory(extractDir, { fsModule, pathModule: path });
      if (extractCheck.ok) {
        managedCandidates.push(extractCheck.path);
      } else {
        const rootCheck = verifyRegularNonSymlinkDirectory(resolvedManagedRuntimeDir, { fsModule, pathModule: path });
        if (rootCheck.ok) {
          managedCandidates.push(rootCheck.path);
        }
      }
    }

    if (managedCandidates.length > 0) {
      // Managed runtime takes exclusive precedence: never mix windowsSystemCudaDirs.
      return {
        ...scrubbedCudaEnv,
        PATH: `${managedCandidates.join(';')};${system32}`,
      };
    }

    // No managed runtime directory present; if verified system CUDA 13 dirs were
    // explicitly selected, lock PATH to those dirs + System32 only.
    const verifiedSystemDirs = verifyDirs(windowsSystemCudaDirs);
    if (verifiedSystemDirs.length > 0) {
      return {
        ...scrubbedCudaEnv,
        PATH: `${verifiedSystemDirs.join(';')};${system32}`,
      };
    }

    // Even without a runtime dir, lock PATH to System32 so ambient CUDA DLLs
    // on PATH cannot leak into child processes.
    return {
      ...scrubbedCudaEnv,
      PATH: system32,
    };
  }
  if (platform !== 'linux') {
    return {};
  }
  if (arch !== 'x64') {
    throw new Error('Linux local summaries require x86_64.');
  }
  const selectedRuntimeArtifact = runtimeArtifact
    || getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, artifact?.modelId);
  const runtimeTarget = selectedRuntimeArtifact?.id && artifact
    ? { ...artifact, runtimeArtifactId: selectedRuntimeArtifact.id }
    : artifact;
  const runtimeDir = runtimeDirOverride
    || (isStore ? getBundledSummaryRuntimeDir(resourcesPath) : getSummaryRuntimeDir(userDataDir, runtimeTarget, fsModule, catalog));
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  if (!realpathSync || !existsSync) {
    throw new Error('File system cannot resolve the managed Linux summary runtime.');
  }
  if (isStore) {
    const inspected = inspectBundledSummaryRuntimeTree({
      bundledDir: runtimeDir,
      platform,
      executableName: selectedRuntimeArtifact?.executableName || 'llama-cli',
      serverExecutableName: 'llama-server',
      fsModule,
    });
    if (!inspected.ok) {
      throw new Error(inspected.reason || 'Bundled Linux summary runtime is not available.');
    }
    const executableDir = path.resolve(path.dirname(inspected.executablePath));
    const executableDirStats = lstatRejectSymlink(executableDir, fsModule, 'summary runtime executable directory');
    if (isWorldWritableMode(executableDirStats.mode)) {
      throw new Error('Summary runtime executable directory must not be world-writable.');
    }
    const runtimeLibraryDirs = [executableDir];
    let driverDirs = [];
    try {
      driverDirs = driverLibraryDirs || resolveLinuxCudaDriverLibraryDirs({ fsModule });
    } catch (_driverError) {
      driverDirs = [];
    }
    const parts = [...runtimeLibraryDirs, ...(Array.isArray(driverDirs) ? driverDirs : [])].filter(Boolean);
    return parts.length > 0 ? { LD_LIBRARY_PATH: parts.join(path.delimiter) } : {};
  }
  const extractRoot = path.join(runtimeDir, 'extract');
  let realExtractRoot;
  try {
    realExtractRoot = path.resolve(realpathSync(extractRoot));
  } catch (_error) {
    throw new Error('Managed Linux summary runtime is not installed.');
  }

  const runtimeLibraryDirs = [];
  const seenRuntimeDirs = new Set();
  for (const archive of selectedRuntimeArtifact?.artifacts || []) {
    if (!archive.dynamicLibraryDir) {
      continue;
    }
    const relativeDir = String(archive.dynamicLibraryDir).replace(/\\/g, '/');
    if (!relativeDir || relativeDir.startsWith('/') || relativeDir.split('/').some((part) => part === '..')) {
      throw new Error('Summary runtime library path is unsafe.');
    }
    const candidate = path.join(realExtractRoot, ...relativeDir.split('/'));
    const stats = lstatRejectSymlink(candidate, fsModule, 'summary runtime library directory');
    if (typeof stats.isDirectory === 'function' && !stats.isDirectory()) {
      throw new Error('Summary runtime library path is not a directory.');
    }
    if (isWorldWritableMode(stats.mode)) {
      throw new Error('Summary runtime library directory must not be world-writable.');
    }
    const realDir = path.resolve(realpathSync(candidate));
    const relative = path.relative(realExtractRoot, realDir);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Summary runtime library path escaped its managed extraction directory.');
    }
    if (!seenRuntimeDirs.has(realDir)) {
      seenRuntimeDirs.add(realDir);
      runtimeLibraryDirs.push(realDir);
    }
  }
  const executablePath = findRuntimeExecutablePath(runtimeDir, selectedRuntimeArtifact?.executableName, fsModule);
  if (!executablePath) {
    throw new Error('Managed Linux summary runtime executable is not installed.');
  }
  const executableDir = path.resolve(path.dirname(executablePath));
  const executableStats = lstatRejectSymlink(executableDir, fsModule, 'summary runtime executable directory');
  if (typeof executableStats.isDirectory === 'function' && !executableStats.isDirectory()) {
    throw new Error('Summary runtime executable directory is not a directory.');
  }
  if (isWorldWritableMode(executableStats.mode)) {
    throw new Error('Summary runtime executable directory must not be world-writable.');
  }
  const realExecutableDir = path.resolve(realpathSync(executableDir));
  const executableRelative = path.relative(realExtractRoot, realExecutableDir);
  if (executableRelative.startsWith('..') || path.isAbsolute(executableRelative)) {
    throw new Error('Summary runtime executable directory escaped its managed extraction directory.');
  }
  const executableStatsFile = lstatRejectSymlink(executablePath, fsModule, 'summary runtime executable');
  if (typeof executableStatsFile.isFile === 'function' && !executableStatsFile.isFile()) {
    throw new Error('Summary runtime executable is not a regular file.');
  }
  const realExecutable = path.resolve(realpathSync(executablePath));
  const executableFileRelative = path.relative(realExtractRoot, realExecutable);
  if (executableFileRelative.startsWith('..') || path.isAbsolute(executableFileRelative)) {
    throw new Error('Summary runtime executable escaped its managed extraction directory.');
  }
  const unexpectedLoaderFiles = collectUnexpectedSummaryRuntimeLoaderFiles({
    runtimeDir: realExtractRoot,
    runtimeArtifact: selectedRuntimeArtifact,
    requiredFiles: getSummaryRuntimeRequiredFiles(selectedRuntimeArtifact),
    executablePath: realExecutable,
    fsModule,
  });
  if (unexpectedLoaderFiles.length > 0) {
    throw new Error(`Unexpected summary runtime loader files: ${unexpectedLoaderFiles.join(', ')}`);
  }
  if (!seenRuntimeDirs.has(executableDir)) {
    runtimeLibraryDirs.unshift(executableDir);
  }

  if (getSummaryRuntimeCudaMajor(selectedRuntimeArtifact) === 13) {
    // CUDA 13 (H-6): llama.cpp loads CUDA only from its own pinned CUDA 13.5
    // libraries; the driver directories supply libcuda.so.1. The managed CUDA
    // 12 tree (Speaker ID's) is never on this path. The runner checks
    // /proc/<pid>/maps against this root and fails closed on anything else.
    let cudaDriverDirs = [];
    try {
      cudaDriverDirs = driverLibraryDirs || resolveLinuxCudaDriverLibraryDirs({ fsModule });
    } catch (_driverError) {
      cudaDriverDirs = [];
    }
    const libraryPath = [...runtimeLibraryDirs];
    for (const dir of Array.isArray(cudaDriverDirs) ? cudaDriverDirs : []) {
      if (dir && path.isAbsolute(dir) && !libraryPath.includes(dir)) {
        libraryPath.push(dir);
      }
    }
    return {
      LD_LIBRARY_PATH: libraryPath.join(path.delimiter),
      AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT: realExtractRoot,
      AVANEVIS_LLAMA_CUDA_MAJOR: '13',
    };
  }

  // Legacy CUDA 12 builds (installed before H-6) keep their original path.
  const managedRoot = getManagedLinuxCudaRuntimeTarget(userDataDir);
  let driverDirs = [];
  try {
    driverDirs = driverLibraryDirs || resolveLinuxCudaDriverLibraryDirs({ fsModule });
  } catch (_driverError) {
    // The loader can still use the system default driver search path. Never
    // weaken the managed path or admit an unvalidated driver directory.
    driverDirs = [];
  }
  const managedPath = buildContainedLinuxCudaLibraryPath({
    managedRoot,
    libraryDirs: getManagedLinuxCudaLibraryDirs(managedRoot),
    driverLibraryDirs: driverDirs,
    fsModule,
  });
  return {
    LD_LIBRARY_PATH: [...runtimeLibraryDirs, managedPath].join(path.delimiter),
  };
}

/** In-memory fingerprint → sha256 for skip-rehash when artifact mtime/size unchanged. */
const summaryChecksumFingerprintCache = new Map();

function getSummaryArtifactFingerprint(artifactPath, fsModule = fs) {
  try {
    const statSync = bindFsMethod(fsModule, 'statSync');
    if (!statSync) {
      return null;
    }
    const stat = statSync(artifactPath);
    if (!stat) {
      return null;
    }
    return `${artifactPath}\0${Number(stat.size)}\0${Number(stat.mtimeMs)}\0${Number(stat.ctimeMs)}`;
  } catch (_error) {
    return null;
  }
}

async function checkSummaryModelCache({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  modelId,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  verifyChecksum = false,
  verifyChecksumIfChanged = false,
} = {}) {
  const artifact = getSummaryArtifactForPlatform(modelId, platform, arch, catalog);
  if (!artifact) {
    return {
      supported: false,
      installed: false,
      valid: false,
      validationStatus: 'unsupported',
      reason: 'No summary setup artifact is available for this platform.',
    };
  }

  const artifactPath = getSummaryArtifactPath(userDataDir, artifact);
  const artifactFiles = getSummaryArtifactFilePaths(userDataDir, artifact);
  const modelCacheDir = getSummaryModelCacheDir(userDataDir, artifact.modelId);
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const hasConsistentPrimaryShard = !Array.isArray(artifact.files)
    || artifact.files.length === 0
    || (
      artifact.fileName === artifactFiles[0]?.fileName
      && artifact.sha256 === artifactFiles[0]?.sha256
    );
  const hasValidFilenames = Boolean(
    isSafeSummaryArtifactFileName(artifact.fileName)
    && artifactFiles.length > 0
    && hasConsistentPrimaryShard
    && artifactFiles.every((file) => Boolean(file.filePath)),
  );
  const installed = Boolean(
    hasValidFilenames
    && existsSync
    && artifactFiles.every((file) => existsSync(file.filePath)),
  );
  const partial = Boolean(modelCacheDir && existsSync && existsSync(modelCacheDir) && !installed);
  const allChecksumsPinned = Boolean(
    isPinnedSha256(artifact.sha256)
    && artifactFiles.length > 0
    && artifactFiles.every((file) => isPinnedSha256(file.sha256)),
  );

  const base = {
    supported: true,
    modelId: artifact.modelId,
    artifactId: artifact.artifactId,
    modelCacheDir,
    artifactPath,
    expectedFileName: artifact.fileName,
    expectedSha256: artifact.sha256,
    estimatedSizeBytes: artifact.estimatedSizeBytes || null,
    artifact,
    installed,
    partial,
    valid: false,
    checksumStatus: allChecksumsPinned ? 'notChecked' : 'pendingPinnedChecksum',
    validationStatus: artifact.validationStatus,
  };

  if (!hasValidFilenames) {
    return {
      ...base,
      reason: 'Summary setup artifact filename is not configured.',
      validationStatus: 'missingPinnedFilename',
    };
  }

  if (!installed) {
    return {
      ...base,
      checksumStatus: 'notChecked',
      validationStatus: 'notConfigured',
      reason: 'Summary model artifact is not installed.',
    };
  }

  if (!allChecksumsPinned) {
    return {
      ...base,
      reason: 'Pinned summary artifact checksum is not configured.',
      validationStatus: 'pendingPinnedArtifact',
    };
  }

  if (!verifyChecksum) {
    return {
      ...base,
      valid: true,
      reason: null,
      validationStatus: 'installed',
    };
  }

  let primaryActualSha256 = null;
  let allSkippedUnchanged = true;
  for (let index = 0; index < artifactFiles.length; index += 1) {
    const file = artifactFiles[index];
    const fingerprint = verifyChecksumIfChanged
      ? getSummaryArtifactFingerprint(file.filePath, fsModule)
      : null;
    if (fingerprint) {
      const cached = summaryChecksumFingerprintCache.get(fingerprint);
      if (cached && cached.expectedSha256 === file.sha256 && cached.actualSha256 === file.sha256) {
        if (index === 0) {
          primaryActualSha256 = cached.actualSha256;
        }
        continue;
      }
    }
    allSkippedUnchanged = false;
    const actualSha256 = await hashFileSha256(file.filePath, fsModule);
    if (actualSha256 !== file.sha256) {
      if (fingerprint) {
        summaryChecksumFingerprintCache.delete(fingerprint);
      }
      return {
        ...base,
        actualSha256,
        checksumStatus: 'mismatch',
        validationStatus: 'error',
        reason: 'Summary model artifact checksum does not match the pinned checksum.',
      };
    }
    if (fingerprint) {
      summaryChecksumFingerprintCache.set(fingerprint, {
        expectedSha256: file.sha256,
        actualSha256,
      });
    }
    if (index === 0) {
      primaryActualSha256 = actualSha256;
    }
  }

  return {
    ...base,
    actualSha256: primaryActualSha256,
    valid: true,
    checksumStatus: 'match',
    validationStatus: 'ready',
    reason: null,
    ...(verifyChecksumIfChanged && allSkippedUnchanged ? { checksumSkippedUnchanged: true } : {}),
  };
}

function deriveDiarizationStatus(featureStatus, packCache, runtimeCache, cliPresent, env = process.env) {
  if (!featureStatus.availability.supported) {
    return { ...featureStatus, status: 'unsupported' };
  }
  if (env?.AVANEVIS_PACKAGED === '1' && !cliPresent) {
    return {
      ...featureStatus,
      status: 'error',
      error: SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
    };
  }
  if (featureStatus.status === 'ready' && (!packCache?.valid || !runtimeCache?.valid || !cliPresent)) {
    return {
      ...featureStatus,
      status: 'error',
      error: packCache?.reason || runtimeCache?.reason || getSpeakrsCliMissingMessage(env),
    };
  }
  return featureStatus;
}

function deriveSummaryStatus(featureStatus, cache, runtimeCache) {
  if (!featureStatus.availability.supported) {
    return { ...featureStatus, status: 'unsupported' };
  }
  if (featureStatus.status === 'ready' && !cache.installed) {
    return {
      ...featureStatus,
      status: 'error',
      error: 'Summary model cache is missing.',
    };
  }
  if (featureStatus.status === 'ready' && cache.installed && cache.valid === false && cache.checksumStatus !== 'notChecked') {
    return {
      ...featureStatus,
      status: 'error',
      error: cache.reason || 'Summary model cache validation failed.',
    };
  }
  if (featureStatus.status === 'ready' && (!runtimeCache.installed || runtimeCache.valid === false)) {
    return {
      ...featureStatus,
      status: 'error',
      error: runtimeCache.reason || 'llama.cpp runtime validation failed.',
    };
  }
  return featureStatus;
}

async function checkAiAddonSetupStatus({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  verifyChecksums = false,
  verifyChecksumsIfChanged = false,
  computeAdmission = false,
  verifySelectedSummaryOnly = false,
  includeStorageSizes = false,
  env = process.env,
  resourcesPath = process.resourcesPath,
  distributionMode = null,
  cudaStatus = null,
  summaryCudaStatus = null,
  summaryModelId,
  deviceMemory,
} = {}) {
  const isStore = isStoreSummaryDistribution(distributionMode);
  const loaded = loadAiAddonManifest({
    userDataDir,
    existsSync: bindFsMethod(fsModule, 'existsSync'),
    readFileSync: bindFsMethod(fsModule, 'readFileSync'),
    catalog,
  });
  const { readError } = loaded;
  const manifest = dropHiddenRetiredSummaryRecords(loaded.manifest, { userDataDir, fsModule, catalog });
  const status = buildAiAddonStatus({
    userDataDir,
    platform,
    arch,
    manifest,
    readError,
    catalog,
    cudaStatus,
    summaryCudaStatus,
    distributionMode,
  });
  const requestedSummary = summaryModelId || manifest.summaryLibrary.defaultModelId;
  if (requestedSummary) {
    const model = getKnownSummaryModelById(requestedSummary, catalog);
    if (!model) throw new Error('Unknown summary model.');
    status.features.summary = {
      ...status.features.summary,
      ...(manifest.summaryLibrary.models[requestedSummary] || { status: 'notConfigured', modelId: requestedSummary, error: null, lastValidation: null }),
      languagePolicy: getSummaryLanguagePolicy(requestedSummary, platform, arch),
    };
  }
  const computeAdmissionEngine = computeAdmission
    ? resolveSpawnDiarizationEngine(status.features.diarization.engine, env)
    : null;
  const speakrsPackCache = await checkSpeakrsModelCache({
    userDataDir,
    platform,
    arch,
    fsModule,
    catalog,
    verifyChecksum: (verifyChecksums && !verifySelectedSummaryOnly) || computeAdmissionEngine === 'speakrs',
    verifyChecksumIfChanged: computeAdmissionEngine === 'speakrs',
  });
  const speakrsRuntimeCache = await checkSpeakrsRuntimeCache({
    userDataDir,
    platform,
    arch,
    fsModule,
    catalog,
    verifyChecksum: (verifyChecksums && !verifySelectedSummaryOnly) || computeAdmissionEngine === 'speakrs',
    verifyChecksumIfChanged: computeAdmissionEngine === 'speakrs',
  });
  const packagedSpeakrsLayout = env?.AVANEVIS_PACKAGED === '1'
    ? inspectPackagedSpeakrsLayout({ platform, resourcesPath, fsModule })
    : null;
  const speakrsCliPath = packagedSpeakrsLayout
    ? (packagedSpeakrsLayout.ok ? packagedSpeakrsLayout.cliPath : null)
    : resolveSpeakrsCliPath({ platform, env, fsModule, resourcesPath });
  const speakrsCliPresent = Boolean(speakrsCliPath);
  let summaryCache = await checkSummaryModelCache({
    userDataDir,
    platform,
    arch,
    modelId: status.features.summary.modelId,
    fsModule,
    catalog,
    verifyChecksum: verifyChecksums,
    verifyChecksumIfChanged: Boolean(verifyChecksums && verifyChecksumsIfChanged),
  });
  const summaryValidationText = [
    status.features.summary.error,
    status.features.summary.lastValidation && status.features.summary.lastValidation.message,
  ].filter(Boolean).join(' ');
  if (!verifyChecksums && status.features.summary.status === 'error' && summaryCache.installed && summaryCache.checksumStatus === 'notChecked' && /checksum|replacement model weights/i.test(summaryValidationText)) {
    summaryCache = {
      ...summaryCache,
      valid: false,
      checksumStatus: 'mismatch',
      validationStatus: 'error',
      reason: status.features.summary.error || (status.features.summary.lastValidation && status.features.summary.lastValidation.message) || 'Summary model artifact checksum does not match the pinned checksum.',
    };
  }
  const summaryRuntimeCache = await checkSummaryRuntimeCache({
    userDataDir,
    platform,
    arch,
    modelId: status.features.summary.modelId,
    fsModule,
    catalog,
    verifyChecksum: verifyChecksums,
    verifyChecksumIfChanged: Boolean(verifyChecksums && verifyChecksumsIfChanged),
    distributionMode,
    resourcesPath,
  });
  const diarization = deriveDiarizationStatus(
    status.features.diarization,
    speakrsPackCache,
    speakrsRuntimeCache,
    speakrsCliPresent,
    env,
  );
  if (platform === 'linux' && getSummaryRuntimeCudaMajor(summaryRuntimeCache.runtimeArtifact) === 12) {
    // A legacy CUDA 12 install keeps the managed CUDA 12 admission it had. The runtime
    // may belong to another model, so only this model's own record counts.
    const legacyAvailability = getSummaryAvailability(platform, arch, { cudaStatus, summaryCudaStatus, runtimeCudaMajor: 12, distributionMode });
    const summaryModelIdForStatus = status.features.summary.modelId;
    const persistedFeatureStatus = manifest.summaryLibrary.models[summaryModelIdForStatus]?.status
      || (manifest.features.summary.modelId === summaryModelIdForStatus ? manifest.features.summary.status : null)
      || 'notConfigured';
    status.features.summary = {
      ...status.features.summary,
      status: legacyAvailability.supported ? persistedFeatureStatus : 'unsupported',
      availability: legacyAvailability,
    };
  }
  const summary = deriveSummaryStatus(status.features.summary, summaryCache, summaryRuntimeCache);
  const speakrsReady = Boolean(
    diarization.engine === 'speakrs'
    && diarization.status === 'ready'
    && speakrsPackCache.valid
    && speakrsRuntimeCache.valid
    && speakrsCliPresent,
  );
  const diarizationWithStorage = {
    ...diarization,
    engine: 'speakrs',
    recommended: platform === 'darwin' && arch === 'arm64',
    cache: checkDiarizationCache({ userDataDir }),
    packCache: speakrsPackCache,
    runtimeCache: speakrsRuntimeCache,
    cliPresent: speakrsCliPresent,
    cliPath: speakrsCliPath,
    cliMissingMessage: speakrsCliPresent ? null : getSpeakrsCliMissingMessage(env),
    setupComplete: speakrsReady,
  };
  diarizationWithStorage.storage = buildDiarizationStorageFootprint({
    userDataDir,
    packCache: speakrsPackCache,
    runtimeCache: speakrsRuntimeCache,
    fsModule,
    includeSizes: includeStorageSizes,
  });
  const summaryWithStorage = {
    ...summary,
    artifact: getSummaryArtifactForPlatform(summary.modelId, platform, arch, catalog),
    cache: summaryCache,
    runtimeCache: summaryRuntimeCache,
    runtimeOutdated: summaryRuntimeCache.runtimeOutdated === true,
    setupComplete: summary.status === 'ready' && summaryCache.valid === true && summaryCache.checksumStatus !== 'mismatch' && summaryRuntimeCache.valid === true,
  };
  summaryWithStorage.storage = buildSummaryStorageFootprint({
    userDataDir,
    modelId: summary.modelId,
    cache: summaryCache,
    runtimeCache: summaryRuntimeCache,
    fsModule,
    includeSizes: includeStorageSizes,
    distributionMode,
  });

  const verifyLibraryChecksums = Boolean(verifyChecksums && !summaryModelId && !verifySelectedSummaryOnly);
  const sharedRuntimeTreeSizeCache = new Map();
  const getSharedRuntimeTreeSizeBytes = (sharedDir) => {
    if (!sharedDir) return 0;
    if (sharedRuntimeTreeSizeCache.has(sharedDir)) {
      return sharedRuntimeTreeSizeCache.get(sharedDir);
    }
    const size = [sharedDir, `${sharedDir}.staging`, `${sharedDir}.backup`, `${sharedDir}.adopting`]
      .reduce((sum, dir) => sum + getDirectorySizeBytes(dir, fsModule), 0);
    sharedRuntimeTreeSizeCache.set(sharedDir, size);
    return size;
  };
  const modelDirSizeCache = new Map();
  const getCachedModelDirSizeBytes = (id) => {
    if (modelDirSizeCache.has(id)) return modelDirSizeCache.get(id);
    const size = getDirectorySizeBytes(getSummaryModelCacheDir(userDataDir, id), fsModule);
    modelDirSizeCache.set(id, size);
    return size;
  };
  // A retired model is never downloaded again, so it is listed only while its
  // owner has something to keep or remove: files, a ready record or a removal.
  const activeRetiredModels = getRetiredSummaryModelList(catalog).filter((retired) => {
    const entry = manifest.summaryLibrary.models[retired.id];
    return Boolean(entry?.status === 'ready' || entry?.removalPending === true || getCachedModelDirSizeBytes(retired.id) > 0);
  });
  const libraryCatalogModels = [
    ...(catalog.summary?.models || []),
    ...activeRetiredModels,
  ];
  const libraryModels = await Promise.all(libraryCatalogModels.map(async (model) => {
    const modelOptions = {
      userDataDir, platform, arch, modelId: model.id, fsModule, catalog,
      verifyChecksum: verifyLibraryChecksums,
      verifyChecksumIfChanged: Boolean(verifyChecksumsIfChanged && verifyLibraryChecksums),
      distributionMode,
      resourcesPath,
    };
    let cache = model.id === summary.modelId ? summaryCache : await checkSummaryModelCache(modelOptions);
    const runtime = model.id === summary.modelId ? summaryRuntimeCache : await checkSummaryRuntimeCache(modelOptions);
    const entry = { ...status.features.summary, ...(manifest.summaryLibrary.models[model.id] || { status: 'notConfigured', modelId: model.id, error: null }) };
    if (model.id !== summary.modelId) {
      const entryValidationText = [
        entry.error,
        entry.lastValidation && entry.lastValidation.message,
      ].filter(Boolean).join(' ');
      if (!verifyLibraryChecksums && entry.status === 'error' && cache.installed && cache.checksumStatus === 'notChecked' && /checksum|replacement model weights/i.test(entryValidationText)) {
        cache = {
          ...cache,
          valid: false,
          checksumStatus: 'mismatch',
          validationStatus: 'error',
          reason: entry.error || (entry.lastValidation && entry.lastValidation.message) || 'Summary model artifact checksum does not match the pinned checksum.',
        };
      }
    }
    const artifact = getSummaryArtifactForPlatform(model.id, platform, arch, catalog);
    const primaryRuntimeArtifact = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, model.id);
    const replacementRuntimeCudaMajor = getSummaryRuntimeCudaMajor(primaryRuntimeArtifact) || 13;
    const replacementAvailability = getSummaryAvailability(platform, arch, {
      cudaStatus,
      summaryCudaStatus,
      runtimeCudaMajor: replacementRuntimeCudaMajor,
      distributionMode,
    });
    if (platform === 'linux') {
      entry.availability = getSummaryAvailability(platform, arch, {
        cudaStatus,
        summaryCudaStatus,
        runtimeCudaMajor: (cache.installed && runtime.valid)
          ? getSummaryRuntimeCudaMajor(runtime.runtimeArtifact)
          : replacementRuntimeCudaMajor,
        distributionMode,
      });
    }
    const derived = deriveSummaryStatus(entry, cache, runtime);
    const bytes = getCachedModelDirSizeBytes(model.id);
    const storageRuntimeArtifact = runtime.valid && !runtime.runtimeOutdated
      ? (runtime.runtimeArtifact || primaryRuntimeArtifact)
      : primaryRuntimeArtifact;
    const estimatedInstalledBytes = Number(artifact?.estimatedSizeBytes || model.artifact?.estimatedSizeBytes) || null;
    const runtimeDownloadBytes = isStore
      ? 0
      : (storageRuntimeArtifact?.artifacts || []).reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0);
    const storageFit = getSummaryStorageFit({
      userDataDir,
      artifact,
      runtimeArtifact: storageRuntimeArtifact,
      cache,
      runtimeCache: runtime,
      fsModule,
      catalog,
      distributionMode,
    });
    const peakFreeBytes = storageFit?.requiredBytes ?? null;
    const fit = getSummaryModelFit({ model, artifact, availability: entry.availability, runtimeArtifact: storageRuntimeArtifact, deviceMemory, platform });
    const repairFit = runtime.runtimeOutdated === true
      ? getSummaryModelFit({ model, artifact, availability: replacementAvailability, runtimeArtifact: primaryRuntimeArtifact, deviceMemory, platform })
      : null;
    const runtimeId = runtime.runtimeArtifact?.id;
    const otherReference = isStore
      ? true
      : hasOtherActiveSummaryRuntimeReference({
        userDataDir,
        manifest,
        excludeModelId: model.id,
        runtimeId,
        platform,
        arch,
        fsModule,
        catalog,
        getModelDirBytes: getCachedModelDirSizeBytes,
      });
    const sharedDir = isStore
      ? null
      : (runtime.legacyRuntimeFallback && runtime.runtimeDir
        ? runtime.runtimeDir
        : getSharedSummaryRuntimeDir(userDataDir, artifact, catalog));
    const runtimeOwnedBytes = sharedDir ? getSharedRuntimeTreeSizeBytes(sharedDir) : 0;
    const ownsFilesOrActive = Boolean(cache.installed || bytes || entry.removalPending || manifest.summaryLibrary.models[model.id]?.status === 'ready');
    const reclaimableBytes = bytes + (!isStore && ownsFilesOrActive && !otherReference && sharedDir ? runtimeOwnedBytes : 0);
    const artifactFiles = !cache.valid && cache.checksumStatus !== 'mismatch' && Array.isArray(artifact?.files) && artifact.files.length > 1
      ? getSummaryArtifactFilePaths(userDataDir, artifact)
      : [];
    const committedModelBytes = artifactFiles.length > 1
      ? getCommittedMultiShardBytes(artifactFiles, null, fsModule)
      : 0;
    const remainingModelDownloadBytes = cache.valid
      ? 0
      : Math.max(0, (estimatedInstalledBytes || 0) - committedModelBytes);
    return {
      modelId: model.id,
      modelName: model.label,
      tier: model.tier || null,
      description: model.description || '',
      languagePolicy: getSummaryLanguagePolicy(model.id, platform, arch),
      installed: Boolean(cache.installed || bytes || entry.removalPending),
      removalPending: Boolean(entry.removalPending),
      residualBytes: entry.removalPending ? reclaimableBytes : 0,
      setupComplete: derived.status === 'ready' && cache.valid && runtime.valid,
      status: derived.status,
      error: derived.error || null,
      fit,
      storageFit,
      downloadBytes: estimatedInstalledBytes,
      modelWeightsValid: cache.valid === true,
      remainingModelDownloadBytes,
      runtimeDownloadBytes,
      runtimeBundled: Boolean(isStore || runtime?.bundledRuntime),
      additionalDownloadBytes: remainingModelDownloadBytes + (runtime.valid && !runtime.runtimeOutdated ? 0 : runtimeDownloadBytes),
      runtimeOutdated: runtime.runtimeOutdated === true,
      ...(runtime.runtimeOutdated ? {
        ...(runtime.legacyCudaMajor ? { legacyCudaMajor: runtime.legacyCudaMajor } : {}),
        repairMessage: runtime.repairMessage,
        repairFit,
        repairAvailable: repairFit?.blocked !== true,
        ...(repairFit?.blocked && repairFit.reason ? { repairBlockedReason: repairFit.reason } : {}),
      } : {}),
      estimatedInstalledBytes,
      installedBytes: bytes,
      peakFreeBytes,
      reclaimableBytes,
      ...(model.retired ? {
        retired: true,
        replacedByModelId: model.replacedByModelId || null,
        replacedByModelName: model.replacedByLabel || null,
      } : {}),
    };
  }));
  summaryWithStorage.fit = libraryModels.find((item) => item.modelId === summary.modelId)?.fit || null;
  const sharedRuntimeDirs = new Set(
    [...(catalog.summary?.models || []), ...getRetiredSummaryModelList(catalog)]
      .flatMap((model) => {
        const modelArtifact = getSummaryArtifactForPlatform(model.id, platform, arch, catalog);
        const dirs = [getSharedSummaryRuntimeDir(userDataDir, modelArtifact, catalog)];
        for (const legacyRuntime of getCompatibleLegacySummaryRuntimes(platform, arch, catalog, model.id)) {
          dirs.push(path.join(getAiAddonPaths(userDataDir).rootDir, 'runtimes', 'llama-cpp', safePathSegment(legacyRuntime.id)));
        }
        return dirs;
      })
      .filter(Boolean),
  );
  const sharedRuntimeBytes = isStore
    ? 0
    : [...sharedRuntimeDirs].reduce((sum, dir) => sum + getSharedRuntimeTreeSizeBytes(dir), 0);
  let availableBytes = null;
  try {
    const addonRoot = getAiAddonPaths(userDataDir).rootDir;
    const volume = fsModule.statfsSync(fsModule.existsSync(addonRoot) ? addonRoot : userDataDir);
    availableBytes = Number(volume.bavail) * Number(volume.bsize);
  } catch (_) {
    // An unavailable volume reading is reported as unknown.
  }
  const summaryLibrary = { defaultModelId: manifest.summaryLibrary.defaultModelId, models: libraryModels, sharedRuntimeBytes, installedBytes: sharedRuntimeBytes + libraryModels.reduce((sum, model) => sum + model.installedBytes, 0), availableBytes };
  return {
    ...status,
    summaryLibrary,
    footprint: buildGpuRuntimeFootprint({
      platform,
      diarization: diarizationWithStorage,
      summary: summaryWithStorage,
    }),
    features: {
      diarization: diarizationWithStorage,
      summary: summaryWithStorage,
    },
  };
}

function validateSummarySetupArtifact(artifact) {
  if (!artifact) {
    return 'No summary setup artifact is available for this platform.';
  }
  if (!isSafeSummaryArtifactFileName(artifact.fileName)) {
    return 'Summary setup artifact filename is not configured.';
  }
  if (artifact.source?.repoPath && !isSafeSummaryRepoPath(artifact.source.repoPath)) {
    return 'Summary setup artifact filename is not configured.';
  }
  const files = getSummaryArtifactFiles(artifact);
  if (files.length === 0) {
    return 'Summary setup artifact filename is not configured.';
  }
  if (Array.isArray(artifact.files) && artifact.files.length > 0) {
    if (artifact.fileName !== files[0].fileName) {
      return 'Summary setup artifact filename is not configured.';
    }
    if (artifact.sha256 !== files[0].sha256) {
      return 'Pinned summary artifact checksum is not configured.';
    }
  }
  const seenFileNames = new Set();
  for (const file of files) {
    if (!isSafeSummaryArtifactFileName(file?.fileName) || seenFileNames.has(file.fileName)) {
      return 'Summary setup artifact filename is not configured.';
    }
    if (file.repoPath && !isSafeSummaryRepoPath(file.repoPath)) {
      return 'Summary setup artifact filename is not configured.';
    }
    seenFileNames.add(file.fileName);
    if (!isPinnedSha256(file.sha256)) {
      return 'Pinned summary artifact checksum is not configured.';
    }
    if (!file.downloadUrl) {
      return 'Pinned summary setup artifact download URL is not configured.';
    }
    if (!isAllowedDownloadUrl(file.downloadUrl)) {
      return 'Pinned summary setup artifact host is not allowed.';
    }
    if (Array.isArray(artifact.files) && !isPinnedByteSize(file.sizeBytes)) {
      return 'Pinned summary setup artifact size is not configured.';
    }
  }
  return null;
}

function validatePinnedSummarySetup({ artifact, runtimeArtifact }) {
  return validateSummarySetupArtifact(artifact) || validateSummaryRuntimeArtifact(runtimeArtifact);
}

function createValidation(status, message, now = () => new Date().toISOString()) {
  return {
    status,
    checkedAt: now(),
    message,
  };
}

function buildFeatureUpdates({ status, modelId, engine, speakerCount, artifactId, profile, validation, error }) {
  const updates = {
    status,
    lastValidation: validation,
    error: error || null,
  };

  if (modelId) {
    updates.modelId = modelId;
  }
  if (engine) {
    updates.engine = engine;
  }
  if (speakerCount !== undefined) {
    updates.speakerCount = speakerCount;
  }
  if (artifactId !== undefined) {
    updates.artifactId = artifactId;
  }
  if (profile !== undefined) {
    updates.profile = profile;
  }

  return updates;
}

function hasOtherActiveSummaryRuntimeReference({
  userDataDir,
  manifest,
  excludeModelId,
  runtimeId,
  platform = process.platform,
  arch = process.arch,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  getModelDirBytes = null,
} = {}) {
  if (!runtimeId) {
    return false;
  }
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const libraryModels = manifest?.summaryLibrary?.models || {};
  const candidateIds = new Set([
    ...((catalog?.summary?.models || []).map((model) => model.id)),
    ...(getRetiredSummaryModelList(catalog).map((model) => model.id)),
    ...Object.keys(libraryModels),
  ]);
  for (const id of candidateIds) {
    if (!id || id === excludeModelId) {
      continue;
    }
    const matchesRuntime = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, id)?.id === runtimeId
      || getCompatibleLegacySummaryRuntimes(platform, arch, catalog, id).some((legacy) => legacy.id === runtimeId);
    if (!matchesRuntime) {
      continue;
    }
    const entry = libraryModels[id];
    if (entry?.status === 'ready' || entry?.removalPending === true) {
      return true;
    }
    const otherArtifact = getSummaryArtifactForPlatform(id, platform, arch, catalog);
    const otherArtifactPath = getSummaryArtifactPath(userDataDir, otherArtifact);
    if (otherArtifactPath && existsSync?.(otherArtifactPath)) {
      return true;
    }
    const dirBytes = getModelDirBytes
      ? getModelDirBytes(id)
      : getDirectorySizeBytes(getSummaryModelCacheDir(userDataDir, id), fsModule);
    if (dirBytes > 0) {
      return true;
    }
  }
  return false;
}

function setDefaultSummaryModel({ userDataDir, modelId, fsModule = fs, catalog = AI_MODEL_CATALOG } = {}) {
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  if (!manifest.summaryLibrary.models[modelId] || manifest.summaryLibrary.models[modelId].status !== 'ready') {
    throw new Error('Select an installed, ready summary model.');
  }
  manifest.summaryLibrary.defaultModelId = modelId;
  manifest.features.summary = manifest.summaryLibrary.models[modelId];
  return saveAiAddonManifest({ userDataDir, manifest, fsModule, catalog });
}

module.exports = {
  saveAiAddonManifest,
  setDefaultSummaryModel,
  checkAiAddonSetupStatus,
  checkSummaryModelCache,
  checkSummaryRuntimeCache,
  buildSummaryRuntimeEnv,
  getDiarizationModelCacheDir,
  getSpeakrsModelCacheDir,
  getSpeakrsModelRevisionDir,
  getSpeakrsOrtRuntimeDir,
  getSpeakrsSourceFilePath,
  getSpeakrsUninstallPaths,
  getLegacyDiarizationUninstallPaths,
  hasSpeakrsLocalState,
  hasLegacyDiarizationLocalState,
  resolveSpeakrsCliPath,
  resolveSpeakrsCliPathForSpawn,
  getSpeakrsCliExecutableName,
  getBundledSpeakrsCliPath,
  getSpeakrsCliMissingMessage,
  getPackagedSpeakrsCliPreflightError,
  SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
  isNativeSpeakrsCliPath,
  resolveSpawnDiarizationEngine,
  assertSpeakrsOnlyEngine,
  resolveSpeakrsMode,
  canStartGuidedDiarization,
  buildSpeakrsSpawnEnv,
  checkSpeakrsModelCache,
  checkSpeakrsRuntimeCache,
  getSummaryArtifactPath,
  getSummaryModelCacheDir,
  getSummaryRuntimeArchivePath,
  getSummaryRuntimeDir,
  getBundledSummaryRuntimeDir,
  getSharedSummaryRuntimeDir,
  getLegacySummaryRuntimeDir,
  hasOtherActiveSummaryRuntimeReference,
  getSummaryRuntimePeakBytes,
  getSummaryStorageFit,
  getSummaryRuntimeExecutablePath,
  // Private helpers used by setup flows / other ai-addon modules
  getSummaryArtifactFiles,
  getSummaryArtifactFilePaths,
  bindFsMethod,
  loadManifest,
  writeFileAtomicSync,
  updateManifestFeature,
  getSummaryRuntimeExtractDir,
  getSummaryRuntimeArchiveDir,
  findRuntimeExecutablePath,
  hashFileSha256,
  isPinnedSha256,
  getNativeSpeakrsModelDir,
  validateSpeakrsModelTransport,
  inspectNativeSpeakrsPath,
  validateSummaryRuntimeArtifact,
  getSummaryRuntimeRequiredFiles,
  isPinnedByteSize,
  validateSummarySetupArtifact,
  validatePinnedSummarySetup,
  createValidation,
  buildFeatureUpdates,
};
