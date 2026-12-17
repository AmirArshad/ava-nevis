'use strict';

const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  AI_MODEL_CATALOG,
  getDiarizationAvailability,
  getDiarizationModelRef,
  getModelById,
  getSpeakrsSetupArtifactsForPlatform,
  resolveModelId,
} = require('../ai-addon-state');

const {
  emitSafeProgress,
  throwIfAiAddonCanceled,
  isAiAddonCancelError,
} = require('./progress-events');

const {
  downloadFile,
  downloadResultVerifiedSha256,
  isAllowedDownloadUrl,
} = require('./download-helpers');
const { downloadFromSources } = require('./model-mirrors');

const {
  checkAiAddonSetupStatus,
  checkSpeakrsModelCache,
  checkSpeakrsRuntimeCache,
  getSpeakrsModelRevisionDir,
  getSpeakrsOrtRuntimeDir,
  getSpeakrsUninstallPaths,
  getLegacyDiarizationUninstallPaths,
  hasLegacyDiarizationLocalState,
  resolveSpeakrsCliPath,
  getPackagedSpeakrsCliPreflightError,
  getSpeakrsCliMissingMessage,
  bindFsMethod,
  loadManifest,
  updateManifestFeature,
  hashFileSha256,
  isPinnedSha256,
  getNativeSpeakrsModelDir,
  inspectNativeSpeakrsPath,
  validateSpeakrsModelTransport,
  createValidation,
  buildFeatureUpdates,
} = require('./manifest-store');
const { extractRuntimeArchive } = require('./archive-install');
const {
  createStoreRuntimeDownloadDisabledError,
  normalizeDistributionCapabilities,
} = require('../main/distribution-mode');
const {
  SPEAKRS_DIARIZATION_ENGINES,
  getSpeakrsExtractedRuntimeDllPins,
  getSpeakrsRequiredRuntimeLibraryNames,
  getSpeakrsSetupProgressCopy,
  resolveContainedSpeakrsPath,
} = require('./speakrs-pack-spec');

function resolveDiarizationSetupTarget({
  engine,
  modelId,
  manifest,
  catalog = AI_MODEL_CATALOG,
} = {}) {
  const requestedEngine = typeof engine === 'string' ? engine.trim().toLowerCase() : '';
  if (requestedEngine && !SPEAKRS_DIARIZATION_ENGINES.includes(requestedEngine)) {
    const error = new Error('Unknown speaker engine.');
    error.code = 'UNKNOWN_DIARIZATION_ENGINE';
    throw error;
  }

  const models = Array.isArray(catalog?.diarization?.models) ? catalog.diarization.models : [];
  const modelEngine = (model) => {
    if (!model) {
      return null;
    }
    if (SPEAKRS_DIARIZATION_ENGINES.includes(model.engine)) {
      return model.engine;
    }
    return model.runtime?.type === 'native-cli' ? 'speakrs' : null;
  };
  const firstModelForEngine = (targetEngine) => (
    models.find((candidate) => modelEngine(candidate) === targetEngine) || null
  );
  const requestedModelId = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : null;
  const requestedModel = requestedModelId ? getModelById('diarization', requestedModelId, catalog) : null;
  const manifestState = manifest?.features?.diarization || {};
  const manifestEngine = typeof manifestState.engine === 'string'
    ? manifestState.engine.trim().toLowerCase()
    : '';
  const manifestModel = typeof manifestState.modelId === 'string'
    ? getModelById('diarization', manifestState.modelId.trim(), catalog)
    : null;
  const defaultModelId = resolveModelId('diarization', null, catalog);
  const defaultModel = getModelById('diarization', defaultModelId, catalog) || models[0] || null;

  let selectedEngine = null;
  let selectedModel = null;
  if (requestedEngine) {
    selectedEngine = requestedEngine;
    selectedModel = requestedModel && modelEngine(requestedModel) === selectedEngine
      ? requestedModel
      : firstModelForEngine(selectedEngine);
  } else if (requestedModel) {
    selectedEngine = modelEngine(requestedModel);
    selectedModel = requestedModel;
  } else if (SPEAKRS_DIARIZATION_ENGINES.includes(manifestEngine) && firstModelForEngine(manifestEngine)) {
    selectedEngine = manifestEngine;
    selectedModel = manifestModel && modelEngine(manifestModel) === selectedEngine
      ? manifestModel
      : firstModelForEngine(selectedEngine);
  } else if (manifestModel) {
    selectedEngine = modelEngine(manifestModel);
    selectedModel = manifestModel;
  } else {
    selectedEngine = modelEngine(defaultModel);
    selectedModel = defaultModel;
  }

  if (!selectedEngine || !selectedModel) {
    const error = new Error('The selected speaker engine is not available in the model catalog.');
    error.code = 'DIARIZATION_ENGINE_UNAVAILABLE';
    throw error;
  }
  return { engine: selectedEngine, modelId: selectedModel.id };
}

function assertAiAddonUninstallPath(targetPath, userDataDir) {
  if (!targetPath || !userDataDir) {
    throw new Error('Speaker engine uninstall path is not configured.');
  }
  const resolvedTarget = path.resolve(targetPath);
  const allowedRoot = path.resolve(userDataDir, 'ai-addons');
  const relative = path.relative(allowedRoot, resolvedTarget);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Refusing to delete a path outside the local AI add-on directory.');
  }
}

function assertSafeUninstallAncestors(targetPath, userDataDir, fsModule = fs) {
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  if (!lstatSync) {
    return { missingAncestor: false };
  }
  const resolvedRoot = path.resolve(userDataDir);
  const resolvedParent = path.dirname(path.resolve(targetPath));
  const parentRel = path.relative(resolvedRoot, resolvedParent);
  if (!parentRel || parentRel === '.') {
    return { missingAncestor: false };
  }
  let current = resolvedRoot;
  for (const segment of parentRel.split(path.sep)) {
    if (!segment || segment === '.') {
      continue;
    }
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { missingAncestor: true };
      }
      throw error;
    }
    if (
      (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())
      || (typeof stat.isDirectory === 'function' && !stat.isDirectory())
    ) {
      throw new Error('Refusing to traverse a symlinked or non-directory local AI add-on path.');
    }
  }
  return { missingAncestor: false };
}

