'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  ENGINE_QWEN3_ASR,
  QWEN3_ASR_DEFAULT_MODEL_ID,
  QWEN3_ASR_MODELS,
  getQwen3AsrModelSpec,
  isSupersededQwen3AsrRuntimeId,
  listQwen3AsrModelSpecs,
  loadQwen3AsrLock,
  resolveQwen3AsrRuntimeSpec,
} = require('./qwen3-asr-catalog');
const {
  INSTALL_RECORD,
  assertSafePathInsideRoot,
  detectCpuAvx2SupportAsync,
  evaluateQwen3AsrDeviceFit,
  getQwen3AsrModelDir,
  getQwen3AsrModelsRoot,
  getQwen3AsrRuntimeDir,
  getQwen3AsrRuntimeExecutablePath,
  getQwen3AsrRuntimeExtractDir,
  getQwen3AsrRuntimesRoot,
  getQwen3AsrStagingRoot,
  hashFileSha256,
  resolveQwen3AsrDeviceAdmission,
  verifyQwen3AsrModelFiles,
  verifyQwen3AsrRuntimeFiles,
} = require('./qwen3-asr-runtime');
const {
  STORE_RUNTIME_DOWNLOAD_DISABLED,
  normalizeDistributionCapabilities,
} = require('./distribution-mode');
const {
  assertEnoughDiskSpace,
  downloadResultVerifiedSha256,
  isAllowedDownloadUrl,
} = require('../ai-addon/download-helpers');
const {
  downloadFromSources,
  getModelMirror,
  huggingFaceFileUrl,
  modelFileUrls,
} = require('../ai-addon/model-mirrors');
const { describeDownload, withoutSavedBytes } = require('../ai-addon/download-facts');
const { createResumeReport, downloadKept, forgetParts, getSavedBytes } = require('../ai-addon/download-parts');
const { extractRuntimeArchive } = require('../ai-addon/archive-install');
const {
  isPathInsideDirectory,
} = require('../main-process/path-safety-helpers');

const { renameWithRetry } = require('../main-process/rename-retry');
const { directorySizeBytes } = require('./parakeet/target');

const QWEN3_ASR_STORE_DISABLED_REASON = 'Qwen3-ASR runtime downloads are not available in Microsoft Store builds.';

function isRuntimeDownloadDisabled(distributionMode) {
  return !normalizeDistributionCapabilities(distributionMode).allowsRuntimeCodeDownload;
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
    throw fail('AI_ADDON_SETUP_CANCELLED', 'Qwen3-ASR setup was cancelled.', 'canceled');
  }
}

function throwIfQuitCommitted(isQuitCommitted, operation) {
  if (typeof isQuitCommitted === 'function' && isQuitCommitted()) {
    throw fail('QUIT_IN_PROGRESS', `Qwen3-ASR ${operation} was skipped because the app is quitting.`);
  }
}

function emitSafeProgress(onProgress, payload) {
  if (typeof onProgress !== 'function') {
    return;
  }
  try {
    onProgress({
      feature: 'transcription',
      engine: ENGINE_QWEN3_ASR,
      ...payload,
    });
  } catch (_error) {
    // Progress listeners must not abort setup.
  }
}

/**
 * Mirror-first URL resolution for a pinned Qwen3-ASR model file.
 * Skips placeholder mirror entries whose `revision` is not yet pinned.
 */
function resolveModelFileUrls(repository, revision, filePath) {
  const mirror = getModelMirror(repository, revision);
  if (mirror && typeof mirror.revision === 'string' && mirror.revision.trim()) {
    return modelFileUrls(repository, revision, filePath);
  }
  return [huggingFaceFileUrl(repository, revision, filePath)];
}

/**
 * Build the list of pinned downloads for Qwen3-ASR.
 * - With no arguments: returns all pinned model files and all pinned runtime archives
 *   (used by `scripts/check-pinned-downloads.js`).
 * - With `modelId` / `runtimeSpec` (or target options): returns only the files for that install.
 */
function downloadPlan({
  modelId = null,
  runtimeSpec = null,
  platform = null,
  arch = null,
  device = null,
  cpuSupportsAvx2 = false,
  includeRuntime = true,
} = {}) {
  const lock = loadQwen3AsrLock();
  const entries = [];

  const models = modelId
    ? [getQwen3AsrModelSpec(modelId)].filter(Boolean)
    : listQwen3AsrModelSpecs();

  for (const model of models) {
    for (const file of model.files) {
      entries.push({
        kind: 'model',
        modelId: model.id,
        repository: model.repository,
        revision: model.revision,
        license: model.license,
        relativePath: file.path,
        urls: resolveModelFileUrls(model.repository, model.revision, file.path),
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
      });
    }
  }

  if (includeRuntime !== false) {
    let runtimes = [];
    if (runtimeSpec) {
      runtimes = [runtimeSpec];
    } else if (platform && arch) {
      const resolved = resolveQwen3AsrRuntimeSpec({ platform, arch, device, cpuSupportsAvx2 });
      if (resolved.ok) {
        runtimes = [resolved.runtime];
      }
    } else if (!modelId) {
      runtimes = Object.values(lock.runtimes);
    }

    for (const runtime of runtimes) {
      entries.push({
        kind: 'runtime',
        runtimeId: runtime.id,
        fileName: runtime.fileName,
        archiveType: runtime.archiveType,
        repository: lock.runtimeProject,
        version: lock.runtimeVersion,
        license: runtime.license,
        relativePath: `archive/${runtime.fileName}`,
        urls: [runtime.url],
        sha256: runtime.sha256,
        sizeBytes: runtime.sizeBytes,
      });
    }
  }

  return entries;
}

/** What the page says about this download before it starts. A model or an engine that is valid is not downloaded again. */
function describeQwen3AsrDownload({ userDataDir = null, fsModule, ...missing }) {
  return describeDownload(() => listMissingDownloads(missing), { userDataDir, fsModule });
}

function listMissingDownloads({ modelId, runtimeSpec, modelValid, runtimeValid }) {
  return downloadPlan({ modelId, runtimeSpec, includeRuntime: !runtimeValid })
    .filter((file) => file.kind !== 'model' || !modelValid);
}

function sumBytes(entries) {
  return entries.reduce((total, entry) => total + (Number(entry && entry.sizeBytes) || 0), 0);
}

function estimateRequiredFreeBytes({ modelDownloadBytes = 0, runtimeDownloadBytes = 0 } = {}) {
  // Runtime archive expands to ~2.5x its compressed size on disk during staging.
  const baseBytes = Math.max(0, Number(modelDownloadBytes) || 0)
    + Math.ceil(Math.max(0, Number(runtimeDownloadBytes) || 0) * 2.5);
  if (baseBytes <= 0) {
    return 0;
  }
  // Reserve 15% headroom for staging and atomic promotion.
  return Math.ceil(baseBytes * 1.15);
}

