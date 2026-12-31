'use strict';

const fs = require('fs');
const path = require('path');

const catalog = require('./transcription-engine-catalog');
const {
  STORE_RUNTIME_DOWNLOAD_DISABLED,
  createStoreRuntimeDownloadDisabledError,
} = require('./distribution-mode');
const {
  hashFileSha256,
  verifyRuntimeHashes,
  verifyRuntimeTree,
} = require('./parakeet-runtime');
const {
  assertEnoughDiskSpace,
  downloadResultVerifiedSha256,
  isAllowedDownloadUrl,
} = require('../ai-addon/download-helpers');
const { describeDownload } = require('../ai-addon/download-facts');
const { createResumeReport, forgetParts, getSavedBytes } = require('../ai-addon/download-parts');
const { downloadFromSources } = require('../ai-addon/model-mirrors');
const { createTransferSpeedTracker } = require('../ai-addon/progress-events');
const {
  resolveExistingRealPath,
} = require('../main-process/path-safety-helpers');
const { renameWithRetry, renameWithRetrySync } = require('../main-process/rename-retry');
const {
  SUPPORTED_PYTHON_VERSION,
  pythonVersionToAbiTag,
} = require('../main-process/python-abi-helpers');
const {
  DEVICE_RECORD,
  fail,
  modelDir,
  parakeetModelsRoot,
  runtimeDir,
  vadDir,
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
  estimateParakeetRequiredDiskBytes,
  readJson,
  componentRecords,
  hasPositiveDeviceEvidence,
  deviceUnavailableError,
  writeInstallRecord,
  pathIsInside,
  isReparsePoint,
} = require('./parakeet/target');
const {
  resolveTarget,
  publicStatus,
  inspectLegacyV2Models,
  supersededOnnxModelDir,
  invalidateStatusCache,
  getStatus,
  resolveDefaultParakeetAdapterId,
} = require('./parakeet/status');
const { getComputeStatus } = require('./parakeet/catalog-verify');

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
      `Parakeet GPU runtime path exceeds Windows path length limits (${worst.fullLength} > ${worst.limit} chars for ${path.basename(worst.relPath)}). Use a shorter user-data directory.`,
    );
  }
}

