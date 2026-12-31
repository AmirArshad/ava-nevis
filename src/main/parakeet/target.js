'use strict';

// Where a Parakeet adapter keeps its files, which runtime it uses and what its lock expects.

const fs = require('fs');
const path = require('path');
const catalog = require('../transcription-engine-catalog');
const {
  STORE_BUNDLED_RUNTIME_MISSING,
  createStoreRuntimeDownloadDisabledError,
  normalizeDistributionCapabilities,
} = require('../distribution-mode');
const {
  expectedRuntimeFiles,
  getBundledBaseParakeetRuntimeDir,
  getBundledParakeetRuntimeDir,
  verifyBundledParakeetRuntimeDir,
  verifyRuntimeTree,
} = require('../parakeet-runtime');
const { describeDownload, withoutSavedBytes } = require('../../ai-addon/download-facts');
const { modelFileUrls } = require('../../ai-addon/model-mirrors');
const { isPathInsideDirectory } = require('../../main-process/path-safety-helpers');

const INSTALL_RECORD = 'install.json';
const DEVICE_RECORD = 'device.json';

function fail(code, message, reason) {
  const error = new Error(message);
  error.code = code;
  if (reason) {
    error.reason = reason;
  }
  return error;
}

function modelDir(userDataDir, revision, executionPrecision = catalog.EXECUTION_PRECISION) {
  return path.join(userDataDir, ...catalog.modelRelativeDir(revision, executionPrecision).split('/'));
}

function parakeetModelsRoot(userDataDir) {
  return path.join(userDataDir, 'ai-addons', 'models', 'transcription', 'parakeet');
}

function runtimeDir(userDataDir, adapterId, lockDigest) {
  return path.join(userDataDir, 'ai-addons', 'runtimes', 'parakeet', adapterId, lockDigest);
}

function vadDir(userDataDir, revision) {
  return path.join(userDataDir, 'ai-addons', 'models', 'transcription', 'parakeet', 'vad', revision);
}

// Bytes Parakeet occupies in userData (models, VAD, downloaded runtimes and
// legacy v2 files) for Settings > Transcription. A bundled runtime ships
// with the app and is not counted. Symlinks are not followed.
function measureParakeetStorageBytes(userDataDir, fsModule = fs) {
  if (!userDataDir) return 0;
  return directorySizeBytes(parakeetModelsRoot(userDataDir), fsModule)
    + directorySizeBytes(path.join(userDataDir, 'ai-addons', 'runtimes', 'parakeet'), fsModule);
}

function stagingDir(userDataDir, operationId) {
  return path.join(userDataDir, 'ai-addons', 'staging', 'parakeet', String(operationId || 'operation'));
}

function isStoreDistribution(distributionMode) {
  const resolved = typeof distributionMode === 'function' ? distributionMode() : distributionMode;
  return !normalizeDistributionCapabilities(resolved).allowsRuntimeCodeDownload;
}

function assertParakeetWheelDownloadAllowed(distributionMode = null) {
  if (isStoreDistribution(distributionMode)) {
    throw createStoreRuntimeDownloadDisabledError(
      'Parakeet runtime wheel downloads are disabled in Store builds. The bundled Store runtime must be used.',
    );
  }
}

function storeDeviceRecordPath(userDataDir, adapterId) {
  return path.join(userDataDir, 'ai-addons', 'models', 'transcription', 'parakeet', 'device', String(adapterId || 'default'), DEVICE_RECORD);
}

/**
 * Where an adapter's runtime comes from. Store builds bundle one runtime for
 * every adapter. Direct builds bundle the base adapter's runtime (CPU ONNX on
 * Windows/Linux, MLX on macOS; H-1). Any other adapter downloads its pinned
 * wheels into userData during explicit setup. Returns null for that case.
 */
function resolveBundledRuntime({
  distributionMode = null,
  adapterId,
  lockDigest,
  resourcesPath = process.resourcesPath,
  packaged = false,
  fsModule = fs,
} = {}) {
  if (isStoreDistribution(distributionMode)) {
    return { kind: 'store', dir: getBundledParakeetRuntimeDir(resourcesPath) };
  }
  if (!catalog.isBaseAdapter(adapterId)) {
    return null;
  }
  const dir = getBundledBaseParakeetRuntimeDir(resourcesPath, adapterId, lockDigest);
  if (!dir) {
    return packaged ? { kind: 'base', dir: '' } : null;
  }
  const lstatSync = fsModule.lstatSync || fs.lstatSync;
  try {
    // Use lstatSync so a dangling symlink still resolves to { kind: 'base', dir }
    // and fails closed in verifyBundledRuntime instead of falling back to downloads.
    lstatSync(dir);
    return { kind: 'base', dir };
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return packaged ? { kind: 'base', dir } : null;
    }
    return { kind: 'base', dir };
  }
}