function measureQwen3AsrStorageBytes(userDataDir, fsModule = fs) {
  if (!userDataDir) {
    return 0;
  }
  return directorySizeBytes(getQwen3AsrModelsRoot(userDataDir), fsModule)
    + directorySizeBytes(getQwen3AsrRuntimesRoot(userDataDir), fsModule);
}

function removeTreeBestEffort(target, fsModule = fs) {
  try {
    if (target && fsModule.existsSync(target) && typeof fsModule.rmSync === 'function') {
      fsModule.rmSync(target, { recursive: true, force: true });
    }
  } catch (_error) {
    // Best-effort cleanup.
  }
}

/** An app update pins another runtime version, and nothing starts the one before it again. */
function removeSupersededRuntimes(userDataDir, fsModule) {
  const root = getQwen3AsrRuntimesRoot(userDataDir);
  try {
    assertSafePathInsideRoot(userDataDir, root, { fsModule, expectDirectory: true });
    for (const name of fsModule.readdirSync(root)) {
      if (!isSupersededQwen3AsrRuntimeId(name)) continue;
      const target = path.join(root, name);
      assertSafePathInsideRoot(root, target, { fsModule, expectDirectory: true });
      removeTreeBestEffort(target, fsModule);
    }
  } catch (_error) {
    // Best effort: the next set-up or removal tries again.
  }
}

async function writeJsonAtomic(filePath, payload, fsModule, cancelSignal) {
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  fsModule.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await renameWithRetry(tempPath, filePath, fsModule, cancelSignal);
}

function readJsonSafe(filePath, fsModule = fs) {
  try {
    return JSON.parse(fsModule.readFileSync(filePath, 'utf8'));
  } catch (_error) {
    return null;
  }
}

function modelInventoryMatches(modelDir, modelSpec, fsModule = fs, rootDir = null) {
  if (!modelDir || !modelSpec || !fsModule.existsSync(modelDir)) {
    return false;
  }
  if (rootDir) {
    try {
      const check = assertSafePathInsideRoot(rootDir, modelDir, {
        fsModule,
        code: 'QWEN3_ASR_ARTIFACT_INVALID',
        expectDirectory: true,
      });
      if (!check.exists) {
        return false;
      }
    } catch (_error) {
      return false;
    }
  }
  const lstatSync = fsModule.lstatSync || fsModule.statSync;
  for (const file of modelSpec.files) {
    const filePath = path.join(modelDir, ...String(file.path).split('/'));
    try {
      assertSafePathInsideRoot(modelDir, filePath, {
        fsModule,
        code: 'QWEN3_ASR_ARTIFACT_INVALID',
      });
      const stat = lstatSync(filePath);
      if (!stat
        || (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())
        || (typeof stat.isFile === 'function' && !stat.isFile())
        || stat.size !== file.sizeBytes) {
        return false;
      }
    } catch (_error) {
      return false;
    }
  }
  return true;
}

function runtimeInventoryMatches(runtimeDir, runtimeSpec, fsModule = fs, rootDir = null) {
  if (!runtimeDir || !runtimeSpec || !fsModule.existsSync(runtimeDir)) {
    return false;
  }
  if (rootDir) {
    try {
      const check = assertSafePathInsideRoot(rootDir, runtimeDir, {
        fsModule,
        code: 'QWEN3_ASR_RUNTIME_INVALID',
        expectDirectory: true,
      });
      if (!check.exists) {
        return false;
      }
    } catch (_error) {
      return false;
    }
  }
  const lstatSync = fsModule.lstatSync || fsModule.statSync;
  const extractDir = path.join(runtimeDir, 'extract');
  try {
    const extractCheck = assertSafePathInsideRoot(runtimeDir, extractDir, {
      fsModule,
      code: 'QWEN3_ASR_RUNTIME_INVALID',
      expectDirectory: true,
    });
    if (!extractCheck.exists) {
      return false;
    }
  } catch (_error) {
    return false;
  }
  const exePath = path.join(extractDir, ...String(runtimeSpec.executableRelativePath).split('/'));
  try {
    assertSafePathInsideRoot(extractDir, exePath, {
      fsModule,
      code: 'QWEN3_ASR_RUNTIME_INVALID',
    });
    const exeStat = lstatSync(exePath);
    if (!exeStat
      || (typeof exeStat.isSymbolicLink === 'function' && exeStat.isSymbolicLink())
      || (typeof exeStat.isFile === 'function' && !exeStat.isFile())
      || exeStat.size <= 0) {
      return false;
    }
  } catch (_error) {
    return false;
  }
  const record = readJsonSafe(path.join(runtimeDir, INSTALL_RECORD), fsModule);
  return Boolean(
    record
    && record.schemaVersion === 1
    && record.runtimeId === runtimeSpec.id
    && record.archiveSha256 === runtimeSpec.sha256
    && Array.isArray(record.extractedFiles)
    && record.extractedFiles.length > 0,
  );
}

