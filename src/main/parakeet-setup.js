'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const catalog = require('./transcription-engine-catalog');
const {
  STORE_RUNTIME_DOWNLOAD_DISABLED,
  STORE_BUNDLED_RUNTIME_MISSING,
  createStoreRuntimeDownloadDisabledError,
  normalizeDistributionCapabilities,
} = require('./distribution-mode');
const {
  expectedRuntimeFiles,
  getBundledBaseParakeetRuntimeDir,
  getBundledParakeetRuntimeDir,
  hashFileSha256,
  verifyBundledParakeetRuntimeDir,
  verifyRuntimeHashes,
  verifyRuntimeTree,
} = require('./parakeet-runtime');
const {
  assertEnoughDiskSpace,
  downloadResultVerifiedSha256,
  isAllowedDownloadUrl,
} = require('../ai-addon/download-helpers');
const { downloadFromSources, modelFileUrls } = require('../ai-addon/model-mirrors');
const { createTransferSpeedTracker } = require('../ai-addon/progress-events');
const {
  isPathInsideDirectory,
  resolveExistingRealPath,
} = require('../main-process/path-safety-helpers');
const {
  SUPPORTED_PYTHON_VERSION,
  buildPythonAbiMismatchMessage,
  findForeignPythonAbiExtensions,
  pythonVersionToAbiTag,
} = require('../main-process/python-abi-helpers');

const INSTALL_RECORD = 'install.json';
const DEVICE_RECORD = 'device.json';
const WINDOWS_MAX_DLL_PATH_CHARS = 259;
const WINDOWS_MAX_CUDNN_DLL_PATH_CHARS = 254;

function assertWindowsRuntimePathLength(runtimeDestination, lock, { platform = process.platform } = {}) {
  if (platform !== 'win32' || !runtimeDestination || !lock || !Array.isArray(lock.wheels)) {
    return;
  }
  let worst = null;
  for (const wheel of lock.wheels) {
    for (const entry of (wheel && Array.isArray(wheel.extractedFiles) ? wheel.extractedFiles : [])) {
      const relPath = String((entry && (entry.relativePath || entry.path)) || entry || '').trim();
      if (!relPath) continue;
      const lower = relPath.toLowerCase();
      if (!lower.endsWith('.dll') && !lower.endsWith('.pyd')) continue;
      const fullLength = path.win32.join(runtimeDestination, ...relPath.split('/')).length;
      const limit = lower.includes('nvidia/cudnn/')
        ? WINDOWS_MAX_CUDNN_DLL_PATH_CHARS
        : WINDOWS_MAX_DLL_PATH_CHARS;
      if (fullLength > limit && (!worst || (fullLength - limit) > (worst.fullLength - worst.limit))) {
        worst = { relPath, fullLength, limit };
      }
    }
  }
  if (worst) {
    throw fail(
      'PARAKEET_PATH_TOO_LONG',
      `Parakeet GPU runtime path exceeds Windows path length limits (${worst.fullLength} > ${worst.limit} chars for ${path.basename(worst.relPath)}). Use a shorter user-data directory or enable Windows LongPathsEnabled.`,
    );
  }
}

function fail(code, message, reason) {
  const error = new Error(message);
  error.code = code;
  if (reason) {
    error.reason = reason;
  }
  return error;
}

function throwIfCanceled(cancelSignal) {
  if (cancelSignal && cancelSignal.aborted) {
    throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was cancelled.', 'canceled');
  }
}

function throwIfQuitCommitted(isQuitCommitted, operation) {
  if (typeof isQuitCommitted === 'function' && isQuitCommitted()) {
    throw fail('QUIT_IN_PROGRESS', `Parakeet ${operation} was skipped because the app is quitting.`);
  }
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
      });
    }
  }
  return files;
}

function downloadTotalBytes(lock, options) {
  return downloadPlan(lock, options).reduce((total, file) => total + (Number(file.sizeBytes) || 0), 0);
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
    return {
      adapterId: spec.adapterId,
      device: spec.device,
      executionPrecision: spec.executionPrecision,
      modelId: spec.modelId,
      downloadBytes: downloadTotalBytes(spec.lock, { allowsRuntimeCodeDownload: !bundled }),
      requiredFreeBytes: estimateParakeetRequiredDiskBytes(spec.lock, { allowsRuntimeCodeDownload: !bundled }),
      ...(bundled ? { bundledRuntime: true } : {}),
      installed: userDataDir
        ? isAdapterInstalledOnDisk({ userDataDir, spec, distributionMode, resourcesPath, packaged, fsModule })
        : false,
    };
  });
}

function resolveTarget(options) {
  if (options.lock && options.adapterId) {
    return {
      ok: true,
      adapterId: options.adapterId,
      lock: options.lock,
      device: options.device || options.lock.device || 'cuda',
      executionPrecision: options.lock.executionPrecision || catalog.EXECUTION_PRECISION,
      modelId: (options.lock.model && options.lock.model.id) || catalog.PARAKEET_MODEL_ID,
      artifactRevision: options.lock.model.revision,
      runtimeLockId: options.lock.lockDigest,
    };
  }
  const available = catalog.resolveAdaptersForTarget({
    platform: options.platform,
    arch: options.arch,
    osRelease: options.osRelease,
  });
  if (available.length === 0) {
    return catalog.resolveAdapterForTarget({
      platform: options.platform,
      arch: options.arch,
      osRelease: options.osRelease,
    });
  }
  let chosenAdapterId = null;
  if (options.adapterId) {
    const match = available.find((item) => item.adapterId === options.adapterId);
    if (!match) {
      return {
        ok: false,
        code: 'PARAKEET_SELECTION_UNAVAILABLE',
        message: 'Requested Parakeet adapter is not supported on this platform.',
      };
    }
    if (options.device) {
      const requestedDevice = String(options.device).trim().toLowerCase();
      if (requestedDevice && match.device && requestedDevice !== match.device) {
        return {
          ok: false,
          code: 'PARAKEET_SELECTION_UNAVAILABLE',
          message: `Requested Parakeet adapter "${match.adapterId}" does not match requested device "${requestedDevice}".`,
        };
      }
    }
    chosenAdapterId = match.adapterId;
  } else if (options.device) {
    const target = catalog.resolveAdapterForTarget({
      platform: options.platform,
      arch: options.arch,
      osRelease: options.osRelease,
      device: options.device,
    });
    if (!target.ok) {
      return target;
    }
    chosenAdapterId = target.adapterId;
  } else {
    const fsModule = options.fsModule || fs;
    if (available.length > 1 && options.userDataDir) {
      const resourcesPath = options.resourcesPath === undefined ? process.resourcesPath : options.resourcesPath;
      let firstInstalled = null;
      let firstInstalledStatus = null;
      let chosenStatus = null;
      for (const candidate of available) {
        const candidateSpec = catalog.getAdapterSpec(candidate.adapterId);
        if (!isAdapterInstalledOnDisk({
          userDataDir: options.userDataDir,
          spec: candidateSpec,
          distributionMode: options.distributionMode,
          resourcesPath,
          packaged: Boolean(options.packaged),
          fsModule,
        })) {
          continue;
        }
        // Prefer an adapter that is actually Ready over a broken sibling install
        // so default status agrees with resolveDefaultParakeetAdapterId.
        const candidateStatus = getStatus({
          userDataDir: options.userDataDir,
          platform: options.platform,
          arch: options.arch,
          osRelease: options.osRelease,
          fsModule,
          adapterId: candidate.adapterId,
          expectedPythonVersion: options.expectedPythonVersion,
          distributionMode: options.distributionMode,
          resourcesPath,
          packaged: Boolean(options.packaged),
          includeStorage: false,
          _skipMetadata: true,
          ...(options._skipRuntimeTreeCheck ? { _skipRuntimeTreeCheck: true } : {}),
          ...(options.systemCuda !== undefined ? { systemCuda: options.systemCuda } : {}),
        });
        if (!firstInstalled) {
          firstInstalled = candidate.adapterId;
          firstInstalledStatus = candidateStatus;
        }
        if (candidateStatus && candidateStatus.status === 'ready') {
          chosenAdapterId = candidate.adapterId;
          chosenStatus = candidateStatus;
          break;
        }
      }
      if (!chosenAdapterId && firstInstalled) {
        chosenAdapterId = firstInstalled;
        chosenStatus = firstInstalledStatus;
      }
      if (options._reuseCandidateStatus && chosenStatus) {
        const spec = catalog.getAdapterSpec(chosenAdapterId);
        return {
          ok: true,
          adapterId: spec.adapterId,
          lock: spec.lock,
          device: spec.device,
          executionPrecision: spec.executionPrecision,
          modelId: spec.modelId,
          artifactRevision: spec.artifactRevision,
          runtimeLockId: spec.runtimeLockId,
          _candidateStatus: chosenStatus,
        };
      }
    }
    if (!chosenAdapterId) {
      const preferredDevice = options.gpuAvailable === false || options.preferCpu === true ? 'cpu' : undefined;
      const target = catalog.resolveAdapterForTarget({
        platform: options.platform,
        arch: options.arch,
        osRelease: options.osRelease,
        device: preferredDevice,
      });
      if (!target.ok) {
        return target;
      }
      chosenAdapterId = target.adapterId;
    }
  }
  const spec = catalog.getAdapterSpec(chosenAdapterId);
  return {
    ok: true,
    adapterId: spec.adapterId,
    lock: spec.lock,
    device: spec.device,
    executionPrecision: spec.executionPrecision,
    modelId: spec.modelId,
    artifactRevision: spec.artifactRevision,
    runtimeLockId: spec.runtimeLockId,
  };
}