/** What is installed decides the result of a set-up. A leftover goes at the next set-up or start. */
function removeStageBestEffort(stage, fsModule) {
  try {
    removeTree(stage, fsModule);
  } catch (error) {
    console.warn('Could not remove the Parakeet set-up folder:', error?.message || error);
  }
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

async function receiveDownload({
  userDataDir,
  onStartedAgain,
  file,
  stagingRoot,
  unreachableSources,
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
    userDataDir,
    onStartedAgain,
    urls: file.urls,
    unreachableSources,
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
  await renameWithRetry(partial, destination, fsModule, cancelSignal);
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

function stagePromotion(stagingPath, destination, fsModule) {
  const previous = `${destination}.previous`;
  if (fsModule.existsSync(destination)) {
    removeTree(previous, fsModule);
    renameWithRetrySync(destination, previous, fsModule);
  }
  // Without a destination, an interrupted set-up may have left the only copy here.
  const hadDestination = fsModule.existsSync(previous);
  try {
    fsModule.mkdirSync(path.dirname(destination), { recursive: true });
    renameWithRetrySync(stagingPath, destination, fsModule);
  } catch (error) {
    if (hadDestination && fsModule.existsSync(previous) && !fsModule.existsSync(destination)) {
      renameWithRetrySync(previous, destination, fsModule);
    }
    throw error;
  }
  return { destination, previous, hadDestination };
}

function commitPromotions(promoted, fsModule) {
  for (const item of promoted) {
    try {
      if (item.hadDestination) removeTree(item.previous, fsModule);
    } catch (_error) {
      // The new install is in place. The next start removes the older copy.
    }
  }
}

const RUNTIME_GENERATION_NAME = /^[a-f0-9]{64}(\.previous)?$/;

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
      renameWithRetrySync(item.previous, item.destination, fsModule);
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
      // A check that did not finish says nothing about the device, so it must not be recorded.
      if (error && error.reason === 'timeout') throw error;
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

function writeDeviceRecordAtomically(
  deviceRecordFile,
  payload,
  fsModule,
  tempPath = `${deviceRecordFile}.tmp-${process.pid}-${Date.now()}`,
) {
  const dir = path.dirname(deviceRecordFile);
  fsModule.mkdirSync(dir, { recursive: true });
  try {
    fsModule.writeFileSync(tempPath, JSON.stringify(payload));
    renameWithRetrySync(tempPath, deviceRecordFile, fsModule);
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
  // The unfinished file stands beside the runtime: a file more inside it would count as a damaged runtime.
  writeDeviceRecordAtomically(
    path.join(runtimeDestination, DEVICE_RECORD), evidence, fsModule, `${runtimeDestination}.tmp-${DEVICE_RECORD}`,
  );
}

/**
 * Whether `plan` fetches more model or voice detection data than a person said yes to. `accepted` has the
 * bytes of each kind that was shown, from the page. Without a number nothing of that kind was accepted.
 */
function needsDownloadConsent(plan, accepted) {
  return ['model', 'vad'].some((kind) => {
    const files = plan.filter((file) => file.kind === kind);
    const bytes = files.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0);
    return files.length > 0 && !(Number.isSafeInteger(accepted?.[kind]) && bytes <= accepted[kind]);
  });
}

// Downloads into staging every file that no installed copy can supply. Returns the download size.
async function stageParakeetDownloads({
  userDataDir,
  operationId,
  target,
  bundled,
  storeMode,
  asksBeforeModelDownload = false,
  acceptedDownload = null,
  stage,
  modelDestination,
  vadDestination,
  downloader,
  cancelSignal,
  emitProgress: sendProgress,
  assertSetupMayProceed,
  fsModule,
}) {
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
  // Here and not by a status: what the page showed can be old, and only this list says what is fetched.
  if (asksBeforeModelDownload && needsDownloadConsent(plan, acceptedDownload)) {
    const error = fail(
      'PARAKEET_DOWNLOAD_CONSENT_REQUIRED',
      'Parakeet v3 needs to download model or voice detection files again.',
    );
    error.downloadFacts = describeDownload(() => plan, { upperBound: false });
    throw error;
  }
  const resume = createResumeReport({ savedBytes: getSavedBytes({ userDataDir, files: plan, fsModule }), emit: sendProgress });
  const emitProgress = resume.emit;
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
  const unreachableSources = new Set();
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
      userDataDir,
      onStartedAgain: (reason) => {
        highestEmittedBytes = completed;
        resume.onStartedAgain(reason);
      },
      file,
      stagingRoot: stage,
      unreachableSources,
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
  return total;
}

// Unpacks the downloaded runtime in staging and checks it against the lock. Returns its folder.
async function stageParakeetRuntime({
  target,
  records,
  stage,
  materializeRuntime,
  cancelSignal,
  assertSetupMayProceed,
  fsModule,
}) {
  const runtimeStage = path.join(stage, 'runtime');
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
  return runtimeStage;
}

// Probes the device with the shipped runtime, then moves the staged models into place.
async function promoteBundledParakeet({
  userDataDir,
  platform,
  arch,
  osRelease,
  fsModule,
  target,
  expectedPythonVersion,
  distributionMode,
  resourcesPath,
  expectedDevice,
  probeDevice,
  cancelSignal,
  isQuitCommitted,
  assertSetupMayProceed,
  modelStage,
  modelDestination,
  vadStage,
  vadDestination,
  bundled,
  bundledCheck,
}) {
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

// Probes the device with the staged runtime, then moves the staged models and runtime into place.
async function promoteDownloadedParakeet({
  userDataDir,
  platform,
  arch,
  osRelease,
  fsModule,
  target,
  expectedPythonVersion,
  distributionMode,
  resourcesPath,
  expectedDevice,
  probeDevice,
  cancelSignal,
  isQuitCommitted,
  assertSetupMayProceed,
  modelStage,
  modelDestination,
  vadStage,
  vadDestination,
  runtimeStage,
  runtimeDestination,
}) {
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
  acceptedDownload = null,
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
  const downloads = downloadPlan(target.lock, { allowsRuntimeCodeDownload: !bundled });
  const requiredDiskBytes = estimateParakeetRequiredDiskBytes(target.lock, {
    allowsRuntimeCodeDownload: !bundled,
  }) - getSavedBytes({ userDataDir, files: downloads, fsModule });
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
    const total = await stageParakeetDownloads({
      userDataDir, operationId, target, bundled, storeMode, asksBeforeModelDownload: operation === 'repair', acceptedDownload,
      stage, modelDestination, vadDestination,
      downloader, cancelSignal, emitProgress, assertSetupMayProceed, fsModule,
    });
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
      runtimeStage = await stageParakeetRuntime({
        target, records, stage, materializeRuntime, cancelSignal, assertSetupMayProceed, fsModule,
      });
    }
    writeInstallRecord(modelStage, records.model.map((file) => file.path), fsModule);
    if (records.vad.length) {
      writeInstallRecord(vadStage, records.vad.map((file) => file.path), fsModule);
    }
    assertSetupMayProceed();

    const status = await runValidationAndPromotion({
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
        const promotion = {
          userDataDir, platform, arch, osRelease, fsModule, target, expectedPythonVersion, distributionMode, resourcesPath,
          expectedDevice, probeDevice, cancelSignal, isQuitCommitted, assertSetupMayProceed,
          modelStage, modelDestination, vadStage, vadDestination,
        };
        if (bundled) {
          return await promoteBundledParakeet({ ...promotion, bundled, bundledCheck });
        }

        return await promoteDownloadedParakeet({ ...promotion, runtimeStage, runtimeDestination });
      },
    });
    forgetParts({ userDataDir, files: downloads, fsModule });
    return status;
  } catch (error) {
    removeStageBestEffort(stage, fsModule);
    throwIfCanceled(cancelSignal);
    throw error;
  } finally {
    removeStageBestEffort(stage, fsModule);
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
    forgetParts({ userDataDir, files: downloadPlan(target.lock), fsModule });
    const bundled = resolveBundledRuntime({
      distributionMode, adapterId: target.adapterId, lockDigest: target.lock.lockDigest, resourcesPath, packaged, fsModule,
    });
    const removeWithBackup = (dir) => [`${dir}.previous`, dir].forEach((part) => removeTree(part, fsModule));
    removeWithBackup(modelDir(userDataDir, target.artifactRevision, target.executionPrecision));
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
        removeWithBackup(vadDir(userDataDir, target.lock.vad.revision));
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