async function collectExtractedFileHashes(extractDir, fsModule = fs, cancelSignal = null) {
  const readdirSync = fsModule.readdirSync || fs.readdirSync;
  const lstatSync = fsModule.lstatSync || fsModule.statSync;
  const files = [];
  const stack = [path.resolve(extractDir)];
  const resolvedRoot = path.resolve(extractDir);

  while (stack.length > 0) {
    throwIfCanceled(cancelSignal);
    const current = stack.pop();
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) {
        throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Extracted Qwen3-ASR runtime archive contains a symbolic link.');
      }
      const stat = lstatSync(fullPath);
      if (!stat || (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())) {
        throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Extracted Qwen3-ASR runtime archive contains a symbolic link.');
      }
      if (typeof stat.isDirectory === 'function' && stat.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (typeof stat.isFile === 'function' && !stat.isFile()) {
        throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Extracted Qwen3-ASR runtime archive contains an unsupported file.');
      }
      const relPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
      const sha256 = await hashFileSha256(fullPath, fsModule, cancelSignal);
      files.push({
        path: relPath,
        sizeBytes: stat.size,
        sha256,
      });
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

async function promoteStagedDirectory(
  userDataDir, stageDir, targetDir, operationId, fsModule, cancelSignal, code = 'QWEN3_ASR_SETUP_INVALID',
) {
  assertSafePathInsideRoot(userDataDir, stageDir, {
    fsModule,
    code,
    expectDirectory: true,
  });
  assertSafePathInsideRoot(userDataDir, targetDir, {
    fsModule,
    code,
    expectDirectory: true,
  });
  const backupDir = `${targetDir}.backup-${operationId}`;
  assertSafePathInsideRoot(userDataDir, backupDir, {
    fsModule,
    code,
    expectDirectory: true,
  });
  fsModule.mkdirSync(path.dirname(targetDir), { recursive: true });
  assertSafePathInsideRoot(userDataDir, path.dirname(targetDir), {
    fsModule,
    code,
    expectDirectory: true,
  });
  let movedExisting = false;
  if (fsModule.existsSync(targetDir)) {
    await renameWithRetry(targetDir, backupDir, fsModule, cancelSignal);
    movedExisting = true;
  }
  // Neither step takes the cancel signal: a cancel must not stop the older install from returning.
  const restoreExisting = async () => {
    if (movedExisting && fsModule.existsSync(backupDir) && !fsModule.existsSync(targetDir)) {
      try {
        await renameWithRetry(backupDir, targetDir, fsModule);
      } catch (_rollbackError) {
        // Best effort: the next start puts it back.
      }
    }
  };
  try {
    await renameWithRetry(stageDir, targetDir, fsModule, cancelSignal);
  } catch (error) {
    await restoreExisting();
    throw error;
  }
  return {
    backupDir: movedExisting ? backupDir : null,
    rollback: async () => {
      try {
        // Back to staging in one step. Deleting could stop halfway at a file that is held.
        await renameWithRetry(targetDir, stageDir, fsModule);
      } catch (_rollbackError) {
        // The new folder was verified and stays; the next start removes the backup.
      }
      await restoreExisting();
    },
    commit: () => {
      if (movedExisting) {
        removeTreeBestEffort(backupDir, fsModule);
      }
    },
  };
}

/**
 * Inspect Qwen3-ASR installation status, runtime readiness, device fit per variant,
 * download sizes, required free bytes, and disk storage usage.
 */
async function getStatus({
  userDataDir = null,
  platform = process.platform,
  arch = process.arch,
  totalRamBytes = os.totalmem(),
  freeRamBytes = os.freemem(),
  cpuSupportsAvx2 = undefined,
  hasCuda13 = false,
  device = null,
  modelId = null,
  distributionMode = null,
  includeStorage = true,
  verifyChecksums = false,
  cancelSignal = null,
  fsModule = fs,
} = {}) {
  const storeDisabled = isRuntimeDownloadDisabled(distributionMode);
  const resolvedAvx2 = typeof cpuSupportsAvx2 === 'boolean'
    ? cpuSupportsAvx2
    : await detectCpuAvx2SupportAsync({ platform, arch });

  const admission = resolveQwen3AsrDeviceAdmission({
    requestedDevice: device,
    platform,
    arch,
    hasCuda13,
    cpuSupportsAvx2: resolvedAvx2,
  });
  const supported = !storeDisabled && admission.ok;

  const modelSpecs = listQwen3AsrModelSpecs();
  const runtimeSpec = admission.ok ? admission.runtime : null;
  const runtimeDirPath = userDataDir && runtimeSpec
    ? getQwen3AsrRuntimeDir(userDataDir, runtimeSpec.id)
    : null;
  const runtimeExists = Boolean(runtimeDirPath && fsModule.existsSync(runtimeDirPath));
  let runtimeValid = false;
  if (runtimeExists && runtimeSpec) {
    if (verifyChecksums === true) {
      try {
        await verifyQwen3AsrRuntimeFiles(runtimeDirPath, runtimeSpec, {
          fsModule,
          cancelSignal,
          rootDir: userDataDir,
        });
        runtimeValid = true;
      } catch (_error) {
        runtimeValid = false;
      }
    } else {
      runtimeValid = runtimeInventoryMatches(runtimeDirPath, runtimeSpec, fsModule, userDataDir);
    }
  }

  const runtimeDownloadBytes = runtimeSpec && !runtimeValid ? runtimeSpec.sizeBytes : 0;
  const models = [];
  const installedModels = [];
  let anyModelInstalled = false;
  let anyModelNeedsRepair = false;

  for (const modelSpec of modelSpecs) {
    const modelDirPath = userDataDir
      ? getQwen3AsrModelDir(userDataDir, modelSpec.id, modelSpec.revision)
      : null;
    const modelExists = Boolean(modelDirPath && fsModule.existsSync(modelDirPath));
    let modelValid = false;
    if (modelExists) {
      anyModelInstalled = true;
      if (verifyChecksums === true) {
        try {
          await verifyQwen3AsrModelFiles(modelDirPath, modelSpec, {
            fsModule,
            cancelSignal,
            rootDir: userDataDir,
          });
          modelValid = true;
        } catch (_error) {
          modelValid = false;
        }
      } else {
        modelValid = modelInventoryMatches(modelDirPath, modelSpec, fsModule, userDataDir);
      }
    }

    const fit = evaluateQwen3AsrDeviceFit({
      modelId: modelSpec.id,
      totalRamBytes,
      freeRamBytes,
      cpuSupportsAvx2: resolvedAvx2,
      hasCuda13,
      platform,
      arch,
    });

    const modelPayloadBytes = sumBytes(modelSpec.files);
    const modelDownloadBytes = modelValid ? 0 : modelPayloadBytes;
    const totalDownloadBytes = modelDownloadBytes + runtimeDownloadBytes;
    let modelStatus = 'not-installed';
    if (!supported) {
      modelStatus = 'unsupported';
    } else if (modelValid && runtimeValid) {
      modelStatus = 'ready';
      installedModels.push(modelSpec.id);
    } else if (modelExists || (runtimeExists && !runtimeValid)) {
      modelStatus = 'repair-required';
      if (modelExists) {
        anyModelNeedsRepair = true;
      }
    }

    const downloadFacts = supported && modelStatus !== 'ready'
      ? describeQwen3AsrDownload({ userDataDir, fsModule, modelId: modelSpec.id, runtimeSpec, modelValid, runtimeValid })
      : null;
    const requiredFreeBytes = withoutSavedBytes(estimateRequiredFreeBytes({ modelDownloadBytes, runtimeDownloadBytes }), downloadFacts);

    models.push({
      id: modelSpec.id,
      variant: modelSpec.variant,
      displayName: modelSpec.displayName,
      revision: modelSpec.revision,
      precision: modelSpec.precision,
      installed: modelExists,
      valid: modelValid,
      ready: modelStatus === 'ready',
      needsRepair: modelStatus === 'repair-required',
      status: modelStatus,
      modelBytes: modelPayloadBytes,
      modelDownloadBytes,
      downloadBytes: totalDownloadBytes,
      downloadFacts,
      // Source, license and size of the model and its program, also once they are installed.
      modelFacts: describeQwen3AsrDownload({ modelId: modelSpec.id, runtimeSpec, modelValid: false, runtimeValid: false }),
      requiredFreeBytes,
      fit,
    });
  }

  let overallStatus = 'not-installed';
  if (!supported) {
    overallStatus = 'unsupported';
  } else if (installedModels.length > 0 && runtimeValid) {
    overallStatus = 'ready';
  } else if (anyModelInstalled || runtimeExists || anyModelNeedsRepair) {
    overallStatus = 'repair-required';
  }

  const defaultModelEntry = models.find((item) => item.id === QWEN3_ASR_DEFAULT_MODEL_ID) || models[0] || null;
  const defaultFit = defaultModelEntry ? defaultModelEntry.fit : null;
  const recommendedModelId = (defaultFit && defaultFit.recommendedModelId) || QWEN3_ASR_DEFAULT_MODEL_ID;

  const requestedModelId = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : null;
  let activeModelId = null;
  if (requestedModelId && installedModels.includes(requestedModelId)) {
    activeModelId = requestedModelId;
  } else if (installedModels.includes(recommendedModelId)) {
    activeModelId = recommendedModelId;
  } else if (installedModels.length > 0) {
    activeModelId = installedModels[0];
  }

  const ready = overallStatus === 'ready';
  const installed = ready || overallStatus === 'repair-required' || anyModelInstalled || runtimeExists;
  const unsupportedMeta = storeDisabled
    ? {
      code: STORE_RUNTIME_DOWNLOAD_DISABLED,
      reason: QWEN3_ASR_STORE_DISABLED_REASON,
      message: QWEN3_ASR_STORE_DISABLED_REASON,
    }
    : (!admission.ok
      ? {
        code: admission.code,
        reason: admission.message,
        message: admission.message,
      }
      : {});

  return {
    ok: true,
    engine: ENGINE_QWEN3_ASR,
    status: overallStatus,
    installed,
    ready,
    supported,
    ...unsupportedMeta,
    platform,
    arch,
    device: runtimeSpec ? runtimeSpec.device : null,
    cpuSupportsAvx2: resolvedAvx2,
    hasCuda13: hasCuda13 === true,
    recommendedModelId,
    activeModelId,
    installedModels,
    runtimeInstalled: runtimeExists,
    runtimeId: runtimeSpec ? runtimeSpec.id : null,
    runtimeDownloadBytes: runtimeSpec ? runtimeSpec.sizeBytes : 0,
    models,
    runtime: runtimeSpec
      ? {
        id: runtimeSpec.id,
        device: runtimeSpec.device,
        cpuIsa: runtimeSpec.cpuIsa,
        installed: runtimeExists,
        valid: runtimeValid,
        downloadBytes: runtimeSpec.sizeBytes,
        executablePath: userDataDir ? getQwen3AsrRuntimeExecutablePath(userDataDir, runtimeSpec) : null,
      }
      : null,
    downloadBytes: defaultModelEntry ? defaultModelEntry.downloadBytes : 0,
    downloadFacts: defaultModelEntry ? defaultModelEntry.downloadFacts : null,
    requiredFreeBytes: defaultModelEntry ? defaultModelEntry.requiredFreeBytes : 0,
    ...(includeStorage !== false
      ? { storageBytes: measureQwen3AsrStorageBytes(userDataDir, fsModule) }
      : {}),
  };
}

/** Refuses a set-up that this device cannot run, and picks the runtime and the install folders. */
function admitQwen3AsrSetup({
  userDataDir, modelSpec, device, platform, arch, totalRamBytes, freeRamBytes, resolvedAvx2, hasCuda13, fsModule,
}) {
  const admission = resolveQwen3AsrDeviceAdmission({
    requestedDevice: device,
    platform,
    arch,
    hasCuda13,
    cpuSupportsAvx2: resolvedAvx2,
  });
  if (!admission.ok) {
    throw fail(admission.code, admission.message);
  }
  const runtimeSpec = admission.runtime;

  const fit = evaluateQwen3AsrDeviceFit({
    modelId: modelSpec.id,
    totalRamBytes,
    freeRamBytes,
    cpuSupportsAvx2: resolvedAvx2,
    hasCuda13,
    platform,
    arch,
  });
  if (fit.hardBlocked) {
    throw fail(
      'QWEN3_ASR_INSUFFICIENT_MEMORY',
      fit.reason || `This device does not have enough memory for ${modelSpec.displayName}.`,
    );
  }

  const targetModelDir = getQwen3AsrModelDir(userDataDir, modelSpec.id, modelSpec.revision);
  const targetRuntimeDir = getQwen3AsrRuntimeDir(userDataDir, runtimeSpec.id);
  assertSafePathInsideRoot(userDataDir, targetModelDir, {
    fsModule,
    code: 'QWEN3_ASR_SETUP_INVALID',
    expectDirectory: true,
  });
  assertSafePathInsideRoot(userDataDir, targetRuntimeDir, {
    fsModule,
    code: 'QWEN3_ASR_SETUP_INVALID',
    expectDirectory: true,
  });
  return { runtimeSpec, targetModelDir, targetRuntimeDir };
}

/** Downloads and verifies the model files into staging. */
async function stageQwen3AsrModel({
  modelSpec, stageModelDir, totalDownloadBytes, downloader, onProgress, cancelSignal, isQuitCommitted, fsModule,
  qwen3AsrSetupState, keep,
}) {
  fsModule.mkdirSync(stageModelDir, { recursive: true });
  const stagedModelFiles = [];
  const unreachableSources = new Set();

  for (const file of modelSpec.files) {
    throwIfQuitCommitted(isQuitCommitted, 'setup');
    throwIfCanceled(cancelSignal);

    const urls = resolveModelFileUrls(modelSpec.repository, modelSpec.revision, file.path);
    for (const url of urls) {
      if (!isAllowedDownloadUrl(url)) {
        throw fail('QWEN3_ASR_URL_DISALLOWED', `Download URL is not on the allowlist: ${url}`);
      }
    }
    const destPath = path.join(stageModelDir, ...String(file.path).split('/'));
    fsModule.mkdirSync(path.dirname(destPath), { recursive: true });

    emitSafeProgress(onProgress, {
      phase: 'downloading-model',
      modelId: modelSpec.id,
      message: `Downloading ${modelSpec.displayName}…`,
      downloadedBytes: qwen3AsrSetupState.completedBytes,
      totalBytes: totalDownloadBytes,
      percent: totalDownloadBytes > 0 ? Math.round((qwen3AsrSetupState.completedBytes / totalDownloadBytes) * 85) : 0,
    });

    const result = await downloadFromSources(downloader, {
      ...keep,
      urls,
      unreachableSources,
      destinationPath: destPath,
      expectedSizeBytes: file.sizeBytes,
      expectedSha256: file.sha256,
      cancelSignal,
      fsModule,
      onProgress: (progress) => {
        const fileDownloaded = Math.max(0, Number(progress && (progress.downloadedBytes ?? progress.downloaded)) || 0);
        const overall = Math.min(totalDownloadBytes, qwen3AsrSetupState.completedBytes + fileDownloaded);
        emitSafeProgress(onProgress, {
          phase: 'downloading-model',
          modelId: modelSpec.id,
          message: `Downloading ${modelSpec.displayName}…`,
          downloadedBytes: overall,
          totalBytes: totalDownloadBytes,
          percent: totalDownloadBytes > 0 ? Math.round((overall / totalDownloadBytes) * 85) : 0,
          ...(progress && Number.isFinite(progress.speedBytesPerSec) ? { speedBytesPerSec: progress.speedBytesPerSec } : {}),
          ...(progress && Number.isFinite(progress.etaSeconds) ? { etaSeconds: progress.etaSeconds } : {}),
        });
      },
    });

    throwIfCanceled(cancelSignal);

    const stat = (fsModule.lstatSync || fsModule.statSync)(destPath);
    if (stat.size !== file.sizeBytes) {
      throw fail(
        'QWEN3_ASR_ARTIFACT_INVALID',
        `Downloaded Qwen3-ASR model file ${file.path} size mismatch (${stat.size} vs ${file.sizeBytes}).`,
      );
    }
    if (!downloadResultVerifiedSha256(result, file.sha256)) {
      const digest = await hashFileSha256(destPath, fsModule, cancelSignal);
      if (digest !== file.sha256) {
        throw fail(
          'QWEN3_ASR_ARTIFACT_INVALID',
          `Downloaded Qwen3-ASR model file ${file.path} failed SHA-256 verification.`,
        );
      }
    }
    qwen3AsrSetupState.completedBytes += file.sizeBytes;
    stagedModelFiles.push({
      path: file.path,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
    });
  }

  await writeJsonAtomic(path.join(stageModelDir, INSTALL_RECORD), {
    schemaVersion: 1,
    modelId: modelSpec.id,
    revision: modelSpec.revision,
    files: stagedModelFiles,
  }, fsModule, cancelSignal);
}

/** Downloads and verifies the runtime archive into staging. Returns its path. */
async function downloadQwen3AsrRuntime({
  modelSpec, runtimeSpec, stageArchiveDir, stageExtractDir, totalDownloadBytes, downloader, onProgress,
  cancelSignal, isQuitCommitted, fsModule, qwen3AsrSetupState, keep,
}) {
  throwIfQuitCommitted(isQuitCommitted, 'setup');
  throwIfCanceled(cancelSignal);

  if (!isAllowedDownloadUrl(runtimeSpec.url)) {
    throw fail('QWEN3_ASR_URL_DISALLOWED', `Runtime download URL is not on the allowlist: ${runtimeSpec.url}`);
  }

  fsModule.mkdirSync(stageArchiveDir, { recursive: true });
  fsModule.mkdirSync(stageExtractDir, { recursive: true });

  const archivePath = path.join(stageArchiveDir, runtimeSpec.fileName);

  emitSafeProgress(onProgress, {
    phase: 'downloading-runtime',
    modelId: modelSpec.id,
    runtimeId: runtimeSpec.id,
    message: 'Downloading Qwen3-ASR runtime…',
    downloadedBytes: qwen3AsrSetupState.completedBytes,
    totalBytes: totalDownloadBytes,
    percent: totalDownloadBytes > 0 ? Math.round((qwen3AsrSetupState.completedBytes / totalDownloadBytes) * 85) : 50,
  });

  const runtimeDownloadResult = await downloader({
    ...keep,
    url: runtimeSpec.url,
    destinationPath: archivePath,
    expectedSizeBytes: runtimeSpec.sizeBytes,
    expectedSha256: runtimeSpec.sha256,
    cancelSignal,
    fsModule,
    onProgress: (progress) => {
      const fileDownloaded = Math.max(0, Number(progress && (progress.downloadedBytes ?? progress.downloaded)) || 0);
      const overall = Math.min(totalDownloadBytes, qwen3AsrSetupState.completedBytes + fileDownloaded);
      emitSafeProgress(onProgress, {
        phase: 'downloading-runtime',
        modelId: modelSpec.id,
        runtimeId: runtimeSpec.id,
        message: 'Downloading Qwen3-ASR runtime…',
        downloadedBytes: overall,
        totalBytes: totalDownloadBytes,
        percent: totalDownloadBytes > 0 ? Math.round((overall / totalDownloadBytes) * 85) : 50,
        ...(progress && Number.isFinite(progress.speedBytesPerSec) ? { speedBytesPerSec: progress.speedBytesPerSec } : {}),
        ...(progress && Number.isFinite(progress.etaSeconds) ? { etaSeconds: progress.etaSeconds } : {}),
      });
    },
  });

  throwIfCanceled(cancelSignal);

  const archiveStat = (fsModule.lstatSync || fsModule.statSync)(archivePath);
  if (archiveStat.size !== runtimeSpec.sizeBytes) {
    throw fail(
      'QWEN3_ASR_RUNTIME_INVALID',
      `Downloaded Qwen3-ASR runtime archive size mismatch (${archiveStat.size} vs ${runtimeSpec.sizeBytes}).`,
    );
  }
  if (!downloadResultVerifiedSha256(runtimeDownloadResult, runtimeSpec.sha256)) {
    const archiveDigest = await hashFileSha256(archivePath, fsModule, cancelSignal);
    if (archiveDigest !== runtimeSpec.sha256) {
      throw fail(
        'QWEN3_ASR_RUNTIME_INVALID',
        'Downloaded Qwen3-ASR runtime archive failed SHA-256 verification.',
      );
    }
  }
  qwen3AsrSetupState.completedBytes += runtimeSpec.sizeBytes;
  return archivePath;
}

/** Extracts the runtime archive in staging, records its files and verifies them. */
async function extractQwen3AsrRuntime({
  modelSpec, runtimeSpec, archivePath, stageRoot, stageRuntimeDir, stageArchiveDir, stageExtractDir, totalDownloadBytes,
  extractor, onProgress, cancelSignal, fsModule,
}) {
  emitSafeProgress(onProgress, {
    phase: 'extracting-runtime',
    modelId: modelSpec.id,
    runtimeId: runtimeSpec.id,
    message: 'Extracting Qwen3-ASR runtime…',
    downloadedBytes: totalDownloadBytes,
    totalBytes: totalDownloadBytes,
    percent: 90,
  });

  await extractor(archivePath, stageExtractDir, runtimeSpec.archiveType, { cancelSignal });

  throwIfCanceled(cancelSignal);

  // Verify extract directory itself is not a symlink/junction before inspecting extracted tree.
  assertSafePathInsideRoot(stageRoot, stageExtractDir, {
    fsModule,
    code: 'QWEN3_ASR_RUNTIME_INVALID',
    expectDirectory: true,
  });

  // Remove the compressed archive after verified extraction so we do not double disk usage.
  removeTreeBestEffort(stageArchiveDir, fsModule);

  const stagedExePath = path.resolve(stageExtractDir, ...String(runtimeSpec.executableRelativePath).split('/'));
  if (!isPathInsideDirectory(stagedExePath, stageExtractDir) || !fsModule.existsSync(stagedExePath)) {
    throw fail(
      'QWEN3_ASR_RUNTIME_INVALID',
      `Extracted Qwen3-ASR runtime archive is missing ${runtimeSpec.executableRelativePath}.`,
    );
  }
  try {
    if (typeof fsModule.chmodSync === 'function') {
      fsModule.chmodSync(stagedExePath, 0o755);
    }
  } catch (_error) {
    // Best-effort on Windows.
  }

  const extractedFiles = await collectExtractedFileHashes(stageExtractDir, fsModule, cancelSignal);
  await writeJsonAtomic(path.join(stageRuntimeDir, INSTALL_RECORD), {
    schemaVersion: 1,
    runtimeId: runtimeSpec.id,
    archiveFileName: runtimeSpec.fileName,
    archiveSha256: runtimeSpec.sha256,
    executableRelativePath: runtimeSpec.executableRelativePath,
    extractedFiles,
  }, fsModule, cancelSignal);

  // Verify staged runtime before promotion.
  await verifyQwen3AsrRuntimeFiles(stageRuntimeDir, runtimeSpec, {
    fsModule,
    cancelSignal,
    rootDir: stageRoot,
  });
}

/** Tries the new install, then moves the staged folders into place. */
async function promoteQwen3AsrSetup({
  userDataDir, modelSpec, runtimeSpec, targetModelDir, targetRuntimeDir, stageModelDir, stageRuntimeDir, opId,
  totalDownloadBytes, runSmokeValidation, onProgress, cancelSignal, isQuitCommitted, fsModule, qwen3AsrSetupState,
}) {
  throwIfQuitCommitted(isQuitCommitted, 'setup');
  throwIfCanceled(cancelSignal);

  if (typeof runSmokeValidation !== 'function') {
    throw fail('QWEN3_ASR_SETUP_INVALID', 'Qwen3-ASR setup requires smoke validation.');
  }
  const modelDir = qwen3AsrSetupState.modelAlreadyValid ? targetModelDir : stageModelDir;
  const runtimeDir = qwen3AsrSetupState.runtimeAlreadyValid ? targetRuntimeDir : stageRuntimeDir;
  await runSmokeValidation({
    modelDir,
    executablePath: path.join(runtimeDir, 'extract', ...runtimeSpec.executableRelativePath.split('/')),
    modelId: modelSpec.id,
    device: runtimeSpec.device,
    cancelSignal,
  });
  throwIfQuitCommitted(isQuitCommitted, 'setup');
  throwIfCanceled(cancelSignal);

  emitSafeProgress(onProgress, {
    phase: 'finalizing',
    modelId: modelSpec.id,
    runtimeId: runtimeSpec.id,
    message: 'Finalizing Qwen3-ASR installation…',
    downloadedBytes: totalDownloadBytes,
    totalBytes: totalDownloadBytes,
    percent: 96,
  });

  if (!qwen3AsrSetupState.modelAlreadyValid) {
    qwen3AsrSetupState.modelPromotion = await promoteStagedDirectory(
      userDataDir, stageModelDir, targetModelDir, opId, fsModule, cancelSignal,
    );
  }
  if (!qwen3AsrSetupState.runtimeAlreadyValid) {
    qwen3AsrSetupState.runtimePromotion = await promoteStagedDirectory(
      userDataDir, stageRuntimeDir, targetRuntimeDir, opId, fsModule, cancelSignal,
    );
  }

  // Both parts are in place. From here on a failure must not roll the finished install back.
  const promotions = [qwen3AsrSetupState.modelPromotion, qwen3AsrSetupState.runtimePromotion];
  qwen3AsrSetupState.modelPromotion = null;
  qwen3AsrSetupState.runtimePromotion = null;
  for (const promotion of promotions) promotion?.commit();
  removeSupersededRuntimes(userDataDir, fsModule);
}

/**
 * Explicitly download, SHA-256 verify, extract, and atomically promote a Qwen3-ASR
 * model (`0.6b` or `1.7b`) and its pinned CrispASR runtime.
 */
async function setupQwen3Asr({
  userDataDir,
  modelId = QWEN3_ASR_DEFAULT_MODEL_ID,
  device = null,
  platform = process.platform,
  arch = process.arch,
  totalRamBytes = os.totalmem(),
  freeRamBytes = os.freemem(),
  cpuSupportsAvx2 = undefined,
  hasCuda13 = false,
  distributionMode = null,
  onProgress: sendProgress = null,
  cancelSignal = null,
  isQuitCommitted = null,
  runPromotion = null,
  runSmokeValidation = null,
  downloader = downloadKept,
  extractor = extractRuntimeArchive,
  fsModule = fs,
  operationId = null,
} = {}) {
  throwIfQuitCommitted(isQuitCommitted, 'setup');
  throwIfCanceled(cancelSignal);

  if (isRuntimeDownloadDisabled(distributionMode)) {
    throw fail(STORE_RUNTIME_DOWNLOAD_DISABLED, QWEN3_ASR_STORE_DISABLED_REASON);
  }

  if (!userDataDir) {
    throw fail('QWEN3_ASR_SETUP_INVALID', 'userDataDir is required for Qwen3-ASR setup.');
  }

  const modelSpec = getQwen3AsrModelSpec(modelId);
  if (!modelSpec) {
    throw fail('QWEN3_ASR_SELECTION_UNAVAILABLE', `Unknown Qwen3-ASR model "${modelId}".`);
  }

  const resolvedAvx2 = typeof cpuSupportsAvx2 === 'boolean'
    ? cpuSupportsAvx2
    : await detectCpuAvx2SupportAsync({ platform, arch });

  const { runtimeSpec, targetModelDir, targetRuntimeDir } = admitQwen3AsrSetup({
    userDataDir, modelSpec, device, platform, arch, totalRamBytes, freeRamBytes, resolvedAvx2, hasCuda13, fsModule,
  });

  // Check if model or runtime is already installed and passes full SHA-256 verification.
  const qwen3AsrSetupState = {
    modelAlreadyValid: false,
    runtimeAlreadyValid: false,
    completedBytes: 0,

    modelPromotion: null,
    runtimePromotion: null,
  };
  if (fsModule.existsSync(targetModelDir)) {
    try {
      await verifyQwen3AsrModelFiles(targetModelDir, modelSpec, {
        fsModule,
        cancelSignal,
        rootDir: userDataDir,
      });
      qwen3AsrSetupState.modelAlreadyValid = true;
    } catch (_error) {
      qwen3AsrSetupState.modelAlreadyValid = false;
    }
  }

  if (fsModule.existsSync(targetRuntimeDir)) {
    try {
      await verifyQwen3AsrRuntimeFiles(targetRuntimeDir, runtimeSpec, {
        fsModule,
        cancelSignal,
        rootDir: userDataDir,
      });
      qwen3AsrSetupState.runtimeAlreadyValid = true;
    } catch (_error) {
      qwen3AsrSetupState.runtimeAlreadyValid = false;
    }
  }

  // A cancel also makes the checks above fail, which must not look like a damaged install.
  throwIfCanceled(cancelSignal);

  const modelDownloadBytes = qwen3AsrSetupState.modelAlreadyValid ? 0 : sumBytes(modelSpec.files);
  const runtimeDownloadBytes = qwen3AsrSetupState.runtimeAlreadyValid ? 0 : runtimeSpec.sizeBytes;
  const downloads = listMissingDownloads({
    modelId: modelSpec.id, runtimeSpec, modelValid: qwen3AsrSetupState.modelAlreadyValid, runtimeValid: qwen3AsrSetupState.runtimeAlreadyValid,
  });
  const savedBytes = getSavedBytes({ userDataDir, files: downloads, fsModule });
  const requiredFreeBytes = estimateRequiredFreeBytes({ modelDownloadBytes, runtimeDownloadBytes }) - savedBytes;
  const resume = createResumeReport({ savedBytes, emit: (event) => sendProgress?.(event) });
  const onProgress = resume.emit;
  const keep = { userDataDir, onStartedAgain: resume.onStartedAgain };

  if (requiredFreeBytes > 0) {
    assertEnoughDiskSpace({
      targetPath: userDataDir,
      requiredBytes: requiredFreeBytes,
      label: `${modelSpec.displayName} setup`,
      fsModule,
    });
  }

  const opId = String(operationId || crypto.randomUUID());
  const stageRoot = path.join(getQwen3AsrStagingRoot(userDataDir), opId);
  const stageModelDir = path.join(stageRoot, 'model');
  const stageRuntimeDir = path.join(stageRoot, 'runtime');
  const stageArchiveDir = path.join(stageRuntimeDir, 'archive');
  const stageExtractDir = path.join(stageRuntimeDir, 'extract');

  assertSafePathInsideRoot(userDataDir, stageRoot, {
    fsModule,
    code: 'QWEN3_ASR_SETUP_INVALID',
    expectDirectory: true,
  });

  const totalDownloadBytes = modelDownloadBytes + runtimeDownloadBytes;

  try {
    if (!qwen3AsrSetupState.modelAlreadyValid || !qwen3AsrSetupState.runtimeAlreadyValid) {
      fsModule.mkdirSync(stageRoot, { recursive: true });
    }

    // 1. Download and verify model files (mirror-first via downloadFromSources + modelFileUrls).
    if (!qwen3AsrSetupState.modelAlreadyValid) {
      await stageQwen3AsrModel({
        modelSpec, stageModelDir, totalDownloadBytes, downloader, onProgress, cancelSignal, isQuitCommitted, fsModule,
        qwen3AsrSetupState, keep,
      });
    }

    // 2. Download, SHA-256 verify, and extract runtime archive off-thread.
    if (!qwen3AsrSetupState.runtimeAlreadyValid) {
      const archivePath = await downloadQwen3AsrRuntime({
        modelSpec, runtimeSpec, stageArchiveDir, stageExtractDir, totalDownloadBytes, downloader, onProgress,
        cancelSignal, isQuitCommitted, fsModule, qwen3AsrSetupState, keep,
      });
      await extractQwen3AsrRuntime({
        modelSpec, runtimeSpec, archivePath, stageRoot, stageRuntimeDir, stageArchiveDir, stageExtractDir, totalDownloadBytes,
        extractor, onProgress, cancelSignal, fsModule,
      });
    }

    throwIfQuitCommitted(isQuitCommitted, 'setup');
    throwIfCanceled(cancelSignal);

    // 3. Atomically promote staged directories with rollback on failure,
    //    serialized against active compute when `runPromotion` is provided.
    const executePromotion = () => promoteQwen3AsrSetup({
      userDataDir, modelSpec, runtimeSpec, targetModelDir, targetRuntimeDir, stageModelDir, stageRuntimeDir, opId,
      totalDownloadBytes, runSmokeValidation, onProgress, cancelSignal, isQuitCommitted, fsModule, qwen3AsrSetupState,
    });

    if (typeof runPromotion === 'function') {
      await runPromotion({
        cancelSignal,
        onWaiting: () => emitSafeProgress(onProgress, {
          phase: 'waiting-for-promotion',
          modelId: modelSpec.id,
          runtimeId: runtimeSpec.id,
          message: 'Waiting for active AI work to finish before finalizing Qwen3-ASR…',
          downloadedBytes: totalDownloadBytes,
          totalBytes: totalDownloadBytes,
          percent: 94,
        }),
        action: executePromotion,
      });
    } else {
      await executePromotion();
    }
    forgetParts({ userDataDir, files: downloads, fsModule });

    emitSafeProgress(onProgress, {
      phase: 'ready',
      modelId: modelSpec.id,
      runtimeId: runtimeSpec.id,
      message: `${modelSpec.displayName} is ready.`,
      downloadedBytes: totalDownloadBytes,
      totalBytes: totalDownloadBytes,
      percent: 100,
    });

    return {
      ok: true,
      engine: ENGINE_QWEN3_ASR,
      modelId: modelSpec.id,
      revision: modelSpec.revision,
      runtimeId: runtimeSpec.id,
      device: runtimeSpec.device,
      modelDir: targetModelDir,
      runtimeDir: targetRuntimeDir,
      executablePath: getQwen3AsrRuntimeExecutablePath(userDataDir, runtimeSpec),
    };
  } catch (error) {
    // Roll back any partial promotions so prior valid installs survive.
    await qwen3AsrSetupState.runtimePromotion?.rollback();
    await qwen3AsrSetupState.modelPromotion?.rollback();
    throwIfCanceled(cancelSignal);
    throw error;
  } finally {
    removeTreeBestEffort(stageRoot, fsModule);
  }
}

/**
 * Full SHA-256 validation of an installed Qwen3-ASR model and runtime.
 */
async function validateQwen3Asr({
  userDataDir,
  modelId = QWEN3_ASR_DEFAULT_MODEL_ID,
  device = null,
  platform = process.platform,
  arch = process.arch,
  cpuSupportsAvx2 = undefined,
  hasCuda13 = false,
  distributionMode = null,
  cancelSignal = null,
  fsModule = fs,
} = {}) {
  if (isRuntimeDownloadDisabled(distributionMode)) {
    return {
      ok: false,
      code: STORE_RUNTIME_DOWNLOAD_DISABLED,
      message: QWEN3_ASR_STORE_DISABLED_REASON,
    };
  }

  const modelSpec = getQwen3AsrModelSpec(modelId);
  if (!modelSpec) {
    return {
      ok: false,
      code: 'QWEN3_ASR_SELECTION_UNAVAILABLE',
      message: `Unknown Qwen3-ASR model "${modelId}".`,
    };
  }

  const resolvedAvx2 = typeof cpuSupportsAvx2 === 'boolean'
    ? cpuSupportsAvx2
    : await detectCpuAvx2SupportAsync({ platform, arch });

  const admission = resolveQwen3AsrDeviceAdmission({
    requestedDevice: device,
    platform,
    arch,
    hasCuda13,
    cpuSupportsAvx2: resolvedAvx2,
  });
  if (!admission.ok) {
    return admission;
  }

  const runtimeSpec = admission.runtime;
  const modelDirPath = getQwen3AsrModelDir(userDataDir, modelSpec.id, modelSpec.revision);
  const runtimeDirPath = getQwen3AsrRuntimeDir(userDataDir, runtimeSpec.id);

  try {
    await verifyQwen3AsrModelFiles(modelDirPath, modelSpec, {
      fsModule,
      cancelSignal,
      rootDir: userDataDir,
    });
    const runtimeCheck = await verifyQwen3AsrRuntimeFiles(runtimeDirPath, runtimeSpec, {
      fsModule,
      cancelSignal,
      rootDir: userDataDir,
    });
    return {
      ok: true,
      engine: ENGINE_QWEN3_ASR,
      modelId: modelSpec.id,
      revision: modelSpec.revision,
      runtimeId: runtimeSpec.id,
      device: runtimeSpec.device,
      modelDir: modelDirPath,
      runtimeDir: runtimeDirPath,
      executablePath: runtimeCheck.executablePath,
    };
  } catch (error) {
    return {
      ok: false,
      code: (error && error.code) || 'QWEN3_ASR_ARTIFACT_INVALID',
      message: (error && error.message) || 'Qwen3-ASR validation failed.',
    };
  }
}

/**
 * Verify every path segment from `baseDir` down to `targetDir` is a regular
 * non-symlink directory and stays inside `baseDir`.
 */
function assertPathJailed(baseDir, targetDir, fsModule = fs) {
  return assertSafePathInsideRoot(baseDir, targetDir, {
    fsModule,
    code: 'QWEN3_ASR_REMOVE_REFUSED',
    expectDirectory: true,
  });
}

function hasAnyInstalledModel(userDataDir, fsModule = fs) {
  const modelsRoot = getQwen3AsrModelsRoot(userDataDir);
  if (!fsModule.existsSync(modelsRoot)) {
    return false;
  }
  for (const id of QWEN3_ASR_MODELS) {
    const modelRoot = path.join(modelsRoot, id);
    if (fsModule.existsSync(modelRoot)) {
      return true;
    }
  }
  return false;
}

/**
 * Path-jailed removal of a specific Qwen3-ASR model (or all Qwen3-ASR models).
 * Removes unreferenced runtimes only when no Qwen3-ASR model remains installed.
 */
function removeQwen3Asr({
  userDataDir,
  modelId = null,
  fsModule = fs,
} = {}) {
  if (!userDataDir) {
    throw fail('QWEN3_ASR_REMOVE_REFUSED', 'userDataDir is required to remove Qwen3-ASR.');
  }
  const modelsRoot = getQwen3AsrModelsRoot(userDataDir);
  const runtimesRoot = getQwen3AsrRuntimesRoot(userDataDir);

  let removedModels = [];
  let removedRuntimes = false;
  const forget = (kind, id) => forgetParts({
    userDataDir, files: downloadPlan().filter((file) => file.kind === kind && (!id || file.modelId === id)), fsModule,
  });

  if (modelId) {
    const modelSpec = getQwen3AsrModelSpec(modelId);
    if (!modelSpec) {
      throw fail('QWEN3_ASR_SELECTION_UNAVAILABLE', `Unknown Qwen3-ASR model "${modelId}".`);
    }
    const targetModelRoot = path.join(modelsRoot, modelSpec.id);
    forget('model', modelSpec.id);
    const check = assertPathJailed(userDataDir, targetModelRoot, fsModule);
    if (check.exists) {
      fsModule.rmSync(check.resolvedTarget, { recursive: true, force: true });
      removedModels.push(modelSpec.id);
    }
  } else {
    forget('model');
    const modelsCheck = assertPathJailed(userDataDir, modelsRoot, fsModule);
    if (modelsCheck.exists) {
      for (const id of QWEN3_ASR_MODELS) {
        if (fsModule.existsSync(path.join(modelsRoot, id))) {
          removedModels.push(id);
        }
      }
      fsModule.rmSync(modelsCheck.resolvedTarget, { recursive: true, force: true });
    }
  }

  // Only remove unreferenced runtimes when no Qwen3-ASR model remains installed.
  if (!hasAnyInstalledModel(userDataDir, fsModule)) {
    forget('runtime');
    const runtimesCheck = assertPathJailed(userDataDir, runtimesRoot, fsModule);
    if (runtimesCheck.exists) {
      fsModule.rmSync(runtimesCheck.resolvedTarget, { recursive: true, force: true });
      removedRuntimes = true;
    }
    // Remove empty modelsRoot if all models are gone.
    const modelsRootCheck = assertPathJailed(userDataDir, modelsRoot, fsModule);
    if (modelsRootCheck.exists) {
      try {
        const remaining = fsModule.readdirSync(modelsRootCheck.resolvedTarget);
        if (remaining.length === 0) {
          fsModule.rmSync(modelsRootCheck.resolvedTarget, { recursive: true, force: true });
        }
      } catch (_error) {
        // Best-effort cleanup of empty parent dir.
      }
    }
  }

  return {
    ok: true,
    removedModels,
    removedRuntimes,
  };
}

module.exports = {
  downloadPlan,
  estimateRequiredFreeBytes,
  getStatus,
  measureQwen3AsrStorageBytes,
  promoteStagedDirectory,
  removeQwen3Asr,
  resolveModelFileUrls,
  setupQwen3Asr,
  validateQwen3Asr,
  writeJsonAtomic,
};