function bindFsRm(fsModule) {
  if (fsModule?.promises && typeof fsModule.promises.rm === 'function') {
    return (...args) => fsModule.promises.rm(...args);
  }
  if (typeof fsModule?.rm === 'function') {
    return (...args) => {
      const result = fsModule.rm(...args);
      return result && typeof result.then === 'function' ? result : Promise.resolve(result);
    };
  }
  const rmSync = bindFsMethod(fsModule, 'rmSync');
  if (!rmSync) {
    return null;
  }
  return async (targetPath, options) => {
    rmSync(targetPath, options);
  };
}

function bindFsAsyncOrSync(fsModule, asyncName, syncName) {
  if (fsModule?.promises && typeof fsModule.promises[asyncName] === 'function') {
    return (...args) => fsModule.promises[asyncName](...args);
  }
  const syncFn = bindFsMethod(fsModule, syncName);
  if (syncFn) {
    return async (...args) => syncFn(...args);
  }
  return null;
}

async function removePathsStrict(targetPaths, { userDataDir, fsModule = fs } = {}) {
  const rm = bindFsRm(fsModule);
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const unlink = bindFsAsyncOrSync(fsModule, 'unlink', 'unlinkSync');
  const rmdir = bindFsAsyncOrSync(fsModule, 'rmdir', 'rmdirSync');
  if (!rm) {
    throw new Error('File system does not support removing the previous speaker engine.');
  }
  for (const targetPath of targetPaths) {
    if (!targetPath) {
      continue;
    }
    assertAiAddonUninstallPath(targetPath, userDataDir);
    const ancestorCheck = assertSafeUninstallAncestors(targetPath, userDataDir, fsModule);
    if (ancestorCheck.missingAncestor) {
      continue;
    }
    let stat = null;
    try {
      stat = typeof lstatSync === 'function' ? lstatSync(targetPath) : null;
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    if (stat && typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
      if (!unlink && !rmdir) {
        throw new Error('File system does not support removing a replaced speaker-engine path.');
      }
      try {
        if (!unlink) {
          throw Object.assign(new Error('No unlink available.'), { code: 'EPERM' });
        }
        await unlink(targetPath);
      } catch (unlinkError) {
        if (unlinkError && (unlinkError.code === 'EPERM' || unlinkError.code === 'EISDIR') && rmdir) {
          await rmdir(targetPath);
        } else {
          throw unlinkError;
        }
      }
    } else {
      await rm(targetPath, { recursive: true, force: true });
    }
    if (existsSync?.(targetPath)) {
      throw new Error('The previous speaker engine could not be removed completely.');
    }
  }
}

async function uninstallSpeakrsLocalState({ userDataDir, fsModule = fs } = {}) {
  await removePathsStrict(getSpeakrsUninstallPaths(userDataDir), { userDataDir, fsModule });
}

async function cleanupLegacyDiarizationArtifacts({ userDataDir, fsModule = fs } = {}) {
  const removed = [];
  const errors = [];
  if (!userDataDir) {
    return { removed, errors };
  }
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  for (const targetPath of getLegacyDiarizationUninstallPaths(userDataDir)) {
    if (!targetPath) {
      continue;
    }
    try {
      assertAiAddonUninstallPath(targetPath, userDataDir);
      const ancestorCheck = assertSafeUninstallAncestors(targetPath, userDataDir, fsModule);
      if (ancestorCheck.missingAncestor) {
        continue;
      }
      let present = false;
      try {
        if (lstatSync) {
          lstatSync(targetPath);
          present = true;
        } else {
          present = Boolean(existsSync?.(targetPath));
        }
      } catch (_statError) {
        present = false;
      }
      if (!present) {
        continue;
      }
      await removePathsStrict([targetPath], { userDataDir, fsModule });
      removed.push(targetPath);
    } catch (error) {
      errors.push({ path: targetPath, message: error?.message || String(error) });
    }
  }
  return { removed, errors };
}

function removePathBestEffort(targetPath, fsModule = fs) {
  const rmSync = bindFsMethod(fsModule, 'rmSync');
  if (!targetPath || !rmSync) {
    return;
  }
  try {
    rmSync(targetPath, { recursive: true, force: true });
  } catch (_error) {
    // Attempt-owned staging/download cleanup must not mask the primary error.
  }
}

const TRANSIENT_WINDOWS_DIRECTORY_RENAME_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const WINDOWS_DIRECTORY_RENAME_ATTEMPTS = 3;
const WINDOWS_DIRECTORY_RENAME_RETRY_DELAY_MS = 25;

function waitForWindowsDirectoryRenameRetry() {
  return new Promise((resolve) => setTimeout(resolve, WINDOWS_DIRECTORY_RENAME_RETRY_DELAY_MS));
}

async function commitStagedDirectory(stagingDir, destinationDir, fsModule = fs, platform = process.platform) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const renameSync = bindFsMethod(fsModule, 'renameSync');
  const rmSync = bindFsMethod(fsModule, 'rmSync');
  if (!renameSync || !rmSync) {
    throw new Error('File system does not support atomically installing Speakrs artifacts.');
  }

  for (let attempt = 1; attempt <= WINDOWS_DIRECTORY_RENAME_ATTEMPTS; attempt += 1) {
    try {
      if (existsSync?.(destinationDir)) {
        rmSync(destinationDir, { recursive: true, force: true });
      }
      renameSync(stagingDir, destinationDir);
      return;
    } catch (error) {
      const canRetry = platform === 'win32'
        && TRANSIENT_WINDOWS_DIRECTORY_RENAME_CODES.has(error?.code)
        && attempt < WINDOWS_DIRECTORY_RENAME_ATTEMPTS;
      if (!canRetry) {
        throw error;
      }
      await waitForWindowsDirectoryRenameRetry();
    }
  }
}