function verifyBundledRuntime(bundled, { expectedPythonAbi = null, fsModule = fs } = {}) {
  try {
    return verifyBundledParakeetRuntimeDir(bundled.dir, { expectedPythonAbi, fsModule });
  } catch (error) {
    if (bundled.kind === 'base' && error && error.code === STORE_BUNDLED_RUNTIME_MISSING) {
      throw fail(
        'PARAKEET_RUNTIME_INVALID',
        'The Parakeet runtime that ships with AvaNevis is missing or empty. Reinstall AvaNevis.',
      );
    }
    throw error;
  }
}

function resolveEffectiveRuntimeDir({
  userDataDir,
  adapterId,
  lockDigest,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
  packaged = false,
  fsModule = fs,
} = {}) {
  const bundled = resolveBundledRuntime({
    distributionMode, adapterId, lockDigest, resourcesPath, packaged, fsModule,
  });
  if (bundled) {
    return bundled.dir;
  }
  return runtimeDir(userDataDir, adapterId, lockDigest);
}

function removeTree(target, fsModule) {
  if (fsModule.existsSync(target) && fsModule.rmSync) {
    fsModule.rmSync(target, { recursive: true, force: true });
  }
}

function downloadPlan(lock, { allowsRuntimeCodeDownload = true } = {}) {
  const files = [];
  const groups = [
    ['model', lock.model],
    ['vad', lock.vad],
  ];
  for (const [kind, group] of groups) {
    if (!group || !Array.isArray(group.files)) {
      continue;
    }
    for (const file of group.files) {
      files.push({
        kind,
        relativePath: `${kind}/${file.path}`,
        urls: modelFileUrls(group.repository, group.revision, file.path),
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
        repository: group.repository,
        revision: group.revision,
        license: group.license,
      });
    }
  }
  if (allowsRuntimeCodeDownload !== false) {
    for (const wheel of lock.wheels || []) {
      files.push({
        kind: 'wheel',
        relativePath: `wheels/${wheel.fileName}`,
        urls: [wheel.url],
        sha256: wheel.sha256,
        sizeBytes: wheel.sizeBytes,
        fileName: wheel.fileName,
        extractedFiles: wheel.extractedFiles || [],
        version: wheel.version,
        license: wheel.license,
      });
    }
  }
  return files;
}

function downloadTotalBytes(lock, options) {
  return downloadPlan(lock, options).reduce((total, file) => total + (Number(file.sizeBytes) || 0), 0);
}

/** What the page says about this download before it starts. The set-up keeps a model or speech detector that matches. */
function describeParakeetDownload(lock, { allowsRuntimeCodeDownload, mayKeepFiles, userDataDir = null, fsModule }) {
  return describeDownload(() => downloadPlan(lock, { allowsRuntimeCodeDownload }), { upperBound: mayKeepFiles, userDataDir, fsModule });
}

/** What a repair of a ready install downloads: always every runtime package, never a model file that matches. */
function describeParakeetRuntimeRepair(lock, { userDataDir, fsModule }) {
  return describeDownload(() => downloadPlan(lock).filter((file) => file.kind === 'wheel'), { userDataDir, fsModule });
}

function estimateParakeetRequiredDiskBytes(lock, { allowsRuntimeCodeDownload = true } = {}) {
  const downloadBytes = downloadTotalBytes(lock, { allowsRuntimeCodeDownload });
  const extractedRuntimeBytes = allowsRuntimeCodeDownload !== false
    ? expectedRuntimeFiles(lock || {}).reduce((total, file) => total + (Number(file.sizeBytes) || 0), 0)
    : 0;
  const baseBytes = downloadBytes + extractedRuntimeBytes;
  if (baseBytes <= 0) {
    return 0;
  }
  // Reserve 15% staging/extraction headroom on top of downloaded + extracted payload.
  return Math.ceil(baseBytes * 1.15);
}

function readJson(filePath, fsModule) {
  try {
    return JSON.parse(fsModule.readFileSync(filePath, 'utf8'));
  } catch (error) {
    return null;
  }
}

