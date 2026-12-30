'use strict';

const { getSummaryLanguagePolicy } = require('../summary-language-policy');
const { getSummaryModelFit } = require('./summary-device-fit');
const fs = require('fs');
const path = require('path');

const {
  AI_MODEL_CATALOG,
  buildAiAddonStatus,
  getAiAddonPaths,
  getCompatibleLegacySummaryRuntimes,
  getKnownSummaryModelById,
  getModelById,
  getRetiredSummaryModelById,
  getRetiredSummaryModelList,
  getSummaryArtifactForPlatform,
  getSummaryAvailability,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeCudaMajor,
  loadAiAddonManifest,
  normalizeAiAddonManifest,
} = require('../ai-addon-state');
const {
  SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
  inspectPackagedSpeakrsLayout,
} = require('./speakrs-cli-integrity');
const { describeSpeakerDownload, describeSummaryDownload } = require('./download-facts');
const { isAllowedDownloadUrl } = require('./download-helpers');
const { hideLocalPaths } = require('./progress-events');
const { normalizeDistributionCapabilities } = require('../main/distribution-mode');
const {
  getDirectorySizeBytes,
  getFileSizeBytes,
  safePathSegment,
  getSummaryModelCacheDir,
  getSpeakrsModelCacheDir,
  getSpeakrsOrtRuntimeDir,
  getSpeakrsModelRevisionDir,
  getNativeSpeakrsModelDir,
  validateSpeakrsModelTransport,
  inspectNativeSpeakrsPath,
  getSpeakrsCliExecutableName,
  getBundledSpeakrsCliPath,
  getBundledSummaryRuntimeDir,
  isStoreSummaryDistribution,
  getSharedSummaryRuntimeDir,
  getLegacySummaryRuntimeDir,
  getSummaryRuntimeDir,
  findRuntimeExecutablePath,
  bindFsMethod,
  createUnreadableRecordError,
  loadManifest,
  dropHiddenRetiredSummaryRecords,
  hashFileSha256,
  isPinnedSha256,
  isPinnedByteSize,
} = require('./manifest-paths');
const {
  validateSummaryRuntimeArtifact,
  getSummaryRuntimeRequiredFiles,
  checkSummaryRuntimeCache,
} = require('./summary-runtime-cache');
const { buildSummaryRuntimeEnv } = require('./summary-runtime-env');
const {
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
} = require('./speakrs-runtime');

function getDiarizationModelCacheDir(userDataDir, modelId) {
  return path.join(getAiAddonPaths(userDataDir).diarizationModelCacheDir, safePathSegment(modelId));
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

function getCommittedShards(artifactFiles, device, fsModule = fs) {
  if (!Array.isArray(artifactFiles) || artifactFiles.length <= 1) {
    return [];
  }
  return artifactFiles.filter((file) => {
    const expectedSize = Number(file?.sizeBytes) || 0;
    if (!file?.filePath || expectedSize <= 0) {
      return false;
    }
    try {
      const stats = fsModule.lstatSync(file.filePath);
      return !stats.isSymbolicLink() && stats.isFile()
        && (device == null || stats.dev === device)
        && Number(stats.size) === expectedSize;
    } catch (_) {
      // Shard is not yet committed on disk.
      return false;
    }
  });
}

function sumFileBytes(files) {
  return files.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0);
}

function getCommittedMultiShardBytes(artifactFiles, device, fsModule = fs) {
  return sumFileBytes(getCommittedShards(artifactFiles, device, fsModule));
}