async function validateStagedSpeakrsModelPack(stagingDir, files, fsModule = fs) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  for (const file of files) {
    const filePath = resolveContainedSpeakrsPath(stagingDir, file.path);
    if (!existsSync?.(filePath)) {
      throw new Error(`Speakrs model pack is missing a required file: ${file.path}.`);
    }
    const stats = fsModule.statSync(filePath);
    if (!stats || stats.isDirectory?.() || Number(stats.size) !== Number(file.sizeBytes)) {
      throw new Error(`Speakrs model pack contains an invalid required file: ${file.path}.`);
    }
    if (await hashFileSha256(filePath, fsModule) !== file.sha256) {
      throw new Error(`Speakrs model pack checksum does not match a required file: ${file.path}.`);
    }
  }
}

function ensureNativeSpeakrsDirectory(userDataDir, directory, fsModule) {
  const relative = path.relative(path.resolve(userDataDir), directory);
  let current = path.resolve(userDataDir);
  for (const component of relative.split(path.sep)) {
    current = path.join(current, component);
    try {
      fsModule.mkdirSync(current);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!inspectNativeSpeakrsPath(userDataDir, current, fsModule).isDirectory()) {
      throw new Error('Speakrs model directory is invalid.');
    }
  }
}

async function setupNativeSpeakrs({
  userDataDir, platform, arch, fsModule, catalog, artifact, modelId,
  now, downloader, emitProgress, cancelSignal, runtimeValidator, requiredDevice,
  withExclusiveDiskMutation, previousDiarizationState, hasLegacyState, onActivated,
}) {
  const cancelMessage = 'Speaker Identification setup was cancelled.';
  const runtimeCache = await checkSpeakrsRuntimeCache({ userDataDir, platform, arch, fsModule, catalog });
  if (!runtimeCache.valid) throw new Error(runtimeCache.reason);
  if (!validateSpeakrsModelTransport(artifact.modelPack, artifact.modelFiles)) {
    throw new Error('Speakrs direct-file metadata is incomplete.');
  }
  if (typeof runtimeValidator !== 'function') {
    throw new Error('Speakrs setup requires native runtime validation.');
  }
  const active = await checkSpeakrsModelCache({ userDataDir, platform, arch, fsModule, catalog, verifyChecksum: true });
  const installId = active.valid ? previousDiarizationState.speakrsInstallId : randomUUID().replaceAll('-', '');
  const destination = getNativeSpeakrsModelDir(userDataDir, artifact.revision, installId);
  const staging = active.valid ? null : `${destination}.install`;
  let ownsStaging = false;
  let promoted = false;
  let activated = false;
  try {
    if (staging) {
      ensureNativeSpeakrsDirectory(userDataDir, path.dirname(staging), fsModule);
      const cleanInterruptedAttempts = () => {
        throwIfAiAddonCanceled(cancelSignal, cancelMessage);
        const revisionDir = path.dirname(staging);
        for (const entry of fsModule.readdirSync(revisionDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || !/^[0-9a-f]{32}(?:\.install)?$/.test(entry.name)
              || entry.name === previousDiarizationState.speakrsInstallId) continue;
          fsModule.rmSync(path.join(revisionDir, entry.name), { recursive: true, force: true });
        }
      };
      if (typeof withExclusiveDiskMutation === 'function') {
        await withExclusiveDiskMutation(cleanInterruptedAttempts);
      } else {
        cleanInterruptedAttempts();
      }
      // The previous revision stays in place, so budget the entire candidate separately.
      if (typeof fsModule.statfsSync === 'function') {
        let statResult = null;
        try {
          statResult = fsModule.statfsSync(path.dirname(staging), { bigint: true });
        } catch (_statError) {
          statResult = null;
        }
        if (
          statResult
          && statResult.bsize != null
          && BigInt(statResult.bsize) > 0n
          && (statResult.bavail != null || statResult.bfree != null)
        ) {
          const blocks = statResult.bavail != null ? BigInt(statResult.bavail) : BigInt(statResult.bfree);
          const availableBytes = blocks * BigInt(statResult.bsize);
          const requiredBytes = artifact.modelPack.files.reduce((total, file) => total + BigInt(file.sizeBytes), 0n) + 1048576n;
          if (availableBytes < requiredBytes) {
            const shortfallBytes = Number(requiredBytes - availableBytes);
            const shortfallGb = Math.max(0.01, shortfallBytes / 1e9).toFixed(2);
            const error = new Error(
              `Not enough disk space to install the Speakrs models. Free ${shortfallGb} GB and retry.`,
            );
            error.code = 'INSUFFICIENT_DISK_SPACE';
            throw error;
          }
        }
      }
      fsModule.mkdirSync(staging);
      ownsStaging = true;
      let completedBytes = 0;
      const totalBytes = artifact.modelPack.files.reduce((total, file) => total + file.sizeBytes, 0);
      const emitDownload = (bytes, transfer = {}) => {
        const speedBytesPerSec = Number.isFinite(transfer.speedBytesPerSec) && transfer.speedBytesPerSec >= 0
          ? transfer.speedBytesPerSec
          : undefined;
        let etaSeconds = Number.isFinite(transfer.etaSeconds) && transfer.etaSeconds >= 0
          ? transfer.etaSeconds
          : undefined;
        if (speedBytesPerSec && speedBytesPerSec > 0 && totalBytes > 0) {
          const remaining = Math.max(0, totalBytes - bytes);
          etaSeconds = remaining === 0 ? 0 : Math.max(1, Math.ceil(remaining / speedBytesPerSec));
        }
        return emitSafeProgress(emitProgress, {
          feature: 'diarization',
          phase: 'downloading',
          status: 'downloading',
          message: 'Downloading Speaker Identification models…',
          percent: Math.round(bytes / totalBytes * 80),
          downloadedBytes: bytes,
          totalBytes,
          speedBytesPerSec,
          etaSeconds,
        });
      };
      for (const file of artifact.modelPack.files) {
        throwIfAiAddonCanceled(cancelSignal, cancelMessage);
        const filePath = resolveContainedSpeakrsPath(staging, file.path);
        ensureNativeSpeakrsDirectory(userDataDir, path.dirname(filePath), fsModule);
        emitDownload(completedBytes);
        const downloadResult = await downloadFromSources(downloader, {
          urls: file.downloadUrls || [file.downloadUrl],
          destinationPath: filePath,
          expectedSizeBytes: file.sizeBytes,
          expectedSha256: file.sha256,
          cancelSignal,
          onProgress: (progress) => emitDownload(completedBytes + (Number(progress?.downloaded) || 0), progress),
        });
        const stats = inspectNativeSpeakrsPath(userDataDir, filePath, fsModule);
        if (
          !stats.isFile()
          || stats.size !== file.sizeBytes
          || (!downloadResultVerifiedSha256(downloadResult, file.sha256)
            && await hashFileSha256(filePath, fsModule) !== file.sha256)
        ) {
          throw new Error(`Speakrs model file does not match the pinned size and checksum: ${file.path}.`);
        }
        completedBytes += file.sizeBytes;
      }
    }
    throwIfAiAddonCanceled(cancelSignal, cancelMessage);
    const result = await runtimeValidator({
      engine: 'speakrs',
      modelId,
      modelRef: getDiarizationModelRef(modelId, catalog),
      stagedModelsDir: staging || destination,
      requiredDevice,
      cancelSignal,
    });
    throwIfAiAddonCanceled(cancelSignal, cancelMessage);
    if (result?.status !== 'ready' || result.device !== requiredDevice) {
      throw new Error('Speakrs did not validate on the required accelerator.');
    }
    const activate = () => {
      throwIfAiAddonCanceled(cancelSignal, cancelMessage);
      if (staging) {
        fsModule.renameSync(staging, destination);
        promoted = true;
      }
      updateManifestFeature({
        userDataDir, feature: 'diarization', fsModule, catalog,
        updates: {
          ...buildFeatureUpdates({
            status: 'ready', modelId, engine: 'speakrs',
            validation: createValidation('ready', 'Speaker identification setup is ready.', now),
          }),
          speakrsInstallId: installId,
        },
      });
      activated = true;
      onActivated?.();
      const previousDir = getNativeSpeakrsModelDir(userDataDir, artifact.revision, previousDiarizationState.speakrsInstallId);
      if (previousDir && previousDir !== destination) removePathBestEffort(previousDir, fsModule);
    };
    if (typeof withExclusiveDiskMutation === 'function') {
      await withExclusiveDiskMutation(activate);
    } else {
      activate();
    }
    if (hasLegacyState) {
      const cleanup = await cleanupLegacyDiarizationArtifacts({ userDataDir, fsModule });
      if (cleanup.errors.length > 0) {
        emitSafeProgress(emitProgress, {
          feature: 'diarization', phase: 'warning',
          message: 'Speakrs is ready. Retry setup to finish removing old speaker files.',
        });
      }
    }
    emitSafeProgress(emitProgress, {
      feature: 'diarization', phase: 'ready', status: 'ready',
      message: 'Speaker Identification setup is ready.', modelId, percent: 100,
    });
  } finally {
    if (ownsStaging) removePathBestEffort(staging, fsModule);
    if (promoted && !activated) removePathBestEffort(destination, fsModule);
  }
}

