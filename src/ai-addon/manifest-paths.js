'use strict';

// Path, size and file primitives that the add-on cache, runtime and setup files share.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  AI_MODEL_CATALOG,
  getAiAddonPaths,
  getRetiredSummaryModelList,
  getSummaryRuntimeArtifactForPlatform,
  loadAiAddonManifest,
  normalizeAiAddonManifest,
} = require('../ai-addon-state');
const { SPEAKRS_MODEL_PACK_REVISION } = require('./speakrs-pack-spec');
const { getLinuxCudaDriverLibraryAllowlist } = require('../main-process/linux-cuda-runtime-catalog');
const { isAllowedDownloadUrl } = require('./download-helpers');
const { onAiAddonCancel, throwIfAiAddonCanceled } = require('./progress-events');
const { normalizeDistributionCapabilities } = require('../main/distribution-mode');

const HASH_YIELD_BYTES = 8 * 1024 * 1024;

// For a file or folder that another step removed after it was listed.
function readUnlessGone(read, fallback) {
  try {
    return read();
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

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
    for (const entry of readUnlessGone(() => readdirSync(currentDir, { withFileTypes: true }), [])) {
      const entryPath = path.join(currentDir, entry.name);
      const entryStats = readUnlessGone(() => statSync(entryPath), null);
      if (!entryStats) continue;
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

  const stats = readUnlessGone(() => statSync(filePath), null);
  if (stats && typeof stats.isDirectory === 'function' && stats.isDirectory()) {
    return 0;
  }
  return typeof stats?.size === 'number' ? stats.size : 0;
}

function safePathSegment(value) {
  return String(value || 'model')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'model';
}

function getSummaryModelCacheDir(userDataDir, modelId) {
  return path.join(getAiAddonPaths(userDataDir).summaryModelCacheDir, safePathSegment(modelId));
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
    return false;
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

function createUnreadableRecordError() {
  const error = new Error('The list of installed AI models could not be read. Another program may be using it. Try again.');
  error.code = 'AI_ADDON_RECORD_UNREADABLE';
  return error;
}

function loadManifest({ userDataDir, fsModule = fs, catalog = AI_MODEL_CATALOG } = {}) {
  const { manifest, unreadable } = loadAiAddonManifest({
    userDataDir,
    existsSync: bindFsMethod(fsModule, 'existsSync'),
    readFileSync: bindFsMethod(fsModule, 'readFileSync'),
    catalog,
  });
  // An empty list in place of a locked file would be saved over it.
  if (unreadable) throw createUnreadableRecordError();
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

/** Files of many GB: a cancel ends the reading, also in the middle of a file. */
async function hashFileSha256(filePath, fsModule = fs, cancelSignal = null) {
  throwIfAiAddonCanceled(cancelSignal);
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
    const stopListening = onAiAddonCancel(cancelSignal, (cancelError) => {
      reject(cancelError);
      stream.destroy();
    });
    stream.on('error', (error) => {
      stopListening?.();
      reject(error);
    });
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
    stream.on('end', () => {
      stopListening?.();
      resolve(hash.digest('hex'));
    });
  });
}

function isPinnedSha256(value) {
  return /^[a-f0-9]{64}$/i.test(String(value || ''));
}

function isPinnedByteSize(value) {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

module.exports = {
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
  linuxAllowlistedLibraryExists,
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
};