// The unfinished parts of earlier Hugging Face downloads. The download helper deletes them before it
// starts, in this one folder per file and never through a link (_remove_unfinished_downloads in
// hf_model_downloader.py). A file that arrived in full has another name; the helper keeps and uses it.
function listUnfinishedHuggingFaceParts(artifactFiles, fsModule = fs) {
  const committed = new Set(getCommittedShards(artifactFiles, null, fsModule));
  return artifactFiles.filter((file) => file.filePath && !committed.has(file)).flatMap((file) => {
    let folder = path.dirname(file.filePath);
    const subfolders = String(file.repoPath || file.fileName).split('/').slice(0, -1);
    try {
      for (const part of [`${path.basename(file.filePath)}.download.hf-download`, '.cache', 'huggingface', 'download', ...subfolders]) {
        folder = path.join(folder, part);
        if (fsModule.lstatSync(folder).isSymbolicLink()) return [];
      }
      return fsModule.readdirSync(folder).filter((name) => name.endsWith('.incomplete')).map((name) => path.join(folder, name))
        .filter((part) => fsModule.lstatSync(part).isFile());
    } catch (_) {
      return [];
    }
  });
}

// Setup removes runtime staging before creating it again. Direct downloads
// truncate their temporary file, and Hugging Face downloads delete their unfinished parts.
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
      reclaim: artifact.source?.provider === 'huggingface'
        ? listUnfinishedHuggingFaceParts(artifactFiles, fsModule)
        : (!isStore && !runtimeReadyForInstall
          ? null
          : (directReclaimPaths.length > 0 ? directReclaimPaths : [`${modelPath}.download`])) },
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

// A record file that cannot be read stays as it is; a damaged one is copied first.
function protectSavedRecord({ userDataDir, fsModule, catalog }) {
  const { unreadable, damaged, manifestPath } = loadAiAddonManifest({
    userDataDir,
    existsSync: bindFsMethod(fsModule, 'existsSync'),
    readFileSync: bindFsMethod(fsModule, 'readFileSync'),
    catalog,
  });
  if (unreadable) throw createUnreadableRecordError();
  if (damaged) {
    fsModule.copyFileSync(manifestPath, path.join(path.dirname(manifestPath), `manifest.damaged-${Date.now()}.json`));
  }
}