async function installSpeakrsArtifacts({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  emitProgress,
  downloader = downloadFile,
  extractor = extractRuntimeArchive,
  cancelSignal,
  replacement = null,
  distributionMode = null,
} = {}) {
  throwIfAiAddonCanceled(cancelSignal, 'Speaker Identification setup was cancelled.');
  const artifact = getSpeakrsSetupArtifactsForPlatform(platform, arch, catalog);
  const modelPack = artifact?.modelPack;
  if (!artifact || !modelPack || !Array.isArray(artifact.modelFiles) || artifact.modelFiles.length === 0) {
    throw new Error('No Speakrs model pack is available for this platform.');
  }
  if (!normalizeDistributionCapabilities(distributionMode).allowsRuntimeCodeDownload && Array.isArray(artifact.runtimeArtifacts) && artifact.runtimeArtifacts.length > 0) {
    throw createStoreRuntimeDownloadDisabledError('Downloading speaker runtime libraries is disabled in Store builds.');
  }
  if (
    !modelPack.fileName
    || !modelPack.downloadUrl
    || !modelPack.archiveFormat
    || !isPinnedSha256(modelPack.sha256)
    || !Number(modelPack.sizeBytes)
  ) {
    throw new Error('Speakrs model-pack archive metadata is incomplete.');
  }
  if (!isAllowedDownloadUrl(modelPack.downloadUrl)) {
    throw new Error('Speakrs model-pack archive host is not allowed.');
  }
  for (const file of artifact.modelFiles) {
    resolveContainedSpeakrsPath(getSpeakrsModelRevisionDir(userDataDir, artifact.revision), file.path);
    if (!file.fileName || !Number(file.sizeBytes) || !isPinnedSha256(file.sha256)) {
      throw new Error(`Speakrs model file metadata is incomplete: ${file.path || file.fileName}.`);
    }
  }
  for (const runtimeArtifact of artifact.runtimeArtifacts) {
    if (!runtimeArtifact.fileName || !runtimeArtifact.downloadUrl || !isPinnedSha256(runtimeArtifact.sha256)) {
      throw new Error('Speakrs runtime artifact metadata is incomplete.');
    }
    if (!isAllowedDownloadUrl(runtimeArtifact.downloadUrl)) {
      throw new Error('Speakrs runtime artifact host is not allowed.');
    }
  }
  const expectedDllPins = getSpeakrsExtractedRuntimeDllPins(artifact.runtimeArtifacts, platform, arch);
  // Only the legacy Windows ORT pack carried a private runtime. Linux Speakrs
  // is driver-only (H-7) and has no extracted runtime.
  if (platform === 'win32' && arch === 'x64' && !expectedDllPins) {
    throw new Error('Speakrs runtime artifact metadata is incomplete.');
  }

  const existingPack = await checkSpeakrsModelCache({
    userDataDir,
    platform,
    arch,
    fsModule,
    catalog,
    verifyChecksum: true,
  });
  const existingRuntime = await checkSpeakrsRuntimeCache({
    userDataDir,
    platform,
    arch,
    fsModule,
    catalog,
    verifyChecksum: true,
  });
  if (existingPack.valid && existingRuntime.valid) {
    return { packCache: existingPack, runtimeCache: existingRuntime };
  }

  const mkdirSync = bindFsMethod(fsModule, 'mkdirSync');
  const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');
  const revisionDir = getSpeakrsModelRevisionDir(userDataDir, artifact.revision);
  const runtimeDir = getSpeakrsOrtRuntimeDir(userDataDir);
  const attemptId = `${process.pid}-${Date.now()}`;
  const modelStagingDir = existingPack.valid ? null : `${revisionDir}.install-${attemptId}`;
  const runtimeStagingDir = existingRuntime.valid ? null : `${runtimeDir}.install-${attemptId}`;
  const modelDownloadPath = `${revisionDir}.${modelPack.fileName}.download-${attemptId}`;
  const runtimeDownloadPaths = [];
  const downloads = [
    ...(existingPack.valid ? [] : [{ kind: 'model', file: modelPack }]),
    ...(existingRuntime.valid ? [] : artifact.runtimeArtifacts.map((file) => ({ kind: 'runtime', file }))),
  ];
  const totalBytes = downloads.reduce((total, item) => total + (Number(item.file.sizeBytes) || 0), 0);
  let completedBytes = 0;
  const committedPaths = [];
  try {
    removePathBestEffort(modelStagingDir, fsModule);
    removePathBestEffort(runtimeStagingDir, fsModule);
    if (modelStagingDir) {
      mkdirSync?.(modelStagingDir, { recursive: true });
    }
    if (runtimeStagingDir) {
      mkdirSync?.(runtimeStagingDir, { recursive: true });
    }
    for (let index = 0; index < downloads.length; index += 1) {
      throwIfAiAddonCanceled(cancelSignal, 'Speaker Identification setup was cancelled.');
      const item = downloads[index];
      const tempPath = item.kind === 'model'
        ? modelDownloadPath
        : `${runtimeDir}.${item.file.fileName}.download-${attemptId}`;
      if (item.kind === 'runtime') {
        runtimeDownloadPaths.push(tempPath);
      }
      mkdirSync?.(path.dirname(tempPath), { recursive: true });
      const progressCopy = getSpeakrsSetupProgressCopy(item.file);
      emitSafeProgress(emitProgress, {
        feature: 'diarization',
        phase: 'downloading',
        message: progressCopy.downloading,
        percent: totalBytes ? Math.round((completedBytes / totalBytes) * 80) : Math.round((index / downloads.length) * 80),
      });
      const downloadResult = await downloader({
        url: item.file.downloadUrl,
        destinationPath: tempPath,
        expectedSizeBytes: item.file.sizeBytes,
        expectedSha256: item.file.sha256,
        cancelSignal,
        onProgress: (progress) => {
          const speedBytesPerSec = Number.isFinite(progress?.speedBytesPerSec) && progress.speedBytesPerSec >= 0
            ? progress.speedBytesPerSec
            : undefined;
          let etaSeconds = Number.isFinite(progress?.etaSeconds) && progress.etaSeconds >= 0
            ? progress.etaSeconds
            : undefined;
          const aggregateDownloaded = completedBytes + (progress?.downloaded || 0);
          if (speedBytesPerSec && speedBytesPerSec > 0 && totalBytes > 0) {
            const remaining = Math.max(0, totalBytes - aggregateDownloaded);
            etaSeconds = remaining === 0 ? 0 : Math.max(1, Math.ceil(remaining / speedBytesPerSec));
          }
          return emitSafeProgress(emitProgress, {
            feature: 'diarization',
            phase: 'downloading',
            message: progressCopy.downloading,
            percent: totalBytes
              ? Math.round((aggregateDownloaded / totalBytes) * 80)
              : Math.round(((index + ((progress?.percent || 0) / 100)) / downloads.length) * 80),
            downloadedBytes: progress?.downloaded,
            totalBytes: progress?.total || item.file.sizeBytes || totalBytes,
            speedBytesPerSec,
            etaSeconds,
          });
        },
      });
      // downloadFile already full-hashed this exact file against the pin; any
      // other downloader gets the full hash here.
      const actualSha256 = downloadResultVerifiedSha256(downloadResult, item.file.sha256)
        ? item.file.sha256
        : await hashFileSha256(tempPath, fsModule);
      if (actualSha256 !== item.file.sha256) {
        throw new Error(`Speakrs download checksum does not match the pinned checksum: ${item.file.fileName}.`);
      }
      emitSafeProgress(emitProgress, {
        feature: 'diarization',
        phase: 'extracting',
        message: progressCopy.installing,
        percent: 85,
      });
      await extractor(
        tempPath,
        item.kind === 'model' ? modelStagingDir : runtimeStagingDir,
        item.file.archiveFormat,
        {
          cancelSignal,
          includeFileNames: item.kind === 'runtime' ? item.file.keepFileNames : null,
        },
      );
      throwIfAiAddonCanceled(cancelSignal, 'Speaker Identification setup was cancelled.');
      completedBytes += Number(item.file.sizeBytes) || 0;
    }
    if (modelStagingDir) {
      await validateStagedSpeakrsModelPack(modelStagingDir, artifact.modelFiles, fsModule);
    }
    if (runtimeStagingDir) {
      if (!expectedDllPins) {
        throw new Error('Speakrs runtime artifact metadata is incomplete.');
      }
      const runtimeFiles = {};
      for (const name of getSpeakrsRequiredRuntimeLibraryNames(platform, arch)) {
        const pin = expectedDllPins[name];
        const filePath = path.join(runtimeStagingDir, name);
        const stats = fsModule.statSync(filePath);
        if (!stats || stats.isDirectory?.() || Number(stats.size) !== pin.sizeBytes) {
          throw new Error(`Speakrs runtime archive did not provide a valid ${name}.`);
        }
        const actualSha256 = await hashFileSha256(filePath, fsModule);
        if (actualSha256 !== pin.sha256) {
          throw new Error(`Speakrs runtime DLL checksum does not match the pinned checksum: ${name}.`);
        }
        runtimeFiles[name] = {
          sizeBytes: pin.sizeBytes,
          sha256: pin.sha256,
        };
      }
      fsModule.writeFileSync(path.join(runtimeStagingDir, 'install.json'), `${JSON.stringify({
        artifacts: artifact.runtimeArtifacts.map((entry) => ({ id: entry.id, sha256: entry.sha256 })),
        files: runtimeFiles,
      }, null, 2)}\n`);
    }
    throwIfAiAddonCanceled(cancelSignal, 'Speaker Identification setup was cancelled.');
    if (modelStagingDir) {
      await commitStagedDirectory(modelStagingDir, revisionDir, fsModule, platform);
      committedPaths.push(revisionDir);
      if (replacement) {
        replacement.model = true;
      }
    }
    if (runtimeStagingDir) {
      await commitStagedDirectory(runtimeStagingDir, runtimeDir, fsModule, platform);
      committedPaths.push(runtimeDir);
      if (replacement) {
        replacement.runtime = true;
      }
    }
  } catch (error) {
    if (!isAiAddonCancelError(error)) {
      for (const committedPath of committedPaths) {
        removePathBestEffort(committedPath, fsModule);
      }
    }
    throw error;
  } finally {
    removePathBestEffort(modelStagingDir, fsModule);
    removePathBestEffort(runtimeStagingDir, fsModule);
    for (const downloadPath of [modelDownloadPath, ...runtimeDownloadPaths]) {
      for (const candidatePath of [downloadPath, `${downloadPath}.meta.json`]) {
        if (unlinkSync && fsModule.existsSync?.(candidatePath)) {
          try {
            unlinkSync(candidatePath);
          } catch (_error) {
            removePathBestEffort(candidatePath, fsModule);
          }
        }
      }
    }
  }

  const packCache = await checkSpeakrsModelCache({
    userDataDir,
    platform,
    arch,
    fsModule,
    catalog,
    verifyChecksum: true,
  });
  const runtimeCache = await checkSpeakrsRuntimeCache({
    userDataDir,
    platform,
    arch,
    fsModule,
    catalog,
    verifyChecksum: true,
  });
  if (!packCache.valid) {
    throw new Error(packCache.reason || 'Speakrs model pack installation did not complete.');
  }
  if (!runtimeCache.valid) {
    throw new Error(runtimeCache.reason || 'Speakrs runtime installation did not complete.');
  }
  return { packCache, runtimeCache };
}

