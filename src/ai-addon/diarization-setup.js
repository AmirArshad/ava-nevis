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

const { renameWithRetrySync } = require('../main-process/rename-retry');
const { formatBytesRoundedUp } = require('../renderer/formatters');
const {
  downloadResultVerifiedSha256,
} = require('./download-helpers');
const { createResumeReport, downloadKept, forgetParts, getSavedBytes } = require('./download-parts');
const { downloadFromSources } = require('./model-mirrors');

const {
  checkAiAddonSetupStatus,
  checkSpeakrsModelCache,
  checkSpeakrsRuntimeCache,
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
  getNativeSpeakrsModelDir,
  inspectNativeSpeakrsPath,
  validateSpeakrsModelTransport,
  createValidation,
  buildFeatureUpdates,
} = require('./manifest-store');
const {
  SPEAKRS_DIARIZATION_ENGINES,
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

const listSpeakrsDownloads = (artifact) => (artifact?.modelPack?.files || [])
  .map((file) => ({ ...file, urls: file.downloadUrls || [file.downloadUrl] }));

function describeCancelledSetup({ userDataDir, artifact, fsModule }) {
  return getSavedBytes({ userDataDir, files: listSpeakrsDownloads(artifact), fsModule }) > 0
    ? 'Paused. Resume where you left off.' : 'Speaker Identification setup was canceled.';
}

async function setupNativeSpeakrs({
  userDataDir, platform, arch, fsModule, catalog, artifact, modelId,
  now, downloader, emitProgress, cancelSignal, runtimeValidator, requiredDevice,
  withExclusiveDiskMutation, previousDiarizationState, hasLegacyState, onActivated,
}) {
  const cancelMessage = 'Speaker Identification setup was canceled.';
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
  const downloads = listSpeakrsDownloads(artifact);
  const savedBytes = staging ? getSavedBytes({ userDataDir, files: downloads, fsModule }) : 0;
  const resume = createResumeReport({ savedBytes, emit: (event) => emitProgress?.(event) });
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
          const requiredBytes = artifact.modelPack.files.reduce((total, file) => total + BigInt(file.sizeBytes), 0n) + 1048576n - BigInt(savedBytes);
          if (availableBytes < requiredBytes) {
            const shortfallBytes = Number(requiredBytes - availableBytes);
            const error = new Error(
              `Not enough disk space to install the Speakrs models. Free ${formatBytesRoundedUp(shortfallBytes)} and retry.`,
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
        return emitSafeProgress(resume.emit, {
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
      const unreachableSources = new Set();
      for (const file of artifact.modelPack.files) {
        throwIfAiAddonCanceled(cancelSignal, cancelMessage);
        const filePath = resolveContainedSpeakrsPath(staging, file.path);
        ensureNativeSpeakrsDirectory(userDataDir, path.dirname(filePath), fsModule);
        emitDownload(completedBytes);
        const downloadResult = await downloadFromSources(downloader, {
          userDataDir,
          onStartedAgain: resume.onStartedAgain,
          urls: file.downloadUrls || [file.downloadUrl],
          unreachableSources,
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
        renameWithRetrySync(staging, destination, fsModule);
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
      forgetParts({ userDataDir, files: downloads, fsModule });
      onActivated?.();
      const previousDir = getNativeSpeakrsModelDir(userDataDir, artifact.revision, previousDiarizationState.speakrsInstallId);
      if (previousDir && previousDir !== destination) removePathBestEffort(previousDir, fsModule);
    };
    if (typeof withExclusiveDiskMutation === 'function') {
      // The download is done and checked: wait for other work instead of losing it.
      await withExclusiveDiskMutation(activate, { waitForWork: true });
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
  throwIfAiAddonCanceled(cancelSignal, 'Speaker Identification setup was canceled.');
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
  const availability = getDiarizationAvailability(platform, arch, { cudaStatus, summaryCudaStatus, distributionMode });
  let status = 'ready';
  let message = 'Speaker identification setup is ready.';
  let error = null;
  let gpuNotRead = Boolean(availability.gpuNotRead);

  if (!availability.supported) {
    status = availability.gpuNotRead ? 'error' : 'unsupported';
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
        if (runtimeError?.gpuNotRead === true) {
          gpuNotRead = true;
        }
        status = 'error';
        message = runtimeError.message || 'Speaker Identification runtime validation failed.';
        error = message;
      }
    }
  }

  // Without a reading of the GPU nothing was checked, so the saved state stays.
  if (!gpuNotRead) {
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
  }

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
  downloader = downloadKept,
  cancelSignal,
  withExclusiveDiskMutation,
  onActivated,
  env = process.env,
  resourcesPath = process.resourcesPath,
  distributionMode = null,
  cudaStatus = null,
  summaryCudaStatus = null,
} = {}) {
  throwIfAiAddonCanceled(cancelSignal, 'Speaker Identification setup was canceled.');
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
  const availability = getDiarizationAvailability(platform, arch, { cudaStatus, summaryCudaStatus, distributionMode });
  const previousDiarizationState = manifest.features.diarization;

  if (!availability.supported) {
    const message = availability.reason;
    const status = availability.gpuNotRead ? 'error' : 'unsupported';
    if (!availability.gpuNotRead) {
      updateManifestFeature({
        userDataDir,
        feature: 'diarization',
        fsModule,
        catalog,
        updates: buildFeatureUpdates({
          status,
          modelId: selectedModelId,
          engine: selectedEngine,
          validation: createValidation(status, message, now),
          error: message,
        }),
      });
    }
    emitSafeProgress(emitProgress, { feature: 'diarization', phase: status, status, message, modelId: selectedModelId });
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
      message: canceled ? describeCancelledSetup({ userDataDir, artifact: nativeArtifact, fsModule }) : error.message,
      modelId: selectedModelId,
    });
    if (!canceled) throw error;
  }
  return checkAiAddonSetupStatus({ userDataDir, platform, arch, fsModule, catalog, env, cudaStatus, summaryCudaStatus, distributionMode, resourcesPath });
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

  forgetParts({ userDataDir, files: listSpeakrsDownloads(getSpeakrsSetupArtifactsForPlatform(platform, arch, catalog)), fsModule });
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