function saveAiAddonManifest({ userDataDir, manifest, fsModule = fs, catalog = AI_MODEL_CATALOG } = {}) {
  const paths = getAiAddonPaths(userDataDir);
  const mkdirSync = bindFsMethod(fsModule, 'mkdirSync');
  const normalized = normalizeAiAddonManifest(manifest, catalog);
  protectSavedRecord({ userDataDir, fsModule, catalog });

  if (mkdirSync) {
    mkdirSync(paths.rootDir, { recursive: true });
  }

  writeFileAtomicSync(fsModule, paths.manifestPath, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

function hidePathsInRecord(updates, userDataDir) {
  const { error, lastValidation } = updates;
  return {
    ...updates,
    ...(error ? { error: hideLocalPaths(error, [userDataDir]) } : {}),
    ...(lastValidation?.message
      ? { lastValidation: { ...lastValidation, message: hideLocalPaths(lastValidation.message, [userDataDir]) } }
      : {}),
  };
}

function updateManifestFeature({ userDataDir, feature, updates: requested, fsModule = fs, catalog = AI_MODEL_CATALOG } = {}) {
  const updates = hidePathsInRecord(requested, userDataDir);
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  const library = manifest.summaryLibrary;
  let syncedSummaryUpdate = updates;
  if (feature === 'summary' && updates.modelId) {
    const entry = { ...(library.models[updates.modelId] || {}), ...updates };
    if (updates.status === 'ready') {
      // It was set up again after a removal that did not finish.
      delete entry.removalPending;
      delete entry.replacementModelId;
    }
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
  downloadFacts = null,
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
    downloadFacts,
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
  cancelSignal = null,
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
    const actualSha256 = await hashFileSha256(file.filePath, fsModule, cancelSignal);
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

// The saved records, and the status of the model that was asked for or is the default.
function resolveStatusRecords({
  userDataDir, platform, arch, fsModule, catalog, cudaStatus, summaryCudaStatus, summaryModelId,
  distributionMode,
}) {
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
  return { manifest, status };
}

async function checkSpeakersState({
  userDataDir, platform, arch, fsModule, catalog, verifyChecksums, computeAdmission,
  verifySelectedSummaryOnly, reuseSpeakrsCliHashes, env, resourcesPath, status, manifest,
}) {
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
    manifest,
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
    ? inspectPackagedSpeakrsLayout({
      platform, resourcesPath, fsModule,
      // A job that is about to start and a full check always read the program.
      reuseVerifiedHashes: reuseSpeakrsCliHashes && !computeAdmission && (!verifyChecksums || verifySelectedSummaryOnly),
    })
    : null;
  const speakrsCliPath = packagedSpeakrsLayout
    ? (packagedSpeakrsLayout.ok ? packagedSpeakrsLayout.cliPath : null)
    : resolveSpeakrsCliPath({ platform, env, fsModule, resourcesPath });
  const speakrsCliPresent = Boolean(speakrsCliPath);
  return { speakrsPackCache, speakrsRuntimeCache, speakrsCliPath, speakrsCliPresent };
}

async function checkSelectedSummaryCaches({
  userDataDir, platform, arch, fsModule, catalog, verifyChecksums, verifyChecksumsIfChanged,
  distributionMode, resourcesPath, status,
}) {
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
  return { summaryCache, summaryRuntimeCache };
}

// Changes the summary status in place.
function applyLegacyLinuxAdmission({
  platform, arch, cudaStatus, summaryCudaStatus, distributionMode, manifest, status, summaryRuntimeCache,
}) {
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
}

// Reads each folder size once per status check.
function createSummarySizeReaders({ userDataDir, fsModule }) {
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
  return { getSharedRuntimeTreeSizeBytes, getCachedModelDirSizeBytes };
}

// One row of the model library.
async function buildSummaryLibraryRow({
  model, userDataDir, platform, arch, fsModule, catalog, distributionMode, resourcesPath, cudaStatus,
  summaryCudaStatus, deviceMemory, isStore, manifest, status, summary, summaryCache, summaryRuntimeCache,
  verifyLibraryChecksums, verifyChecksumsIfChanged, getCachedModelDirSizeBytes,
  getSharedRuntimeTreeSizeBytes,
}) {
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
  const committedShards = getCommittedShards(artifactFiles, null, fsModule);
  const committedModelBytes = sumFileBytes(committedShards);
  const remainingModelDownloadBytes = cache.valid
    ? 0
    : Math.max(0, (estimatedInstalledBytes || 0) - committedModelBytes);
  const runtimeCurrent = Boolean(runtime.valid && !runtime.runtimeOutdated);
  const setupComplete = derived.status === 'ready' && cache.valid && runtime.valid;
  // A set-up refuses these before it downloads anything.
  const setupRefused = !artifact || !replacementAvailability.supported || (model.retired && !cache.valid)
    || (!runtimeCurrent && (isStore || !storageRuntimeArtifact));
  const pinnedFiles = getSummaryArtifactFiles(artifact);
  const committedNames = new Set(committedShards.map((file) => file.fileName));
  const downloadFacts = setupRefused || (setupComplete && runtimeCurrent) ? null : describeSummaryDownload({
    source: artifact.source,
    modelFiles: cache.valid ? [] : pinnedFiles.filter((file) => !committedNames.has(file.fileName)),
    runtimeArtifact: runtimeCurrent ? null : storageRuntimeArtifact,
    // The status knows that a file of several is damaged, not which one. A repair keeps the others.
    mayKeepFiles: cache.checksumStatus === 'mismatch' && pinnedFiles.length > 1,
  });
  return {
    modelId: model.id,
    modelName: model.label,
    tier: model.tier || null,
    description: model.description || '',
    languagePolicy: getSummaryLanguagePolicy(model.id, platform, arch),
    languageSupport: model.languageSupport,
    makerUrl: model.makerUrl,
    ...(model.languageNotes ? { languageNotes: model.languageNotes } : {}),
    installed: Boolean(cache.installed || bytes || entry.removalPending),
    removalPending: Boolean(entry.removalPending),
    residualBytes: entry.removalPending ? reclaimableBytes : 0,
    setupComplete,
    status: derived.status,
    error: derived.error || null,
    fit,
    storageFit,
    downloadBytes: estimatedInstalledBytes,
    modelWeightsValid: cache.valid === true,
    remainingModelDownloadBytes,
    runtimeDownloadBytes,
    runtimeBundled: Boolean(isStore || runtime?.bundledRuntime),
    additionalDownloadBytes: remainingModelDownloadBytes + (runtimeCurrent ? 0 : runtimeDownloadBytes),
    downloadFacts,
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
}

function readSharedRuntimeTotals({
  userDataDir, platform, arch, fsModule, catalog, isStore, getSharedRuntimeTreeSizeBytes,
}) {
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
  return { sharedRuntimeBytes, availableBytes };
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
  verifySelectedSummaryOnly = false, reuseSpeakrsCliHashes = false,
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
  const { manifest, status } = resolveStatusRecords({
    userDataDir, platform, arch, fsModule, catalog, cudaStatus, summaryCudaStatus, summaryModelId, distributionMode,
  });
  const { speakrsPackCache, speakrsRuntimeCache, speakrsCliPath, speakrsCliPresent } = await checkSpeakersState({
    userDataDir, platform, arch, fsModule, catalog, verifyChecksums, computeAdmission, verifySelectedSummaryOnly, reuseSpeakrsCliHashes, env,
    resourcesPath, status, manifest,
  });
  const { summaryCache, summaryRuntimeCache } = await checkSelectedSummaryCaches({
    userDataDir, platform, arch, fsModule, catalog, verifyChecksums, verifyChecksumsIfChanged, distributionMode,
    resourcesPath, status,
  });
  const diarization = deriveDiarizationStatus(
    status.features.diarization,
    speakrsPackCache,
    speakrsRuntimeCache,
    speakrsCliPresent,
    env,
  );
  applyLegacyLinuxAdmission({
    platform, arch, cudaStatus, summaryCudaStatus, distributionMode, manifest, status, summaryRuntimeCache,
  });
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
  // A set-up refuses these before it downloads anything.
  const speakersRefused = diarization.status === 'unsupported' || !speakrsPackCache.supported
    || (env?.AVANEVIS_PACKAGED === '1' && !speakrsCliPresent);
  diarizationWithStorage.storage = buildDiarizationStorageFootprint({
    userDataDir,
    packCache: speakrsPackCache,
    runtimeCache: speakrsRuntimeCache,
    downloadFacts: speakrsReady || speakersRefused ? null : describeSpeakerDownload({
      model: getModelById('diarization', speakrsPackCache.artifact.modelId, catalog),
      packCache: speakrsPackCache,
    }),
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
  const { getSharedRuntimeTreeSizeBytes, getCachedModelDirSizeBytes } = createSummarySizeReaders({ userDataDir, fsModule });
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
  const libraryModels = await Promise.all(libraryCatalogModels.map((model) => buildSummaryLibraryRow({
    model, userDataDir, platform, arch, fsModule, catalog, distributionMode, resourcesPath, cudaStatus,
    summaryCudaStatus, deviceMemory, isStore, manifest, status, summary, summaryCache, summaryRuntimeCache,
    verifyLibraryChecksums, verifyChecksumsIfChanged, getCachedModelDirSizeBytes, getSharedRuntimeTreeSizeBytes,
  })));
  summaryWithStorage.fit = libraryModels.find((item) => item.modelId === summary.modelId)?.fit || null;
  const { sharedRuntimeBytes, availableBytes } = readSharedRuntimeTotals({
    userDataDir, platform, arch, fsModule, catalog, isStore, getSharedRuntimeTreeSizeBytes,
  });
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
  getSpeakrsUninstallPaths,
  getLegacyDiarizationUninstallPaths,
  hasLegacyDiarizationLocalState,
  resolveSpeakrsCliPath,
  resolveSpeakrsCliPathForSpawn,
  getSpeakrsCliExecutableName,
  getBundledSpeakrsCliPath,
  getSpeakrsCliMissingMessage,
  getPackagedSpeakrsCliPreflightError,
  SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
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