async function validateDiarizationSetup({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  now = () => new Date().toISOString(),
  emitProgress,
  runtimeValidator,
  cancelSignal,
  env = process.env,
  resourcesPath = process.resourcesPath,
  distributionMode = null,
  cudaStatus = null,
  summaryCudaStatus = null,
} = {}) {
  throwIfAiAddonCanceled(cancelSignal, 'Speaker Identification setup was cancelled.');
  emitSafeProgress(emitProgress, {
    feature: 'diarization',
    phase: 'validating',
    message: 'Checking Speaker Identification setup…',
    percent: 85,
  });

  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  const selected = resolveDiarizationSetupTarget({
    engine: manifest.features.diarization.engine,
    modelId: manifest.features.diarization.modelId,
    manifest,
    catalog,
  });
  const modelId = selected.modelId;
  const engine = selected.engine;
  const availability = getDiarizationAvailability(platform, arch, { cudaStatus, summaryCudaStatus });
  let status = 'ready';
  let message = 'Speaker identification setup is ready.';
  let error = null;

  if (!availability.supported) {
    status = 'unsupported';
    message = availability.reason;
    error = availability.reason;
  } else {
    const packCache = await checkSpeakrsModelCache({
      userDataDir,
      platform,
      arch,
      fsModule,
      catalog,
      verifyChecksum: true,
    });
    const runtimeCache = await checkSpeakrsRuntimeCache({
      userDataDir,
      platform,
      arch,
      fsModule,
      catalog,
      verifyChecksum: true,
    });
    const cliPath = resolveSpeakrsCliPath({ platform, env, fsModule, resourcesPath });
    if (!packCache.valid) {
      status = packCache.validationStatus === 'error' ? 'error' : 'notConfigured';
      message = packCache.reason || 'Speakrs model pack is not installed.';
      error = message;
    } else if (!runtimeCache.valid) {
      status = 'notConfigured';
      message = runtimeCache.reason || 'Speakrs runtime is not installed.';
      error = message;
    } else if (!cliPath) {
      status = 'error';
      message = getSpeakrsCliMissingMessage(env);
      error = message;
    } else if (typeof runtimeValidator === 'function') {
      try {
        await runtimeValidator({
          engine,
          modelId,
          modelRef: getDiarizationModelRef(modelId, catalog),
          packCache,
          runtimeCache,
          requiredDevice: availability.runtimeDevice || null,
          cancelSignal,
        });
      } catch (runtimeError) {
        if (isAiAddonCancelError(runtimeError)) {
          throw runtimeError;
        }
        status = 'error';
        message = runtimeError.message || 'Speaker Identification runtime validation failed.';
        error = message;
      }
    }
  }

  updateManifestFeature({
    userDataDir,
    feature: 'diarization',
    fsModule,
    catalog,
    updates: buildFeatureUpdates({
      status,
      modelId,
      engine,
      validation: createValidation(status, message, now),
      error,
    }),
  });

  emitSafeProgress(emitProgress, {
    feature: 'diarization',
    phase: status,
    status,
    message,
    modelId,
    percent: status === 'ready' ? 100 : undefined,
  });

  return checkAiAddonSetupStatus({
    userDataDir,
    platform,
    arch,
    fsModule,
    catalog,
    env,
    cudaStatus,
    summaryCudaStatus,
    distributionMode,
    resourcesPath,
  });
}