function fingerprintEntries(root, relativePaths, fsModule) {
  return relativePaths.map((relativePath) => {
    const filePath = path.join(root, ...String(relativePath).split('/'));
    if (!fsModule.existsSync(filePath)) {
      return null;
    }
    const stat = fsModule.statSync(filePath);
    return {
      path: relativePath,
      sizeBytes: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
    };
  });
}

function lockFileRecords(files) {
  return (Array.isArray(files) ? files : []).map((file) => ({
    path: String(file && file.path || '').replace(/\\/g, '/'),
    sizeBytes: Number(file && file.sizeBytes),
  })).filter((file) => file.path);
}

function componentRecords(lock) {
  return {
    model: lockFileRecords(lock && lock.model && lock.model.files),
    vad: lockFileRecords(lock && lock.vad && lock.vad.files),
    runtime: expectedRuntimeFiles(lock || {}).map((file) => ({
      path: file.relativePath,
      sizeBytes: Number(file.sizeBytes),
    })),
  };
}

function fileMatchesLockRecord(root, record, fsModule) {
  const filePath = path.join(root, ...record.path.split('/'));
  if (!fsModule.existsSync(filePath)) {
    return false;
  }
  const stat = fsModule.lstatSync ? fsModule.lstatSync(filePath) : fsModule.statSync(filePath);
  if (stat.isSymbolicLink && stat.isSymbolicLink()) {
    return false;
  }
  if (stat.isFile && !stat.isFile()) {
    return false;
  }
  return stat.size === record.sizeBytes;
}

function inventoryMatches(root, records, fsModule) {
  if (!records.length) {
    return false;
  }
  return records.every((record) => fileMatchesLockRecord(root, record, fsModule));
}

function runtimeTreeMatches(runtimePath, lock, fsModule) {
  try {
    verifyRuntimeTree(runtimePath, lock, fsModule);
    return true;
  } catch (error) {
    return false;
  }
}

function hasPositiveDeviceEvidence(record, expectedDevice) {
  if (!record || record.deviceAvailable !== true || record.device !== expectedDevice) {
    return false;
  }
  if (expectedDevice === 'cpu') {
    return true;
  }
  return record.device !== 'cpu';
}

function deviceUnavailableError(expectedDevice, reason = 'device') {
  if (expectedDevice === 'cpu') {
    return fail('PARAKEET_RUNTIME_INVALID', 'Parakeet CPU runtime is unavailable.', reason);
  }
  return fail('PARAKEET_GPU_UNAVAILABLE', 'Parakeet requires its GPU runtime. CPU and Whisper are not substituted.', reason);
}

function writeInstallRecord(root, relativePaths, fsModule) {
  const files = fingerprintEntries(root, relativePaths, fsModule);
  if (files.some((entry) => !entry)) {
    throw fail('PARAKEET_ARTIFACT_INVALID', 'Parakeet install is missing a pinned file.', 'missing');
  }
  fsModule.writeFileSync(path.join(root, INSTALL_RECORD), JSON.stringify({
    schemaVersion: 1,
    files,
  }));
}

function isAdapterInstalledOnDisk({ userDataDir, spec, distributionMode, resourcesPath, packaged = false, fsModule }) {
  if (!userDataDir || !spec) {
    return false;
  }
  const mDir = modelDir(userDataDir, spec.artifactRevision, spec.executionPrecision);
  const bundled = resolveBundledRuntime({
    distributionMode, adapterId: spec.adapterId, lockDigest: spec.lock.lockDigest, resourcesPath, packaged, fsModule,
  });
  if (bundled) {
    return fsModule.existsSync(mDir)
      || fsModule.existsSync(storeDeviceRecordPath(userDataDir, spec.adapterId));
  }
  const rDir = runtimeDir(userDataDir, spec.adapterId, spec.lock.lockDigest);
  return fsModule.existsSync(rDir)
    || fsModule.existsSync(mDir)
    || listObsoleteRuntimeDirs(rDir, fsModule).length > 0;
}