function publicStatus(status, extra = {}) {
  return {
    ok: true,
    engine: 'parakeet',
    status,
    ...extra,
  };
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

// NVIDIA's CUDA 12 wheels carry the major in their distribution name
// (nvidia_cublas_cu12); the CUDA 13 set has at most nvidia_cudnn_cu13.
function hasCuda12Wheels(runtimePath, fsModule = fs) {
  const readdirSync = fsModule.readdirSync || fs.readdirSync;
  try {
    return readdirSync(runtimePath).some((name) => /^nvidia_\w+_cu12-.+\.dist-info$/i.test(String(name)));
  } catch (_error) {
    return false;
  }
}

function scanRuntimeAbiMismatch(dirs, expectedPythonAbi, fsModule) {
  const foundAbis = new Set();
  for (const dir of dirs) {
    const scan = findForeignPythonAbiExtensions(dir, { expectedAbiTag: expectedPythonAbi, fsModule });
    for (const abi of scan.foundAbis) {
      foundAbis.add(abi);
    }
  }
  return [...foundAbis].sort();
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

function inspectLegacyV2Models(userDataDir, fsModule = fs) {
  if (!userDataDir) {
    return { legacyV2Installed: false, legacyV2Bytes: 0, legacyV2Dirs: [] };
  }
  const modelsRoot = parakeetModelsRoot(userDataDir);
  let legacyV2Bytes = 0;
  const legacyV2Dirs = [];
  for (const revision of catalog.LEGACY_PARAKEET_MODEL_REVISIONS) {
    const candidate = path.join(modelsRoot, revision);
    try {
      if (!fsModule.existsSync(candidate)) {
        continue;
      }
      if (isReparsePoint(candidate, fsModule)) {
        continue;
      }
      if (!pathIsInside(candidate, modelsRoot, fsModule)) {
        continue;
      }
      legacyV2Dirs.push(candidate);
      legacyV2Bytes += directorySizeBytes(candidate, fsModule);
    } catch (_error) {
      // Never throw from passive legacy v2 detection.
    }
  }
  return {
    legacyV2Installed: legacyV2Dirs.length > 0,
    legacyV2Bytes,
    legacyV2Dirs,
  };
}

function cleanupLegacyV2Models(userDataDir, fsModule = fs, { preserveModelDir = null } = {}) {
  if (!userDataDir) {
    return { removedCount: 0 };
  }
  const modelsRoot = parakeetModelsRoot(userDataDir);
  const resolvedPreserve = preserveModelDir ? path.resolve(preserveModelDir) : null;
  let removedCount = 0;
  for (const revision of catalog.LEGACY_PARAKEET_MODEL_REVISIONS) {
    const candidate = path.join(modelsRoot, revision);
    if (resolvedPreserve && path.resolve(candidate) === resolvedPreserve) {
      continue;
    }
    try {
      if (!fsModule.existsSync(candidate)) {
        continue;
      }
      if (isReparsePoint(candidate, fsModule)) {
        if (pathIsInside(path.dirname(candidate), modelsRoot, fsModule)) {
          unlinkReparsePoint(candidate, fsModule);
          removedCount += 1;
        }
        continue;
      }
      if (!pathIsInside(candidate, modelsRoot, fsModule) || !isDirectRealChild(candidate, modelsRoot, fsModule)) {
        continue;
      }
      removeTree(candidate, fsModule);
      removedCount += 1;
    } catch (_error) {
      // Best-effort cleanup of legacy v2 model files.
    }
  }
  if (removedCount > 0) {
    invalidateStatusCache();
  }
  return { removedCount };
}

/** Folder of the ONNX model this target used before its current revision, or null. */
function supersededOnnxModelDir(userDataDir, target) {
  return target.artifactRevision === catalog.ONNX_MODEL_REVISION
    ? modelDir(userDataDir, catalog.PREVIOUS_ONNX_MODEL_REVISION, target.executionPrecision)
    : null;
}

// Call only after the replacement is promoted. Each precision is removed with its own
// replacement, so a GPU Repair never deletes the CPU model or the other way round.
function removeSupersededOnnxModel(userDataDir, target, fsModule = fs) {
  const previous = supersededOnnxModelDir(userDataDir, target);
  if (!previous || !isDirectRealChild(previous, parakeetModelsRoot(userDataDir), fsModule)) {
    return;
  }
  try {
    removeTree(previous, fsModule);
  } catch (_error) {
    // Best-effort: a leftover folder only uses disk space and the next Repair retries it.
  }
}

let statusCacheByFs = new WeakMap();
const MAX_STATUS_CACHE_ENTRIES_PER_FS = 32;

function invalidateStatusCache() {
  statusCacheByFs = new WeakMap();
}

function buildStatusCacheKey({
  userDataDir,
  platform,
  arch,
  osRelease,
  lock,
  adapterId,
  device,
  gpuAvailable,
  preferCpu,
  expectedPythonVersion,
  distributionMode,
  resourcesPath,
  packaged,
  includeStorage,
  systemCuda,
  _skipRuntimeTreeCheck,
}) {
  const resolvedDist = normalizeDistributionCapabilities(
    typeof distributionMode === 'function' ? distributionMode() : distributionMode,
  );
  const lockKey = lock && typeof lock === 'object'
    ? {
      lockDigest: lock.lockDigest || null,
      modelRevision: lock.model ? lock.model.revision || null : null,
      vadRevision: lock.vad ? lock.vad.revision || null : null,
      device: lock.device || null,
      executionPrecision: lock.executionPrecision || null,
      python: lock.python || null,
    }
    : null;
  let systemCudaKey = '__undefined__';
  if (systemCuda === null) {
    systemCudaKey = null;
  } else if (systemCuda !== undefined) {
    const parakeetGpu = systemCuda && systemCuda.backends ? systemCuda.backends.parakeetGpu : null;
    systemCudaKey = parakeetGpu
      ? {
        ready: parakeetGpu.ready === true,
        reason: parakeetGpu.reason || null,
        guidance: parakeetGpu.guidance || null,
      }
      : { ready: false };
  }
  return JSON.stringify({
    userDataDir: userDataDir ? String(userDataDir) : '',
    platform: String(platform || ''),
    arch: String(arch || ''),
    osRelease: String(osRelease || ''),
    lockKey,
    adapterId: adapterId || null,
    device: device || null,
    gpuAvailable: gpuAvailable === undefined ? null : Boolean(gpuAvailable),
    preferCpu: Boolean(preferCpu),
    expectedPythonVersion: expectedPythonVersion || null,
    distributionMode: resolvedDist.distributionMode,
    allowsRuntimeCodeDownload: resolvedDist.allowsRuntimeCodeDownload,
    resourcesPath: resourcesPath ? String(resourcesPath) : '',
    packaged: Boolean(packaged),
    includeStorage: includeStorage !== false,
    systemCudaKey,
    skipTree: Boolean(_skipRuntimeTreeCheck),
  });
}

function getStatus({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  osRelease = '',
  fsModule = fs,
  lock = null,
  adapterId = null,
  device = null,
  gpuAvailable = undefined,
  preferCpu = false,
  expectedPythonVersion = null,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
  packaged = false,
  includeStorage = true,
  systemCuda = undefined,
  useCache = false,
  _skipRuntimeTreeCheck = false,
  _skipMetadata = false,
} = {}) {
  let cacheKey = null;
  if (useCache === true && !_skipMetadata && fsModule && typeof fsModule === 'object') {
    cacheKey = buildStatusCacheKey({
      userDataDir,
      platform,
      arch,
      osRelease,
      lock,
      adapterId,
      device,
      gpuAvailable,
      preferCpu,
      expectedPythonVersion,
      distributionMode,
      resourcesPath,
      packaged,
      includeStorage,
      systemCuda,
      _skipRuntimeTreeCheck,
    });
    const fsCache = statusCacheByFs.get(fsModule);
    if (fsCache && fsCache.has(cacheKey)) {
      return structuredClone(fsCache.get(cacheKey));
    }
  }
  const cacheAndReturn = (result) => {
    if (cacheKey !== null) {
      let fsCache = statusCacheByFs.get(fsModule);
      if (!fsCache) {
        fsCache = new Map();
        statusCacheByFs.set(fsModule, fsCache);
      }
      if (fsCache.size >= MAX_STATUS_CACHE_ENTRIES_PER_FS && !fsCache.has(cacheKey)) {
        const oldestKey = fsCache.keys().next().value;
        fsCache.delete(oldestKey);
      }
      fsCache.set(cacheKey, structuredClone(result));
    }
    return result;
  };
  const target = resolveTarget({
    userDataDir,
    platform,
    arch,
    osRelease,
    fsModule,
    lock,
    adapterId,
    device,
    gpuAvailable,
    preferCpu,
    expectedPythonVersion,
    distributionMode,
    resourcesPath,
    packaged,
    systemCuda,
    _skipRuntimeTreeCheck,
    _reuseCandidateStatus: !_skipMetadata,
  });
  const storeMode = isStoreDistribution(distributionMode);
  const legacyFields = _skipMetadata
    ? {}
    : (() => {
      const legacyV2 = inspectLegacyV2Models(userDataDir, fsModule);
      return {
        legacyV2Installed: legacyV2.legacyV2Installed,
        legacyV2Bytes: legacyV2.legacyV2Bytes,
      };
    })();
  if (!target.ok) {
    return cacheAndReturn(publicStatus('unsupported', {
      message: target.message,
      code: target.code || 'PARAKEET_SELECTION_UNAVAILABLE',
      ...(storeMode ? { bundledRuntime: true } : {}),
      ...legacyFields,
    }));
  }
  const availableAdapters = _skipMetadata
    ? null
    : buildAvailableAdaptersSummary({
      userDataDir,
      platform,
      arch,
      osRelease,
      distributionMode,
      resourcesPath,
      packaged,
      fsModule,
    });
  if (!_skipMetadata && target._candidateStatus) {
    return cacheAndReturn({
      ...target._candidateStatus,
      availableAdapters,
      ...(includeStorage === false ? {} : { storageBytes: measureParakeetStorageBytes(userDataDir, fsModule) }),
      ...legacyFields,
    });
  }
  const targetIdentity = {
    adapterId: target.adapterId,
    device: target.device,
    executionPrecision: target.executionPrecision || catalog.EXECUTION_PRECISION,
    modelId: target.modelId || catalog.PARAKEET_MODEL_ID,
    ...(_skipMetadata ? {} : { availableAdapters }),
    // Skipped for adapter selection, which only reads the status field.
    ...(includeStorage === false ? {} : { storageBytes: measureParakeetStorageBytes(userDataDir, fsModule) }),
    ...legacyFields,
  };
  const expectedPythonAbi = pythonVersionToAbiTag(
    expectedPythonVersion || (target.lock && target.lock.python) || SUPPORTED_PYTHON_VERSION,
  );
  const records = componentRecords(target.lock);
  const modelPath = modelDir(userDataDir, target.artifactRevision, target.executionPrecision);
  const vadPath = records.vad.length ? vadDir(userDataDir, target.lock.vad.revision) : null;
  const modelExists = fsModule.existsSync(modelPath);
  const vadExists = Boolean(vadPath && fsModule.existsSync(vadPath));
  const expectedDevice = target.device;
  const bundled = resolveBundledRuntime({
    distributionMode, adapterId: target.adapterId, lockDigest: target.lock.lockDigest, resourcesPath, packaged, fsModule,
  });

  if (bundled) {
    let bundledCheck;
    try {
      bundledCheck = verifyBundledRuntime(bundled, { expectedPythonAbi, fsModule });
    } catch (err) {
      return cacheAndReturn(publicStatus('repair-required', {
        ...targetIdentity,
        code: err.code || STORE_BUNDLED_RUNTIME_MISSING,
        bundledRuntime: true,
        installed: Boolean(modelExists || vadExists),
        ...(err.abiMismatch ? {
          abiMismatch: true,
          expectedPythonAbi,
          foundPythonAbis: err.foundPythonAbis,
        } : {}),
        message: err.message,
      }));
    }
    if (!modelExists) {
      const previousModelDir = supersededOnnxModelDir(userDataDir, target);
      const modelOutdated = Boolean(previousModelDir && fsModule.existsSync(previousModelDir));
      return cacheAndReturn(publicStatus(modelOutdated ? 'repair-required' : 'not-installed', {
        ...targetIdentity,
        ...(modelOutdated ? {
          code: 'PARAKEET_ARTIFACT_INVALID',
          installed: true,
          modelOutdated: true,
          message: 'An earlier Parakeet model is installed. Use Repair in Settings to download the one this version of AvaNevis needs.',
        } : {}),
        downloadBytes: downloadTotalBytes(target.lock, { allowsRuntimeCodeDownload: false }),
        requiredFreeBytes: estimateParakeetRequiredDiskBytes(target.lock, { allowsRuntimeCodeDownload: false }),
        bundledRuntime: true,
        runtimeDir: bundledCheck.runtimeDir,
      }));
    }
    const modelOk = modelExists && inventoryMatches(modelPath, records.model, fsModule);
    const vadOk = !records.vad.length || (vadExists && inventoryMatches(vadPath, records.vad, fsModule));
    if (!modelOk || !vadOk) {
      return cacheAndReturn(publicStatus('repair-required', {
        ...targetIdentity,
        code: 'PARAKEET_ARTIFACT_INVALID',
        installed: true,
        bundledRuntime: true,
        runtimeDir: bundledCheck.runtimeDir,
      }));
    }
    // Store Parakeet GPU staleness check (H-8): reflect live systemCuda.backends.parakeetGpu
    // readiness even if device.json recorded positive evidence from an earlier run.
    if (storeMode && platform === 'win32' && expectedDevice === 'cuda' && systemCuda !== undefined) {
      const parakeetGpuBackend = systemCuda && systemCuda.backends ? systemCuda.backends.parakeetGpu : null;
      if (!parakeetGpuBackend || parakeetGpuBackend.ready !== true) {
        return cacheAndReturn(publicStatus('device-unavailable', {
          ...targetIdentity,
          code: 'PARAKEET_GPU_UNAVAILABLE',
          installed: true,
          bundledRuntime: true,
          runtimeDir: bundledCheck.runtimeDir,
          message: (parakeetGpuBackend && (parakeetGpuBackend.guidance || parakeetGpuBackend.reason))
            || 'Parakeet GPU requires NVIDIA CUDA 13 Toolkit and cuDNN 9 (for CUDA 13).',
        }));
      }
    }
    let deviceRecord = readJson(storeDeviceRecordPath(userDataDir, target.adapterId), fsModule);
    if (!hasPositiveDeviceEvidence(deviceRecord, expectedDevice) && bundled.kind === 'base') {
      // Continuity for pre-H-1 direct base-adapter installs whose device record
      // lived under userData/ai-addons/runtimes/parakeet/<adapter>/<digest>/.
      const candidateDigests = [
        target.lock.lockDigest,
        ...(catalog.COMPATIBLE_RUNTIME_LOCK_ALIASES[target.adapterId] || []),
      ];
      for (const digest of candidateDigests) {
        const legacyRecord = readJson(
          path.join(runtimeDir(userDataDir, target.adapterId, digest), DEVICE_RECORD),
          fsModule,
        );
        if (hasPositiveDeviceEvidence(legacyRecord, expectedDevice)) {
          deviceRecord = legacyRecord;
          break;
        }
      }
    }
    if (!hasPositiveDeviceEvidence(deviceRecord, expectedDevice)) {
      return cacheAndReturn(publicStatus('device-unavailable', {
        ...targetIdentity,
        code: expectedDevice === 'cpu' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_GPU_UNAVAILABLE',
        installed: true,
        bundledRuntime: true,
        runtimeDir: bundledCheck.runtimeDir,
      }));
    }
    return cacheAndReturn(publicStatus('ready', {
      ...targetIdentity,
      artifactRevision: target.artifactRevision,
      runtimeLockId: target.lock.lockDigest,
      installed: true,
      bundledRuntime: true,
      runtimeDir: bundledCheck.runtimeDir,
    }));
  }

  const runtimePath = runtimeDir(userDataDir, target.adapterId, target.lock.lockDigest);
  const runtimeExists = fsModule.existsSync(runtimePath);
  const obsoleteRuntimeDirs = listObsoleteRuntimeDirs(runtimePath, fsModule);
  if (!modelExists && !runtimeExists && obsoleteRuntimeDirs.length === 0) {
    return cacheAndReturn(publicStatus('not-installed', {
      ...targetIdentity,
      downloadBytes: downloadTotalBytes(target.lock),
      requiredFreeBytes: estimateParakeetRequiredDiskBytes(target.lock),
    }));
  }
  if (runtimeExists && !_skipRuntimeTreeCheck) {
    const activeAbiScan = findForeignPythonAbiExtensions(runtimePath, { expectedAbiTag: expectedPythonAbi, fsModule });
    if (activeAbiScan.hasMismatch) {
      return cacheAndReturn(publicStatus('repair-required', {
        ...targetIdentity,
        code: 'PARAKEET_ARTIFACT_INVALID',
        installed: true,
        abiMismatch: true,
        expectedPythonAbi,
        foundPythonAbis: activeAbiScan.foundAbis,
        message: buildPythonAbiMismatchMessage({
          addonName: 'Parakeet transcription runtime',
          foundAbis: activeAbiScan.foundAbis,
          expectedAbiTag: expectedPythonAbi,
          repairGuidance: 'Use Repair in Settings to reinstall Parakeet for Python 3.14.',
        }),
      }));
    }
  }
  const modelOk = modelExists && inventoryMatches(modelPath, records.model, fsModule);
  const runtimeOk = runtimeExists && inventoryMatches(runtimePath, records.runtime, fsModule)
    && (_skipRuntimeTreeCheck || runtimeTreeMatches(runtimePath, target.lock, fsModule));
  const vadOk = !records.vad.length || (vadExists && inventoryMatches(vadPath, records.vad, fsModule));
  if (!modelOk || !runtimeOk || !vadOk) {
    const obsoleteAbis = !runtimeExists && obsoleteRuntimeDirs.length > 0
      ? scanRuntimeAbiMismatch(obsoleteRuntimeDirs, expectedPythonAbi, fsModule)
      : [];
    return cacheAndReturn(publicStatus('repair-required', {
      ...targetIdentity,
      code: 'PARAKEET_ARTIFACT_INVALID',
      installed: true,
      // An earlier pinned runtime generation is never admitted; Repair replaces
      // and then removes it. The generation can differ in its Python ABI, its
      // CUDA major or both: v0.4.1 shipped cp313 with CUDA 12, v0.5.0 cp313 with
      // CUDA 13. Only the first belongs on the CUDA 12 upgrade card.
      ...(!runtimeExists && obsoleteRuntimeDirs.length > 0 ? {
        runtimeOutdated: true,
        ...(obsoleteRuntimeDirs.some((dir) => hasCuda12Wheels(dir, fsModule)) ? { legacyCudaMajor: 12 } : {}),
        ...(obsoleteAbis.length > 0 ? {
          abiMismatch: true,
          expectedPythonAbi,
          foundPythonAbis: obsoleteAbis,
        } : {}),
        message: 'An earlier Parakeet runtime is installed. Use Repair in Settings to download the one this version of AvaNevis needs.',
      } : {}),
    }));
  }
  const deviceRecord = readJson(path.join(runtimePath, DEVICE_RECORD), fsModule);
  if (!hasPositiveDeviceEvidence(deviceRecord, expectedDevice)) {
    return cacheAndReturn(publicStatus('device-unavailable', {
      ...targetIdentity,
      code: expectedDevice === 'cpu' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_GPU_UNAVAILABLE',
      installed: true,
    }));
  }
  return cacheAndReturn(publicStatus('ready', {
    ...targetIdentity,
    artifactRevision: target.artifactRevision,
    runtimeLockId: target.lock.lockDigest,
    installed: true,
  }));
}

/**
 * Adapter for new work when the request names none (H-1): the GPU adapter only
 * when its runtime is set up and ready, otherwise the base adapter (CPU int8 on
 * Windows/Linux, MLX on macOS). Never used to replace an explicit GPU request.
 */
function resolveDefaultParakeetAdapterId(options = {}) {
  const baseAdapterId = catalog.getBaseAdapterId({ platform: options.platform, arch: options.arch });
  const available = catalog.resolveAdaptersForTarget({
    platform: options.platform,
    arch: options.arch,
    osRelease: options.osRelease,
  });
  const readStatus = typeof options.getStatus === 'function' ? options.getStatus : getStatus;
  if (options.userDataDir) {
    for (const candidate of available) {
      if (candidate.adapterId === baseAdapterId || candidate.device !== 'cuda') {
        continue;
      }
      try {
        const status = readStatus({
          userDataDir: options.userDataDir,
          platform: options.platform,
          arch: options.arch,
          osRelease: options.osRelease,
          fsModule: options.fsModule || fs,
          adapterId: candidate.adapterId,
          includeStorage: false,
          distributionMode: options.distributionMode,
          resourcesPath: options.resourcesPath === undefined ? process.resourcesPath : options.resourcesPath,
          packaged: Boolean(options.packaged),
          ...(options.systemCuda !== undefined ? { systemCuda: options.systemCuda } : {}),
        });
        if (status && status.status === 'ready') {
          return candidate.adapterId;
        }
      } catch (_error) {
        // An unreadable GPU install is not usable; the base adapter is the default.
      }
    }
  }
  return available.some((candidate) => candidate.adapterId === baseAdapterId) ? baseAdapterId : null;
}

// Successful catalog hashes belong to this process, never install.json.
const computeHashEvidence = new Map();

function isComputeHashCancellationError(error) {
  if (!error) return false;
  return error.code === 'AI_ADDON_SETUP_CANCELLED'
    || error.code === 'ABORT_ERR'
    || error.name === 'AbortError';
}

async function verifyCatalogGroupsWithMemo(groups, fsModule, cancelSignal = null) {
  const throwIfAborted = () => {
    if (cancelSignal && cancelSignal.aborted) {
      throw cancelSignal.reason instanceof Error
        ? cancelSignal.reason
        : fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet verification was cancelled.');
    }
  };
  throwIfAborted();

  const pending = [];
  for (const [root, files, code] of groups) {
    for (const file of files) {
      throwIfAborted();
      const filePath = path.resolve(root, ...file.path.split('/'));
      const stat = fsModule.lstatSync(filePath);
      if (!stat.isFile() || stat.size !== Number(file.sizeBytes)) {
        throw fail(code, 'Parakeet pinned file is invalid.');
      }
      const fingerprint = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${file.sha256}`;
      if (computeHashEvidence.get(filePath) === fingerprint) continue;
      computeHashEvidence.delete(filePath);
      pending.push({ filePath, file, stat, fingerprint, code });
    }
  }

  if (pending.length === 0) return;

  const verifyOne = async ({ filePath, file, stat, fingerprint, code }, signal) => {
    const actual = await hashFileSha256(filePath, fsModule, signal);
    if (signal && signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet verification was cancelled.');
    }
    const after = fsModule.lstatSync(filePath);
    if (actual !== file.sha256 || !after.isFile() || after.size !== stat.size
        || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw fail(code, 'Parakeet file content does not match the pinned lock.');
    }
    computeHashEvidence.set(filePath, fingerprint);
  };

  if (fsModule !== fs || pending.length === 1) {
    for (const entry of pending) {
      throwIfAborted();
      await verifyOne(entry, cancelSignal);
    }
    return;
  }

  const concurrency = Math.max(
    4,
    Math.min(16, typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4),
  );
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(cancelSignal.reason);
  if (cancelSignal && typeof cancelSignal.addEventListener === 'function') {
    cancelSignal.addEventListener('abort', onExternalAbort, { once: true });
    if (cancelSignal.aborted) {
      controller.abort(cancelSignal.reason);
    }
  }
  let nextIndex = 0;
  let firstError = null;
  const recordError = (error) => {
    if (!firstError) {
      firstError = error;
      controller.abort(error);
    }
  };
  try {
    const workers = Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
      while (!firstError && !controller.signal.aborted) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= pending.length) return;
        try {
          await verifyOne(pending[index], controller.signal);
        } catch (error) {
          recordError(error);
          return;
        }
      }
    });
    await Promise.all(workers);
    if (firstError) throw firstError;
    throwIfAborted();
  } finally {
    if (cancelSignal && typeof cancelSignal.removeEventListener === 'function') {
      cancelSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function getComputeStatus(options = {}) {
  const fsModule = options.fsModule || fs;
  const cancelSignal = options.cancelSignal || null;
  if (cancelSignal && cancelSignal.aborted) {
    throw cancelSignal.reason instanceof Error
      ? cancelSignal.reason
      : fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet verification was cancelled.');
  }
  const status = getStatus({ ...options, includeStorage: false, _skipRuntimeTreeCheck: true });
  if (status.status !== 'ready') return status;
  const target = resolveTarget(options);
  const expectedPythonAbi = pythonVersionToAbiTag(
    options.expectedPythonVersion || (target.lock && target.lock.python) || SUPPORTED_PYTHON_VERSION,
  );
  const bundled = resolveBundledRuntime({
    distributionMode: options.distributionMode,
    adapterId: target.adapterId,
    lockDigest: target.lock.lockDigest,
    resourcesPath: options.resourcesPath === undefined ? process.resourcesPath : options.resourcesPath,
    packaged: Boolean(options.packaged),
    fsModule,
  });
  if (bundled) {
    try {
      verifyBundledRuntime(bundled, { expectedPythonAbi, fsModule });
    } catch (error) {
      return publicStatus('repair-required', {
        adapterId: target.adapterId,
        installed: true,
        bundledRuntime: true,
        code: error.code || STORE_BUNDLED_RUNTIME_MISSING,
        ...(error.abiMismatch ? {
          abiMismatch: true,
          expectedPythonAbi,
          foundPythonAbis: error.foundPythonAbis,
        } : {}),
        message: error.message,
      });
    }
    try {
      await verifyCatalogGroupsWithMemo([
        [modelDir(options.userDataDir, target.artifactRevision, target.executionPrecision), target.lock.model.files, 'PARAKEET_ARTIFACT_INVALID'],
        [target.lock.vad && vadDir(options.userDataDir, target.lock.vad.revision),
          target.lock.vad && target.lock.vad.files || [], 'PARAKEET_ARTIFACT_INVALID'],
      ], fsModule, cancelSignal);
      return status;
    } catch (error) {
      if ((cancelSignal && cancelSignal.aborted) || isComputeHashCancellationError(error)) {
        throw error;
      }
      return publicStatus('repair-required', {
        adapterId: target.adapterId,
        installed: true,
        bundledRuntime: true,
        code: error.code && error.code.startsWith('PARAKEET_') ? error.code : 'PARAKEET_ARTIFACT_INVALID',
      });
    }
  }
  const runtimePath = runtimeDir(options.userDataDir, target.adapterId, target.lock.lockDigest);
  const abiScan = findForeignPythonAbiExtensions(runtimePath, { expectedAbiTag: expectedPythonAbi, fsModule });
  if (abiScan.hasMismatch) {
    return publicStatus('repair-required', {
      adapterId: target.adapterId,
      code: 'PARAKEET_ARTIFACT_INVALID',
      installed: true,
      abiMismatch: true,
      expectedPythonAbi,
      foundPythonAbis: abiScan.foundAbis,
      message: buildPythonAbiMismatchMessage({
        addonName: 'Parakeet transcription runtime',
        foundAbis: abiScan.foundAbis,
        expectedAbiTag: expectedPythonAbi,
        repairGuidance: 'Use Repair in Settings to reinstall Parakeet for Python 3.14.',
      }),
    });
  }
  try {
    const runtimeFiles = verifyRuntimeTree(runtimePath, target.lock, fsModule);
    await verifyCatalogGroupsWithMemo([
      [runtimePath, runtimeFiles.map((file) => ({ ...file, path: file.relativePath })), 'PARAKEET_RUNTIME_INVALID'],
      [modelDir(options.userDataDir, target.artifactRevision, target.executionPrecision), target.lock.model.files, 'PARAKEET_ARTIFACT_INVALID'],
      [target.lock.vad && vadDir(options.userDataDir, target.lock.vad.revision),
        target.lock.vad && target.lock.vad.files || [], 'PARAKEET_ARTIFACT_INVALID'],
    ], fsModule, cancelSignal);
    return status;
  } catch (error) {
    if ((cancelSignal && cancelSignal.aborted) || isComputeHashCancellationError(error)) {
      throw error;
    }
    return publicStatus('repair-required', {
      adapterId: target.adapterId, installed: true,
      code: error.code && error.code.startsWith('PARAKEET_') ? error.code : 'PARAKEET_ARTIFACT_INVALID',
    });
  }
}

async function receiveDownload({
  file,
  stagingRoot,
  downloader,
  cancelSignal,
  fsModule,
  onProgress,
}) {
  if (!file.urls.every((url) => isAllowedDownloadUrl(url))) {
    throw fail('PARAKEET_ARTIFACT_INVALID', 'Parakeet download URL is not on the allowlist.', 'redirect');
  }
  const destination = path.join(stagingRoot, ...file.relativePath.split('/'));
  fsModule.mkdirSync(path.dirname(destination), { recursive: true });
  const partial = `${destination}.partial`;
  const result = await downloadFromSources(downloader, {
    urls: file.urls,
    destinationPath: partial,
    expectedSizeBytes: file.sizeBytes,
    expectedSha256: file.sha256,
    cancelSignal,
    onProgress,
  });
  throwIfCanceled(cancelSignal);
  if (result && result.finalUrl && !isAllowedDownloadUrl(result.finalUrl)) {
    throw fail('PARAKEET_ARTIFACT_INVALID', 'Parakeet download was redirected off the allowlist.', 'redirect');
  }
  if (!fsModule.existsSync(partial)) {
    throw fail('PARAKEET_ARTIFACT_INVALID', 'Parakeet download did not produce a file.', 'truncated');
  }
  const stat = fsModule.statSync(partial);
  if (stat.size !== Number(file.sizeBytes)) {
    throw fail('PARAKEET_ARTIFACT_INVALID', 'Parakeet download was truncated.', 'truncated');
  }
  // downloadFile reports the pin it fully hashed; any other downloader result
  // (or none) gets the full hash here.
  const actual = downloadResultVerifiedSha256(result, file.sha256)
    ? file.sha256
    : await hashFileSha256(partial, fsModule, cancelSignal);
  if (actual !== file.sha256) {
    throw fail('PARAKEET_ARTIFACT_INVALID', 'Parakeet download checksum does not match the pinned lock.', 'checksum');
  }
  fsModule.renameSync(partial, destination);
  return destination;
}

// Put an already installed file into staging when it still matches the pinned hash, so Repair
// downloads only what changed. Returns false when the file must be downloaded.
async function reuseInstalledFile({ file, installedRoot, stagingRoot, fsModule, cancelSignal }) {
  if (!installedRoot) {
    return false;
  }
  const source = path.join(installedRoot, ...file.relativePath.split('/').slice(1));
  const destination = path.join(stagingRoot, ...file.relativePath.split('/'));
  try {
    const stat = fsModule.lstatSync(source);
    if (!stat.isFile() || stat.size !== Number(file.sizeBytes)
      || await hashFileSha256(source, fsModule, cancelSignal) !== file.sha256) {
      return false;
    }
    fsModule.mkdirSync(path.dirname(destination), { recursive: true });
    // A hard link needs no extra space, and promotion only renames or unlinks these paths.
    fsModule.linkSync(source, destination);
    return true;
  } catch (error) {
    throwIfCanceled(cancelSignal);
    return false;
  }
}

const TRANSIENT_RENAME_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const RENAME_ATTEMPTS = 10;
const RENAME_RETRY_DELAY_MS = 100;

// On Windows, antivirus or an indexer can briefly hold a file in a new tree, and one failed rename
// would discard the whole download. Waits synchronously because cancellation must not interleave.
function renameWithRetry(from, to, fsModule) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fsModule.renameSync(from, to);
      return;
    } catch (error) {
      if (!TRANSIENT_RENAME_CODES.has(error && error.code) || attempt >= RENAME_ATTEMPTS) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_DELAY_MS);
    }
  }
}

function stagePromotion(stagingPath, destination, fsModule) {
  const previous = `${destination}.previous`;
  if (fsModule.existsSync(previous)) {
    removeTree(previous, fsModule);
  }
  const hadDestination = fsModule.existsSync(destination);
  if (hadDestination) {
    renameWithRetry(destination, previous, fsModule);
  }
  try {
    fsModule.mkdirSync(path.dirname(destination), { recursive: true });
    renameWithRetry(stagingPath, destination, fsModule);
  } catch (error) {
    if (hadDestination && fsModule.existsSync(previous) && !fsModule.existsSync(destination)) {
      renameWithRetry(previous, destination, fsModule);
    }
    throw error;
  }
  return { destination, previous, hadDestination };
}

function commitPromotions(promoted, fsModule) {
  for (const item of promoted) {
    if (item.hadDestination && fsModule.existsSync(item.previous)) {
      removeTree(item.previous, fsModule);
    }
  }
}

const RUNTIME_GENERATION_NAME = /^[a-f0-9]{64}(\.previous)?$/;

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

function unlinkReparsePoint(target, fsModule) {
  if (typeof fsModule.unlinkSync === 'function') {
    try {
      fsModule.unlinkSync(target);
      return;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return;
      }
    }
  }
  if (typeof fsModule.rmdirSync === 'function') {
    try {
      fsModule.rmdirSync(target);
      return;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return;
      }
    }
  }
  if (typeof fsModule.rmSync === 'function') {
    fsModule.rmSync(target, { recursive: false, force: true });
  }
}

function isDirectRealChild(candidate, parent, fsModule) {
  let realParent;
  let realCandidate;
  try {
    realParent = resolveExistingRealPath(parent, fsModule);
    realCandidate = resolveExistingRealPath(candidate, fsModule);
  } catch (error) {
    return false;
  }
  if (!realParent || !realCandidate) {
    return false;
  }
  const relative = path.relative(realParent, realCandidate);
  return Boolean(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
    && !relative.includes(path.sep);
}

// Delete a runtime generation only when its physical path is a real directory
// inside the user-data tree. Junctions and symlinks are unlinked in place so
// an adapter-root or ancestor link cannot prune an outside tree.
function removeRuntimeTree(candidate, userDataDir, fsModule) {
  if (!candidate || typeof fsModule.existsSync !== 'function' || !fsModule.existsSync(candidate)) {
    return;
  }
  if (isReparsePoint(candidate, fsModule)) {
    if (pathIsInside(path.dirname(candidate), userDataDir, fsModule)) {
      unlinkReparsePoint(candidate, fsModule);
    }
    return;
  }
  if (!pathIsInside(candidate, userDataDir, fsModule) || !isDirectRealChild(candidate, path.dirname(candidate), fsModule)) {
    return;
  }
  removeTree(candidate, fsModule);
}

// Older lock digests are unreachable after an app update; drop them so a
// superseded (possibly vulnerable) wheel closure does not linger on disk.
function pruneObsoleteRuntimeGenerations(userDataDir, adapterId, keepDigest, fsModule) {
  const adapterRoot = path.dirname(runtimeDir(userDataDir, adapterId, keepDigest || 'none'));
  if (isReparsePoint(adapterRoot, fsModule)) {
    if (pathIsInside(path.dirname(adapterRoot), userDataDir, fsModule)) {
      try {
        unlinkReparsePoint(adapterRoot, fsModule);
      } catch (error) {
        // Best effort: a locked junction is retried on the next setup or removal.
      }
    }
    return;
  }
  if (!pathIsInside(adapterRoot, userDataDir, fsModule)) {
    return;
  }
  let names;
  try {
    names = fsModule.readdirSync(adapterRoot);
  } catch (error) {
    return;
  }
  for (const name of names) {
    if (!RUNTIME_GENERATION_NAME.test(name) || name === keepDigest || name === `${keepDigest}.previous`) {
      continue;
    }
    try {
      removeRuntimeTree(path.join(adapterRoot, name), userDataDir, fsModule);
    } catch (error) {
      // Best effort: a locked obsolete tree is retried on the next setup or removal.
    }
  }
}

function rollbackPromotions(promoted, fsModule) {
  for (const item of [...promoted].reverse()) {
    if (fsModule.existsSync(item.destination)) {
      removeTree(item.destination, fsModule);
    }
    if (item.hadDestination && fsModule.existsSync(item.previous) && !fsModule.existsSync(item.destination)) {
      renameWithRetry(item.previous, item.destination, fsModule);
    }
  }
}

async function probeDeviceEvidence({
  runtimeDir: runtimeTarget,
  expectedDevice,
  adapterId = null,
  probeDevice,
  cancelSignal = null,
  isQuitCommitted = () => false,
  operation = 'setup',
}) {
  throwIfCanceled(cancelSignal);
  throwIfQuitCommitted(isQuitCommitted, operation);
  let probed = null;
  if (typeof probeDevice === 'function') {
    try {
      probed = await probeDevice({ runtimeDir: runtimeTarget, expectedDevice, adapterId, cancelSignal });
    } catch (error) {
      probed = null;
    }
  }
  throwIfCanceled(cancelSignal);
  throwIfQuitCommitted(isQuitCommitted, operation);
  const reported = probed && typeof probed.device === 'string' ? probed.device : 'cpu';
  const available = Boolean(
    probed
    && probed.deviceAvailable === true
    && reported === expectedDevice
    && (expectedDevice === 'cpu' || reported !== 'cpu')
  );
  return {
    device: reported,
    deviceAvailable: available,
  };
}

function writeDeviceRecordAtomically(deviceRecordFile, payload, fsModule) {
  const dir = path.dirname(deviceRecordFile);
  fsModule.mkdirSync(dir, { recursive: true });
  const tempPath = `${deviceRecordFile}.tmp-${process.pid}-${Date.now()}`;
  try {
    fsModule.writeFileSync(tempPath, JSON.stringify(payload));
    fsModule.renameSync(tempPath, deviceRecordFile);
  } catch (error) {
    try {
      if (fsModule.existsSync(tempPath) && fsModule.rmSync) {
        fsModule.rmSync(tempPath, { force: true });
      }
    } catch (_cleanupError) {
      // ignore cleanup error
    }
    throw error;
  }
}

async function recordDeviceEvidence({
  runtimeDir: runtimeDestination,
  expectedDevice,
  adapterId = null,
  probeDevice,
  fsModule,
  cancelSignal = null,
  isQuitCommitted = () => false,
  operation = 'setup',
}) {
  const evidence = await probeDeviceEvidence({
    runtimeDir: runtimeDestination,
    expectedDevice,
    adapterId,
    probeDevice,
    cancelSignal,
    isQuitCommitted,
    operation,
  });
  fsModule.writeFileSync(path.join(runtimeDestination, DEVICE_RECORD), JSON.stringify(evidence));
}

async function setupParakeet({
  userDataDir,
  operationId,
  operation = 'install',
  platform = process.platform,
  arch = process.arch,
  osRelease = '',
  fsModule = fs,
  downloader,
  materializeRuntime = null,
  probeDevice = null,
  checkDeviceEligibility = null,
  cancelSignal = null,
  emitProgress = () => {},
  lock = null,
  adapterId = null,
  device = null,
  gpuAvailable = undefined,
  preferCpu = false,
  expectedPythonVersion = null,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
  packaged = false,
  isQuitCommitted = () => false,
  runValidationAndPromotion = ({ action }) => action(),
} = {}) {
  if (operation !== 'install' && operation !== 'repair') {
    throw fail('PARAKEET_SELECTION_UNAVAILABLE', 'Parakeet setup operation must be install or repair.');
  }
  if (typeof downloader !== 'function') {
    throw fail('PARAKEET_NOT_INSTALLED', 'Parakeet setup requires an explicit downloader.');
  }
  const target = resolveTarget({
    userDataDir, platform, arch, osRelease, fsModule, lock, adapterId, device, gpuAvailable, preferCpu,
    expectedPythonVersion, distributionMode, resourcesPath, packaged,
  });
  if (!target.ok) {
    throw fail(target.code || 'PARAKEET_SELECTION_UNAVAILABLE', target.message);
  }
  if (device && String(device).trim().toLowerCase() === 'cuda' && target.device !== 'cuda') {
    throw fail(
      'PARAKEET_SELECTION_UNAVAILABLE',
      `Parakeet CUDA setup is not supported on ${platform} ${arch}.`,
    );
  }
  const storeMode = isStoreDistribution(distributionMode);
  const bundled = resolveBundledRuntime({
    distributionMode, adapterId: target.adapterId, lockDigest: target.lock.lockDigest, resourcesPath, packaged, fsModule,
  });
  const expectedPythonAbi = pythonVersionToAbiTag(
    expectedPythonVersion || (target.lock && target.lock.python) || SUPPORTED_PYTHON_VERSION,
  );
  const stage = stagingDir(userDataDir, operationId);
  const records = componentRecords(target.lock);
  const modelDestination = modelDir(userDataDir, target.artifactRevision, target.executionPrecision);
  const runtimeDestination = runtimeDir(userDataDir, target.adapterId, target.lock.lockDigest);
  const vadDestination = records.vad.length ? vadDir(userDataDir, target.lock.vad.revision) : null;
  const expectedDevice = target.device;
  const assertSetupMayProceed = () => {
    throwIfCanceled(cancelSignal);
    if (isQuitCommitted()) {
      throw fail('QUIT_IN_PROGRESS', 'Parakeet setup was skipped because the app is quitting.');
    }
  };
  assertSetupMayProceed();
  let bundledCheck = null;
  if (bundled) {
    bundledCheck = verifyBundledRuntime(bundled, { expectedPythonAbi, fsModule });
  }
  if (expectedDevice === 'cuda') {
    if (gpuAvailable === false) {
      throw deviceUnavailableError(expectedDevice, 'no_gpu');
    }
    if (typeof checkDeviceEligibility === 'function') {
      emitProgress({
        operationId,
        phase: 'checking-device',
        downloadedBytes: 0,
        totalBytes: 0,
      });
      await checkDeviceEligibility({
        adapterId: target.adapterId,
        device: expectedDevice,
        platform,
        arch,
        distributionMode,
        cancelSignal,
      });
      assertSetupMayProceed();
    }
  }
  if (!bundled) {
    assertWindowsRuntimePathLength(runtimeDestination, target.lock, { platform });
  }
  const requiredDiskBytes = estimateParakeetRequiredDiskBytes(target.lock, {
    allowsRuntimeCodeDownload: !bundled,
  });
  assertEnoughDiskSpace({
    targetPath: userDataDir,
    requiredBytes: requiredDiskBytes,
    label: 'the Parakeet download and setup',
    code: 'INSUFFICIENT_DISK_SPACE',
    fsModule,
  });
  try {
    removeTree(stage, fsModule);
    fsModule.mkdirSync(stage, { recursive: true });
    const fullPlan = downloadPlan(target.lock, { allowsRuntimeCodeDownload: !bundled });
    const installedRoots = { model: modelDestination, vad: vadDestination };
    const plan = [];
    for (const file of fullPlan) {
      assertSetupMayProceed();
      if (!await reuseInstalledFile({
        file, installedRoot: installedRoots[file.kind], stagingRoot: stage, fsModule, cancelSignal,
      })) {
        plan.push(file);
      }
    }
    if (storeMode && plan.some((f) => f.kind === 'wheel')) {
      throw createStoreRuntimeDownloadDisabledError(
        'Parakeet runtime wheel downloads are disabled in Store builds.',
      );
    }
    let completed = 0;
    let highestEmittedBytes = 0;
    const total = plan.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0);
    const speedTracker = createTransferSpeedTracker();
    const resolveAggregateTransferStats = (downloadedBytes, progress = null) => {
      const tracked = speedTracker.update(downloadedBytes, total);
      const speedBytesPerSec = Number.isFinite(progress?.speedBytesPerSec) && progress.speedBytesPerSec > 0
        ? Math.round(progress.speedBytesPerSec)
        : tracked.speedBytesPerSec;
      let etaSeconds = tracked.etaSeconds;
      if (speedBytesPerSec && total > 0) {
        const remaining = Math.max(0, total - downloadedBytes);
        etaSeconds = remaining === 0 ? 0 : Math.max(1, Math.ceil(remaining / speedBytesPerSec));
      } else if (Number.isFinite(progress?.etaSeconds) && progress.etaSeconds >= 0) {
        etaSeconds = Math.round(progress.etaSeconds);
      }
      return {
        ...(speedBytesPerSec != null ? { speedBytesPerSec } : {}),
        ...(etaSeconds != null ? { etaSeconds } : {}),
      };
    };
    for (const file of plan) {
      assertSetupMayProceed();
      emitProgress({
        operationId,
        phase: 'downloading',
        downloadedBytes: highestEmittedBytes,
        totalBytes: total,
      });
      const expectedFileBytes = Math.max(0, Number(file.sizeBytes) || 0);
      await receiveDownload({
        file,
        stagingRoot: stage,
        downloader,
        cancelSignal,
        fsModule,
        onProgress: (progress) => {
          if (cancelSignal && cancelSignal.aborted) {
            return;
          }
          const rawDownloaded = Math.max(0, Math.floor(Number(progress && progress.downloaded) || 0));
          const fileDownloaded = expectedFileBytes > 0
            ? Math.min(rawDownloaded, expectedFileBytes)
            : rawDownloaded;
          const nextDownloaded = Math.min(completed + fileDownloaded, total);
          if (nextDownloaded > highestEmittedBytes) {
            highestEmittedBytes = nextDownloaded;
            emitProgress({
              operationId,
              phase: 'downloading',
              downloadedBytes: highestEmittedBytes,
              totalBytes: total,
              ...resolveAggregateTransferStats(highestEmittedBytes, progress),
            });
          }
        },
      });
      assertSetupMayProceed();
      completed += Number(file.sizeBytes) || 0;
      const completedClamped = Math.min(completed, total);
      if (completedClamped > highestEmittedBytes) {
        highestEmittedBytes = completedClamped;
        emitProgress({
          operationId,
          phase: 'downloading',
          downloadedBytes: highestEmittedBytes,
          totalBytes: total,
          ...resolveAggregateTransferStats(highestEmittedBytes),
        });
      }
    }
    assertSetupMayProceed();
    emitProgress({
      operationId,
      phase: 'verifying',
      downloadedBytes: total,
      totalBytes: total,
    });
    const modelStage = path.join(stage, 'model');
    const vadStage = path.join(stage, 'vad');
    let runtimeStage = null;
    if (!bundled) {
      runtimeStage = path.join(stage, 'runtime');
      fsModule.mkdirSync(runtimeStage, { recursive: true });
      if (typeof materializeRuntime === 'function') {
        await materializeRuntime({
          stagingRoot: stage,
          runtimeDir: runtimeStage,
          lock: target.lock,
          fsModule,
          cancelSignal,
        });
      }
      assertSetupMayProceed();
      verifyRuntimeTree(runtimeStage, target.lock, fsModule);
      await verifyRuntimeHashes(runtimeStage, target.lock, fsModule, cancelSignal);
      assertSetupMayProceed();
      writeInstallRecord(runtimeStage, records.runtime.map((file) => file.path), fsModule);
    }
    writeInstallRecord(modelStage, records.model.map((file) => file.path), fsModule);
    if (records.vad.length) {
      writeInstallRecord(vadStage, records.vad.map((file) => file.path), fsModule);
    }
    assertSetupMayProceed();

    return await runValidationAndPromotion({
      cancelSignal,
      onWaiting: () => emitProgress({
        operationId,
        phase: 'waiting-for-validation',
        downloadedBytes: total,
        totalBytes: total,
      }),
      action: async () => {
        assertSetupMayProceed();
        if (typeof probeDevice !== 'function') {
          throw deviceUnavailableError(expectedDevice, 'device');
        }
        emitProgress({
          operationId,
          phase: 'validating',
          downloadedBytes: total,
          totalBytes: total,
        });
        if (bundled) {
          const deviceEvidence = await probeDeviceEvidence({
            runtimeDir: bundledCheck.runtimeDir,
            expectedDevice,
            adapterId: target.adapterId,
            probeDevice,
            cancelSignal,
            isQuitCommitted,
            operation: 'setup',
          });
          assertSetupMayProceed();
          if (!hasPositiveDeviceEvidence(deviceEvidence, expectedDevice)) {
            throw deviceUnavailableError(expectedDevice, 'device');
          }

          // Keep this check adjacent to the synchronous renames: cancellation or
          // quit can wait during probing, but may not promote a stale operation.
          assertSetupMayProceed();
          const promoted = [];
          try {
            promoted.push(stagePromotion(modelStage, modelDestination, fsModule));
            if (vadDestination) {
              promoted.push(stagePromotion(vadStage, vadDestination, fsModule));
            }
          } catch (error) {
            rollbackPromotions(promoted, fsModule);
            throw error;
          }
          commitPromotions(promoted, fsModule);
          writeDeviceRecordAtomically(storeDeviceRecordPath(userDataDir, target.adapterId), deviceEvidence, fsModule);
          if (bundled.kind === 'base') {
            // A runtime this adapter downloaded before it shipped bundled is now unused.
            pruneObsoleteRuntimeGenerations(userDataDir, target.adapterId, null, fsModule);
          }
          cleanupLegacyV2Models(userDataDir, fsModule, { preserveModelDir: modelDestination });
          removeSupersededOnnxModel(userDataDir, target, fsModule);
          invalidateStatusCache();
          return getStatus({
            userDataDir,
            platform,
            arch,
            osRelease,
            fsModule,
            lock: target.lock,
            adapterId: target.adapterId,
            device: target.device,
            expectedPythonVersion,
            distributionMode,
            resourcesPath,
          });
        }

        await recordDeviceEvidence({
          runtimeDir: runtimeStage,
          expectedDevice,
          adapterId: target.adapterId,
          probeDevice,
          fsModule,
          cancelSignal,
          isQuitCommitted,
          operation: 'setup',
        });
        assertSetupMayProceed();
        const deviceEvidence = readJson(path.join(runtimeStage, DEVICE_RECORD), fsModule);
        if (!hasPositiveDeviceEvidence(deviceEvidence, expectedDevice)) {
          throw deviceUnavailableError(expectedDevice, 'device');
        }

        // Keep this check adjacent to the synchronous renames: cancellation or
        // quit can wait during probing, but may not promote a stale operation.
        assertSetupMayProceed();
        const promoted = [];
        try {
          promoted.push(stagePromotion(modelStage, modelDestination, fsModule));
          if (vadDestination) {
            promoted.push(stagePromotion(vadStage, vadDestination, fsModule));
          }
          promoted.push(stagePromotion(runtimeStage, runtimeDestination, fsModule));
        } catch (error) {
          rollbackPromotions(promoted, fsModule);
          throw error;
        }
        commitPromotions(promoted, fsModule);
        pruneObsoleteRuntimeGenerations(userDataDir, target.adapterId, target.lock.lockDigest, fsModule);
        cleanupLegacyV2Models(userDataDir, fsModule, { preserveModelDir: modelDestination });
        removeSupersededOnnxModel(userDataDir, target, fsModule);
        invalidateStatusCache();
        return getStatus({
          userDataDir,
          platform,
          arch,
          osRelease,
          fsModule,
          lock: target.lock,
          adapterId: target.adapterId,
          device: target.device,
          expectedPythonVersion,
          distributionMode,
          resourcesPath,
        });
      },
    });
  } catch (error) {
    removeTree(stage, fsModule);
    throw error;
  } finally {
    removeTree(stage, fsModule);
    invalidateStatusCache();
  }
}

async function validateParakeet({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  osRelease = '',
  fsModule = fs,
  probeDevice = null,
  lock = null,
  adapterId = null,
  device = null,
  gpuAvailable = undefined,
  preferCpu = false,
  expectedPythonVersion = null,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
  packaged = false,
  cancelSignal = null,
  isQuitCommitted = () => false,
} = {}) {
  const assertValidationMayProceed = () => {
    throwIfCanceled(cancelSignal);
    throwIfQuitCommitted(isQuitCommitted, 'validation');
  };
  assertValidationMayProceed();
  const target = resolveTarget({
    userDataDir, platform, arch, osRelease, fsModule, lock, adapterId, device, gpuAvailable, preferCpu,
    expectedPythonVersion, distributionMode, resourcesPath, packaged,
  });
  if (!target.ok) {
    throw fail(target.code || 'PARAKEET_SELECTION_UNAVAILABLE', target.message);
  }
  if (device && String(device).trim().toLowerCase() === 'cuda' && target.device !== 'cuda') {
    throw fail(
      'PARAKEET_SELECTION_UNAVAILABLE',
      `Parakeet CUDA setup is not supported on ${platform} ${arch}.`,
    );
  }
  const bundled = resolveBundledRuntime({
    distributionMode, adapterId: target.adapterId, lockDigest: target.lock.lockDigest, resourcesPath, packaged, fsModule,
  });
  const expectedPythonAbi = pythonVersionToAbiTag(
    expectedPythonVersion || (target.lock && target.lock.python) || SUPPORTED_PYTHON_VERSION,
  );
  const records = componentRecords(target.lock);
  const modelPath = modelDir(userDataDir, target.artifactRevision, target.executionPrecision);
  const vadPath = records.vad.length ? vadDir(userDataDir, target.lock.vad.revision) : null;
  assertValidationMayProceed();

  let runtimeTargetPath;
  if (bundled) {
    const bundledCheck = verifyBundledRuntime(bundled, { expectedPythonAbi, fsModule });
    runtimeTargetPath = bundledCheck.runtimeDir;
  } else {
    runtimeTargetPath = runtimeDir(userDataDir, target.adapterId, target.lock.lockDigest);
    await verifyRuntimeHashes(runtimeTargetPath, target.lock, fsModule, cancelSignal);
  }
  assertValidationMayProceed();
  for (const group of [
    [modelPath, target.lock.model && target.lock.model.files],
    [vadPath, target.lock.vad && target.lock.vad.files],
  ]) {
    const [root, files] = group;
    for (const file of files || []) {
      assertValidationMayProceed();
      const filePath = path.join(root, ...String(file.path).split('/'));
      if (bundled && !fsModule.existsSync(filePath)) {
        throw fail('PARAKEET_ARTIFACT_INVALID', 'Parakeet model file is missing.', 'missing');
      }
      const actual = await hashFileSha256(filePath, fsModule, cancelSignal);
      assertValidationMayProceed();
      if (actual !== file.sha256) {
        throw fail('PARAKEET_ARTIFACT_INVALID', 'Parakeet model file hash does not match the pinned lock.', 'checksum');
      }
    }
  }
  const expectedDevice = target.device;
  if (typeof probeDevice !== 'function') {
    throw deviceUnavailableError(expectedDevice, 'device');
  }
  assertValidationMayProceed();
  if (bundled) {
    const deviceRecord = await probeDeviceEvidence({
      runtimeDir: runtimeTargetPath,
      expectedDevice,
      adapterId: target.adapterId,
      probeDevice,
      cancelSignal,
      isQuitCommitted,
      operation: 'validation',
    });
    assertValidationMayProceed();
    writeDeviceRecordAtomically(storeDeviceRecordPath(userDataDir, target.adapterId), deviceRecord, fsModule);
    invalidateStatusCache();
    if (!hasPositiveDeviceEvidence(deviceRecord, expectedDevice)) {
      throw deviceUnavailableError(expectedDevice, 'device');
    }
    return getStatus({
      userDataDir,
      platform,
      arch,
      osRelease,
      fsModule,
      lock: target.lock,
      adapterId: target.adapterId,
      device: target.device,
      expectedPythonVersion,
      distributionMode,
      resourcesPath,
    });
  }

  await recordDeviceEvidence({
    runtimeDir: runtimeTargetPath,
    expectedDevice,
    adapterId: target.adapterId,
    probeDevice,
    fsModule,
    cancelSignal,
    isQuitCommitted,
    operation: 'validation',
  });
  invalidateStatusCache();
  assertValidationMayProceed();
  const deviceRecord = readJson(path.join(runtimeTargetPath, DEVICE_RECORD), fsModule);
  if (!hasPositiveDeviceEvidence(deviceRecord, expectedDevice)) {
    throw deviceUnavailableError(expectedDevice, 'device');
  }
  return getStatus({
    userDataDir,
    platform,
    arch,
    osRelease,
    fsModule,
    lock: target.lock,
    adapterId: target.adapterId,
    device: target.device,
    expectedPythonVersion,
    distributionMode,
    resourcesPath,
  });
}

let mutationReserved = false;

function defaultReserveMutation() {
  if (mutationReserved) {
    throw fail('PARAKEET_SETUP_BUSY', 'Parakeet files are already being changed.');
  }
  mutationReserved = true;
  return () => {
    mutationReserved = false;
  };
}

async function removeParakeet({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  osRelease = '',
  fsModule = fs,
  hasPendingWork = () => false,
  reserveMutation = defaultReserveMutation,
  lock = null,
  adapterId = null,
  device = null,
  gpuAvailable = undefined,
  preferCpu = false,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
  packaged = false,
} = {}) {
  if (hasPendingWork()) {
    throw fail('PARAKEET_SETUP_BUSY', 'Wait for transcription or setup work to finish before removing Parakeet.');
  }
  const release = reserveMutation();
  invalidateStatusCache();
  try {
    const target = resolveTarget({
      userDataDir, platform, arch, osRelease, fsModule, lock, adapterId, device, gpuAvailable, preferCpu, distributionMode,
      resourcesPath, packaged,
    });
    if (!target.ok) {
      throw fail(target.code || 'PARAKEET_SELECTION_UNAVAILABLE', target.message);
    }
    const storeMode = isStoreDistribution(distributionMode);
    const bundled = resolveBundledRuntime({
      distributionMode, adapterId: target.adapterId, lockDigest: target.lock.lockDigest, resourcesPath, packaged, fsModule,
    });
    removeTree(modelDir(userDataDir, target.artifactRevision, target.executionPrecision), fsModule);
    cleanupLegacyV2Models(userDataDir, fsModule);
    removeSupersededOnnxModel(userDataDir, target, fsModule);
    if (bundled) {
      const deviceFile = storeDeviceRecordPath(userDataDir, target.adapterId);
      if (pathIsInside(deviceFile, userDataDir, fsModule) && fsModule.existsSync(deviceFile) && fsModule.rmSync) {
        fsModule.rmSync(deviceFile, { force: true });
      }
      const deviceAdapterDir = path.dirname(deviceFile);
      if (pathIsInside(deviceAdapterDir, userDataDir, fsModule) && fsModule.existsSync(deviceAdapterDir)) {
        try {
          const entries = (fsModule.readdirSync || fs.readdirSync)(deviceAdapterDir);
          if (entries.length === 0 && fsModule.rmdirSync) {
            fsModule.rmdirSync(deviceAdapterDir);
          }
        } catch (_error) {
          // Ignore unreadable or non-empty directory.
        }
      }
      if (bundled.kind === 'base') {
        // A runtime downloaded before this adapter shipped bundled.
        removeRuntimeTree(runtimeDir(userDataDir, target.adapterId, target.lock.lockDigest), userDataDir, fsModule);
        pruneObsoleteRuntimeGenerations(userDataDir, target.adapterId, null, fsModule);
      }
    } else {
      removeRuntimeTree(runtimeDir(userDataDir, target.adapterId, target.lock.lockDigest), userDataDir, fsModule);
      pruneObsoleteRuntimeGenerations(userDataDir, target.adapterId, null, fsModule);
    }
    if (target.lock.vad && target.lock.vad.revision) {
      const siblingAdapters = catalog.resolveAdaptersForTarget({ platform, arch, osRelease });
      const siblingUsesVad = siblingAdapters.some((candidate) => {
        if (!candidate || candidate.adapterId === target.adapterId) {
          return false;
        }
        try {
          const siblingSpec = catalog.getAdapterSpec(candidate.adapterId);
          if (!siblingSpec.lock || !siblingSpec.lock.vad || siblingSpec.lock.vad.revision !== target.lock.vad.revision) {
            return false;
          }
          const siblingModel = modelDir(userDataDir, siblingSpec.artifactRevision, siblingSpec.executionPrecision);
          const siblingRuntime = runtimeDir(userDataDir, siblingSpec.adapterId, siblingSpec.lock.lockDigest);
          return fsModule.existsSync(siblingModel) || (!storeMode && fsModule.existsSync(siblingRuntime));
        } catch (_error) {
          return false;
        }
      });
      if (!siblingUsesVad) {
        removeTree(vadDir(userDataDir, target.lock.vad.revision), fsModule);
      }
    }
    return publicStatus('not-installed', {
      adapterId: target.adapterId,
      removed: true,
      ...(bundled ? { bundledRuntime: true } : {}),
    });
  } finally {
    invalidateStatusCache();
    release();
  }
}

module.exports = {
  assertParakeetWheelDownloadAllowed,
  cleanupLegacyV2Models,
  downloadPlan,
  downloadTotalBytes,
  estimateParakeetRequiredDiskBytes,
  getComputeStatus,
  getStatus,
  inspectLegacyV2Models,
  invalidateStatusCache,
  modelDir,
  removeParakeet,
  resolveBundledRuntime,
  resolveDefaultParakeetAdapterId,
  resolveEffectiveRuntimeDir,
  storeDeviceRecordPath,
  vadDir,
  runtimeDir,
  setupParakeet,
  stagingDir,
  validateParakeet,
};