async function assertSpeakrsLocalPreflight({
  userDataDir,
  platform,
  arch,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  env = process.env,
  resourcesPath,
} = {}) {
  const packagedCliError = getPackagedSpeakrsCliPreflightError({
    engine: 'speakrs',
    env,
    platform,
    resourcesPath,
    fsModule,
    applyQaOverride: false,
  });
  if (packagedCliError) {
    throw packagedCliError;
  }
  const artifact = getSpeakrsSetupArtifactsForPlatform(platform, arch, catalog);
  if (
    !artifact
    || !artifact.modelPack
    || !artifact.modelPack.fileName
    || !isPinnedSha256(artifact.modelPack.sha256)
    || !Number(artifact.modelPack.sizeBytes)
    || !Array.isArray(artifact.modelFiles)
    || artifact.modelFiles.length === 0
  ) {
    throw new Error('Speakrs model-pack archive metadata is incomplete.');
  }
  if (platform === 'win32' && arch === 'x64' && !getSpeakrsExtractedRuntimeDllPins(artifact.runtimeArtifacts, platform, arch)) {
    throw new Error('Speakrs runtime artifact metadata is incomplete.');
  }
  getSpeakrsModelRevisionDir(userDataDir, artifact.revision);
  getSpeakrsOrtRuntimeDir(userDataDir);
  for (const file of artifact.modelFiles) {
    resolveContainedSpeakrsPath(getSpeakrsModelRevisionDir(userDataDir, artifact.revision), file.path);
  }
}