function buildAvailableAdaptersSummary({
  userDataDir,
  platform,
  arch,
  osRelease,
  distributionMode,
  resourcesPath,
  packaged = false,
  fsModule,
} = {}) {
  const candidates = catalog.resolveAdaptersForTarget({ platform, arch, osRelease });
  return candidates.map((candidate) => {
    const spec = catalog.getAdapterSpec(candidate.adapterId);
    const bundled = resolveBundledRuntime({
      distributionMode, adapterId: spec.adapterId, lockDigest: spec.lock.lockDigest, resourcesPath, packaged, fsModule,
    });
    const installed = userDataDir
      ? isAdapterInstalledOnDisk({ userDataDir, spec, distributionMode, resourcesPath, packaged, fsModule })
      : false;
    // The adapters of a computer share one speech detector.
    const vad = userDataDir && spec.lock.vad ? vadDir(userDataDir, spec.lock.vad.revision) : null;
    const downloadFacts = describeParakeetDownload(spec.lock, {
      allowsRuntimeCodeDownload: !bundled,
      mayKeepFiles: installed || Boolean(vad && fsModule.existsSync(vad)),
      userDataDir,
      fsModule,
    });
    return {
      adapterId: spec.adapterId,
      device: spec.device,
      executionPrecision: spec.executionPrecision,
      modelId: spec.modelId,
      downloadBytes: downloadTotalBytes(spec.lock, { allowsRuntimeCodeDownload: !bundled }),
      requiredFreeBytes: withoutSavedBytes(estimateParakeetRequiredDiskBytes(spec.lock, { allowsRuntimeCodeDownload: !bundled }), downloadFacts),
      downloadFacts,
      ...(bundled ? { bundledRuntime: true } : {}),
      installed,
    };
  });
}

function listObsoleteRuntimeDirs(runtimePath, fsModule = fs) {
  const parentDir = path.dirname(runtimePath);
  const activeName = path.basename(runtimePath);
  if (!fsModule.existsSync(parentDir)) {
    return [];
  }
  const readdirSync = fsModule.readdirSync || fs.readdirSync;
  const lstatSync = fsModule.lstatSync || fs.lstatSync;
  const dirs = [];
  for (const name of readdirSync(parentDir)) {
    if (!name || name === activeName) continue;
    const candidate = path.join(parentDir, name);
    try {
      const stat = lstatSync(candidate);
      if (stat.isDirectory && stat.isDirectory() && !(stat.isSymbolicLink && stat.isSymbolicLink())) {
        dirs.push(candidate);
      }
    } catch (_error) {
      // Ignore unreadable entries.
    }
  }
  return dirs;
}

function directorySizeBytes(root, fsModule = fs) {
  const readdirSync = fsModule.readdirSync || fs.readdirSync;
  const lstatSync = fsModule.lstatSync || fs.lstatSync;
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch (_error) {
    return 0;
  }
  if (!rootStat
    || (typeof rootStat.isSymbolicLink === 'function' && rootStat.isSymbolicLink())
    || (typeof rootStat.isDirectory === 'function' && !rootStat.isDirectory())) {
    return 0;
  }
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch (_error) {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      try {
        if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) {
          continue;
        }
        const stat = lstatSync(fullPath);
        if (!stat || (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())) {
          continue;
        }
        if (typeof stat.isDirectory === 'function' && stat.isDirectory()) {
          stack.push(fullPath);
          continue;
        }
        if (typeof stat.isFile === 'function' && stat.isFile()) {
          total += Number(stat.size) || 0;
        }
      } catch (_error) {
        // Ignore unreadable entries.
      }
    }
  }
  return total;
}

function pathIsInside(candidate, root, fsModule) {
  try {
    return isPathInsideDirectory(candidate, root, fsModule);
  } catch (error) {
    return false;
  }
}

function isReparsePoint(target, fsModule) {
  if (!target || typeof fsModule.lstatSync !== 'function') {
    return false;
  }
  try {
    const stat = fsModule.lstatSync(target);
    return Boolean(stat && typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink());
  } catch (error) {
    return false;
  }
}

module.exports = {
  DEVICE_RECORD,
  fail,
  modelDir,
  parakeetModelsRoot,
  runtimeDir,
  vadDir,
  measureParakeetStorageBytes,
  stagingDir,
  isStoreDistribution,
  assertParakeetWheelDownloadAllowed,
  storeDeviceRecordPath,
  resolveBundledRuntime,
  verifyBundledRuntime,
  resolveEffectiveRuntimeDir,
  removeTree,
  downloadPlan,
  downloadTotalBytes,
  describeParakeetDownload,
  describeParakeetRuntimeRepair,
  estimateParakeetRequiredDiskBytes,
  readJson,
  componentRecords,
  inventoryMatches,
  runtimeTreeMatches,
  hasPositiveDeviceEvidence,
  deviceUnavailableError,
  writeInstallRecord,
  isAdapterInstalledOnDisk,
  buildAvailableAdaptersSummary,
  listObsoleteRuntimeDirs,
  directorySizeBytes,
  pathIsInside,
  isReparsePoint,
};