async function setupDiarizationAddon({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  engine,
  modelId,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  now = () => new Date().toISOString(),
  emitProgress,
  runtimeValidator,
  downloader = downloadFile,
  extractor = extractRuntimeArchive,
  cancelSignal,
  withExclusiveDiskMutation,
  onActivated,
  env = process.env,
  resourcesPath = process.resourcesPath,
  distributionMode = null,
  cudaStatus = null,
  summaryCudaStatus = null,
} = {}) {
  throwIfAiAddonCanceled(cancelSignal, 'Speaker Identification setup was cancelled.');
  emitSafeProgress(emitProgress, {
    feature: 'diarization',
    phase: 'validating',
    message: 'Checking Speaker Identification setup…',
    percent: 0,
  });

  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  let selected;
  try {
    selected = resolveDiarizationSetupTarget({ engine, modelId, manifest, catalog });
  } catch (selectionError) {
    const message = selectionError.message || 'Unknown speaker engine.';
    updateManifestFeature({
      userDataDir,
      feature: 'diarization',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status: 'error',
        modelId: resolveModelId('diarization', modelId, catalog),
        validation: createValidation('error', message, now),
        error: message,
      }),
    });
    emitSafeProgress(emitProgress, { feature: 'diarization', phase: 'error', status: 'error', message });
    return checkAiAddonSetupStatus({ userDataDir, platform, arch, fsModule, catalog, env, cudaStatus, summaryCudaStatus, distributionMode, resourcesPath });
  }
  const selectedModelId = selected.modelId;
  const selectedEngine = selected.engine;
  const availability = getDiarizationAvailability(platform, arch, { cudaStatus, summaryCudaStatus });
  const previousDiarizationState = manifest.features.diarization;
  const speakrsReplacement = { model: false, runtime: false };

  function buildSpeakrsCancellationUpdates(message) {
    const artifactsChanged = speakrsReplacement.model || speakrsReplacement.runtime;
    if (!artifactsChanged && previousDiarizationState.engine === selectedEngine) {
      return {
        ...previousDiarizationState,
      };
    }
    return buildFeatureUpdates({
      status: 'notConfigured',
      modelId: selectedModelId,
      engine: selectedEngine,
      validation: createValidation('notConfigured', message, now),
      error: null,
    });
  }

  function markDiarizationError(message) {
    updateManifestFeature({
      userDataDir,
      feature: 'diarization',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status: 'error',
        modelId: selectedModelId,
        engine: selectedEngine,
        validation: createValidation('error', message, now),
        error: message,
      }),
    });
    emitSafeProgress(emitProgress, { feature: 'diarization', phase: 'error', status: 'error', message, modelId: selectedModelId });
    return checkAiAddonSetupStatus({ userDataDir, platform, arch, fsModule, catalog, env, cudaStatus, summaryCudaStatus, distributionMode, resourcesPath });
  }

  if (!availability.supported) {
    const message = availability.reason;
    updateManifestFeature({
      userDataDir,
      feature: 'diarization',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status: 'unsupported',
        modelId: selectedModelId,
        engine: selectedEngine,
        validation: createValidation('unsupported', message, now),
        error: message,
      }),
    });
    emitSafeProgress(emitProgress, { feature: 'diarization', phase: 'unsupported', status: 'unsupported', message, modelId: selectedModelId });
    return checkAiAddonSetupStatus({ userDataDir, platform, arch, fsModule, catalog, env, cudaStatus, summaryCudaStatus, distributionMode, resourcesPath });
  }

  const packagedCliError = getPackagedSpeakrsCliPreflightError({
    engine: selectedEngine,
    env,
    platform,
    resourcesPath,
    fsModule,
    applyQaOverride: false,
  });

  const nativeArtifact = getSpeakrsSetupArtifactsForPlatform(platform, arch, catalog);
  const hasLegacyState = hasLegacyDiarizationLocalState({ userDataDir, fsModule });
  if (nativeArtifact?.modelPack?.transport === 'files') {
    try {
      if (packagedCliError) throw packagedCliError;
      if (!resolveSpeakrsCliPath({ platform, env, fsModule, resourcesPath })) {
        throw new Error(getSpeakrsCliMissingMessage(env));
      }
      await setupNativeSpeakrs({
        userDataDir, platform, arch, fsModule, catalog, artifact: nativeArtifact, modelId: selectedModelId,
        now, downloader, emitProgress, cancelSignal, runtimeValidator,
        requiredDevice: nativeArtifact.runtime.modeByPlatform[`${platform}-${arch}`],
        withExclusiveDiskMutation, previousDiarizationState,
        hasLegacyState, onActivated,
      });
    } catch (error) {
      const canceled = isAiAddonCancelError(error);
      emitSafeProgress(emitProgress, {
        feature: 'diarization', phase: canceled ? 'cancelled' : 'error',
        status: canceled ? 'notConfigured' : 'error',
        message: canceled ? 'Speaker Identification setup was cancelled. Partial downloads were removed.' : error.message,
        modelId: selectedModelId,
      });
      if (!canceled) throw error;
    }
    return checkAiAddonSetupStatus({ userDataDir, platform, arch, fsModule, catalog, env, cudaStatus, summaryCudaStatus, distributionMode, resourcesPath });
  }

  if (hasLegacyState) {
    try {
      await assertSpeakrsLocalPreflight({
        userDataDir,
        platform,
        arch,
        fsModule,
        catalog,
        env,
        resourcesPath,
      });
    } catch (preflightError) {
      emitSafeProgress(emitProgress, {
        feature: 'diarization',
        phase: 'error',
        message: preflightError.message,
        modelId: previousDiarizationState.modelId,
      });
      throw preflightError;
    }
    const mutateLegacyCleanup = async () => {
      throwIfAiAddonCanceled(cancelSignal, 'Speaker Identification setup was cancelled.');
      await cleanupLegacyDiarizationArtifacts({ userDataDir, fsModule });
      updateManifestFeature({
        userDataDir,
        feature: 'diarization',
        fsModule,
        catalog,
        updates: buildFeatureUpdates({
          status: 'downloading',
          modelId: selectedModelId,
          engine: selectedEngine,
          validation: createValidation('downloading', 'Speakrs speaker model download started.', now),
          error: null,
        }),
      });
    };
    if (typeof withExclusiveDiskMutation === 'function') {
      await withExclusiveDiskMutation(mutateLegacyCleanup);
    } else {
      await mutateLegacyCleanup();
    }
  } else if (packagedCliError) {
    return markDiarizationError(packagedCliError.message);
  }

  updateManifestFeature({
    userDataDir,
    feature: 'diarization',
    fsModule,
    catalog,
    updates: buildFeatureUpdates({
      status: 'downloading',
      modelId: selectedModelId,
      engine: selectedEngine,
      validation: createValidation('downloading', 'Speakrs speaker model download started.', now),
      error: null,
    }),
  });

  try {
    await installSpeakrsArtifacts({
      userDataDir,
      platform,
      arch,
      fsModule,
      catalog,
      emitProgress,
      downloader,
      extractor,
      cancelSignal,
      replacement: speakrsReplacement,
      distributionMode,
    });
  } catch (installError) {
    if (isAiAddonCancelError(installError)) {
      const message = 'Speaker Identification setup was cancelled. Partial downloads were removed.';
      updateManifestFeature({
        userDataDir,
        feature: 'diarization',
        fsModule,
        catalog,
        updates: buildSpeakrsCancellationUpdates(message),
      });
      emitSafeProgress(emitProgress, { feature: 'diarization', phase: 'cancelled', status: 'notConfigured', message, modelId: selectedModelId, percent: 0 });
      return checkAiAddonSetupStatus({ userDataDir, platform, arch, fsModule, catalog, env, cudaStatus, summaryCudaStatus, distributionMode, resourcesPath });
    }
    return markDiarizationError(installError.message || 'Speakrs speaker setup failed.');
  }

  try {
    throwIfAiAddonCanceled(cancelSignal, 'Speaker Identification setup was cancelled.');
    return await validateDiarizationSetup({
      userDataDir,
      platform,
      arch,
      fsModule,
      catalog,
      now,
      emitProgress,
      runtimeValidator,
      cancelSignal,
      env,
      resourcesPath,
      distributionMode,
      cudaStatus,
      summaryCudaStatus,
    });
  } catch (validationError) {
    if (!isAiAddonCancelError(validationError)) {
      throw validationError;
    }
    const message = 'Speaker Identification setup was cancelled. Partial downloads were removed.';
    updateManifestFeature({
      userDataDir,
      feature: 'diarization',
      fsModule,
      catalog,
      updates: buildSpeakrsCancellationUpdates(message),
    });
    emitSafeProgress(emitProgress, { feature: 'diarization', phase: 'cancelled', status: 'notConfigured', message, modelId: selectedModelId, percent: 0 });
    return checkAiAddonSetupStatus({ userDataDir, platform, arch, fsModule, catalog, env, cudaStatus, summaryCudaStatus, distributionMode, resourcesPath });
  }
}

async function removeDiarizationSetup({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  now = () => new Date().toISOString(),
  emitProgress,
  env = process.env,
  resourcesPath = process.resourcesPath,
  distributionMode = null,
  cudaStatus = null,
  summaryCudaStatus = null,
} = {}) {
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  const selected = resolveDiarizationSetupTarget({
    engine: manifest.features.diarization.engine,
    modelId: manifest.features.diarization.modelId,
    manifest,
    catalog,
  });
  const modelId = selected.modelId;
  const engine = selected.engine;
  emitSafeProgress(emitProgress, {
    feature: 'diarization',
    phase: 'removing',
    message: 'Removing Speaker Identification setup…',
    modelId,
  });

  await uninstallSpeakrsLocalState({ userDataDir, fsModule });
  await cleanupLegacyDiarizationArtifacts({ userDataDir, fsModule });

  updateManifestFeature({
    userDataDir,
    feature: 'diarization',
    fsModule,
    catalog,
    updates: buildFeatureUpdates({
      status: 'notConfigured',
      modelId,
      engine,
      speakerCount: 'auto',
      validation: createValidation('notConfigured', 'Speaker identification setup was removed.', now),
      error: null,
    }),
  });

  emitSafeProgress(emitProgress, {
    feature: 'diarization',
    phase: 'notConfigured',
    status: 'notConfigured',
    message: 'Speaker Identification setup was removed.',
    modelId,
  });

  return checkAiAddonSetupStatus({ userDataDir, platform, arch, fsModule, catalog, env, cudaStatus, summaryCudaStatus, distributionMode, resourcesPath });
}

module.exports = {
  cleanupLegacyDiarizationArtifacts,
  setupDiarizationAddon,
  validateDiarizationSetup,
  removeDiarizationSetup,
  resolveDiarizationSetupTarget,
  uninstallSpeakrsLocalState,
};
