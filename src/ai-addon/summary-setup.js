'use strict';

const fs = require('fs');
const path = require('path');
const { getSummaryModelFit } = require('./summary-device-fit');
const { SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE } = require('../main-process/ai-progress-helpers');

const {
  AI_MODEL_CATALOG,
  getCompatibleLegacySummaryRuntimes,
  getKnownSummaryModelById,
  getRetiredSummaryModelById,
  getSummaryArtifactForPlatform,
  getSummaryAvailability,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeCudaMajor,
  resolveModelId,
} = require('../ai-addon-state');

const {
  emitSafeProgress,
  clampPercent,
  clampBytes,
  throwIfAiAddonCanceled,
  isAiAddonCancelError,
} = require('./progress-events');

const {
  downloadFile,
  downloadHuggingFaceSummaryArtifact,
  downloadResultVerifiedSha256,
  isHuggingFaceSummaryArtifact,
} = require('./download-helpers');

const {
  checkAiAddonSetupStatus,
  checkSummaryModelCache,
  checkSummaryRuntimeCache,
  getSummaryArtifactPath,
  getSummaryArtifactFilePaths,
  getSummaryModelCacheDir,
  getSummaryRuntimeArchivePath,
  getSummaryRuntimeDir,
  getSharedSummaryRuntimeDir,
  getLegacySummaryRuntimeDir,
  hasOtherActiveSummaryRuntimeReference,
  getSummaryStorageFit,
  getSummaryRuntimeExecutablePath,
  bindFsMethod,
  updateManifestFeature,
  loadManifest,
  saveAiAddonManifest,
  getSummaryRuntimeExtractDir,
  getSummaryRuntimeArchiveDir,
  hashFileSha256,
  validateSummaryRuntimeArtifact,
  getSummaryRuntimeRequiredFiles,
  validatePinnedSummarySetup,
  createValidation,
  buildFeatureUpdates,
} = require('./manifest-store');

const {
  extractRuntimeArchive,
  finalizeInstalledRuntimeExecutable,
} = require('./archive-install');

const {
  createStoreBundledRuntimeMissingError,
  createStoreRuntimeDownloadDisabledError,
  normalizeDistributionCapabilities,
} = require('../main/distribution-mode');

function isStoreSummaryDistribution(distributionMode) {
  return !normalizeDistributionCapabilities(distributionMode).allowsRuntimeCodeDownload;
}

function formatTargetSummaryRuntimeLabel(targetRuntimeArtifact) {
  if (targetRuntimeArtifact?.runtime && targetRuntimeArtifact?.version) {
    return `the ${targetRuntimeArtifact.runtime} ${targetRuntimeArtifact.version} runtime`;
  }
  if (typeof targetRuntimeArtifact?.label === 'string' && targetRuntimeArtifact.label.trim()) {
    const trimmed = targetRuntimeArtifact.label.trim();
    return /\bruntime$/i.test(trimmed) ? `the ${trimmed}` : `the ${trimmed} runtime`;
  }
  if (typeof targetRuntimeArtifact?.version === 'string' && targetRuntimeArtifact.version.trim()) {
    return `the ${targetRuntimeArtifact.version.trim()} runtime`;
  }
  return 'the updated runtime';
}

function isMacMetalSummaryRuntime(runtimeArtifact) {
  if (!runtimeArtifact || typeof runtimeArtifact !== 'object') {
    return false;
  }
  if (runtimeArtifact.platform === 'darwin' && runtimeArtifact.acceleration === 'metal') {
    return true;
  }
  const runtimeId = typeof runtimeArtifact.id === 'string' ? runtimeArtifact.id : '';
  return runtimeId.includes('darwin') && runtimeId.includes('metal');
}

function describeLegacySummaryRuntimeRepair(legacyRuntimeCache, targetRuntimeArtifact = null) {
  const legacyArtifact = legacyRuntimeCache?.runtimeArtifact || null;
  const isLegacyCuda12 = legacyRuntimeCache?.legacyCudaMajor === 12
    || getSummaryRuntimeCudaMajor(legacyArtifact) === 12;
  if (isLegacyCuda12) {
    const targetCudaMajor = getSummaryRuntimeCudaMajor(targetRuntimeArtifact) || 13;
    return {
      legacyLabel: 'its CUDA 12 runtime',
      targetLabel: `the CUDA ${targetCudaMajor} runtime`,
    };
  }
  if (isMacMetalSummaryRuntime(legacyArtifact) || isMacMetalSummaryRuntime(targetRuntimeArtifact)) {
    return {
      legacyLabel: 'its older macOS Metal runtime',
      targetLabel: formatTargetSummaryRuntimeLabel(targetRuntimeArtifact),
    };
  }
  return {
    legacyLabel: 'its older runtime',
    targetLabel: formatTargetSummaryRuntimeLabel(targetRuntimeArtifact),
  };
}

async function installSummaryRuntime({
  userDataDir,
  platform,
  arch,
  modelId,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  emitProgress,
  downloader = downloadFile,
  extractor = extractRuntimeArchive,
  cancelSignal,
  runtimeDirOverride = null,
  percentStart = 0,
  percentEnd = 95,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
} = {}) {
  if (isStoreSummaryDistribution(distributionMode)) {
    throw createStoreRuntimeDownloadDisabledError('Downloading llama.cpp runtime archives is disabled in Store builds.');
  }
  const mapRuntimePercent = (stagePercent) => {
    const clampedStage = Math.max(0, Math.min(100, Number(stagePercent) || 0));
    return Math.round((percentStart + ((percentEnd - percentStart) * clampedStage) / 100) * 100) / 100;
  };
  throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
  const sourceArtifact = getSummaryArtifactForPlatform(modelId, platform, arch, catalog);
  const runtimeArtifact = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, modelId);
  const artifact = sourceArtifact && { ...sourceArtifact, runtimeArtifactId: runtimeArtifact?.id, ...(runtimeDirOverride ? { runtimeDirOverride } : {}) };
  const runtimeError = validateSummaryRuntimeArtifact(runtimeArtifact);
  if (runtimeError) {
    throw new Error(runtimeError);
  }

  const existingCache = await checkSummaryRuntimeCache({
    userDataDir,
    platform,
    arch,
    modelId,
    fsModule,
    catalog,
    verifyChecksum: true,
    verifyChecksumIfChanged: true,
    runtimeDirOverride,
  });
  if (existingCache.valid) {
    return existingCache;
  }

  const runtimeDir = getSummaryRuntimeDir(userDataDir, artifact, fsModule, catalog);
  const extractDir = getSummaryRuntimeExtractDir(userDataDir, artifact, runtimeArtifact, fsModule, catalog);
  const archiveDir = getSummaryRuntimeArchiveDir(userDataDir, artifact, fsModule, catalog);
  const mkdirSync = bindFsMethod(fsModule, 'mkdirSync');
  const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');
  const rmSync = bindFsMethod(fsModule, 'rmSync');
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  if (mkdirSync) {
    mkdirSync(runtimeDir, { recursive: true });
    mkdirSync(archiveDir, { recursive: true });
  }
  const staleTopLevelExecutablePath = getSummaryRuntimeExecutablePath(userDataDir, artifact, runtimeArtifact, fsModule, catalog);
  if (unlinkSync && existsSync?.(staleTopLevelExecutablePath)) {
    try {
      unlinkSync(staleTopLevelExecutablePath);
    } catch (cleanupError) {
      // Best effort: ignore stale executable cleanup failures.
    }
  }
  if (rmSync) {
    rmSync(extractDir, { recursive: true, force: true });
  }
  if (mkdirSync) {
    mkdirSync(extractDir, { recursive: true });
  }

  for (let index = 0; index < runtimeArtifact.artifacts.length; index += 1) {
    const runtimeArchive = runtimeArtifact.artifacts[index];
    const archivePath = getSummaryRuntimeArchivePath(userDataDir, artifact, runtimeArchive, fsModule, catalog);
    const tempPath = `${archivePath}.download`;
    const totalRuntimeBytes = runtimeArtifact.artifacts.reduce((total, archive) => total + (Number(archive.sizeBytes) || 0), 0);
    const completedRuntimeBytes = runtimeArtifact.artifacts
      .slice(0, index)
      .reduce((total, archive) => total + (Number(archive.sizeBytes) || 0), 0);
    const archiveSizeBytes = Math.max(0, Number(runtimeArchive.sizeBytes) || 0);
    const sliceStart = totalRuntimeBytes > 0
      ? (completedRuntimeBytes / totalRuntimeBytes) * 100
      : (index / runtimeArtifact.artifacts.length) * 100;
    const sliceEnd = totalRuntimeBytes > 0
      ? ((completedRuntimeBytes + archiveSizeBytes) / totalRuntimeBytes) * 100
      : ((index + 1) / runtimeArtifact.artifacts.length) * 100;
    const sliceSpan = Math.max(0, sliceEnd - sliceStart);
    emitSafeProgress(emitProgress, {
      feature: 'summary',
      phase: 'downloading-runtime',
      message: 'Downloading the Summaries & Chat runtime…',
      modelId,
      percent: mapRuntimePercent(sliceStart),
      downloadedBytes: clampBytes(completedRuntimeBytes, totalRuntimeBytes),
      totalBytes: totalRuntimeBytes || undefined,
    });
    let runtimeDownloadResult;
    try {
      runtimeDownloadResult = await downloader({
        url: runtimeArchive.downloadUrl,
        destinationPath: tempPath,
        expectedSizeBytes: runtimeArchive.sizeBytes,
        expectedSha256: runtimeArchive.sha256,
        cancelSignal,
        onProgress: (progress) => {
          if (cancelSignal && cancelSignal.aborted) return;
          const archiveFraction = archiveSizeBytes > 0 && Number.isFinite(progress.downloaded)
            ? Math.max(0, Math.min(1, progress.downloaded / archiveSizeBytes))
            : (Number.isFinite(progress.percent) ? Math.max(0, Math.min(1, progress.percent / 100)) : 0);
          const aggregateDownloaded = clampBytes(completedRuntimeBytes + (progress.downloaded || 0), totalRuntimeBytes || progress.total);
          const aggregateTotal = totalRuntimeBytes || progress.total;
          const speedBytesPerSec = Number.isFinite(progress.speedBytesPerSec) && progress.speedBytesPerSec >= 0
            ? progress.speedBytesPerSec
            : undefined;
          let etaSeconds = Number.isFinite(progress.etaSeconds) && progress.etaSeconds >= 0
            ? progress.etaSeconds
            : undefined;
          if (speedBytesPerSec && speedBytesPerSec > 0 && aggregateTotal > 0) {
            const remaining = Math.max(0, aggregateTotal - aggregateDownloaded);
            etaSeconds = remaining === 0 ? 0 : Math.max(1, Math.ceil(remaining / speedBytesPerSec));
          }
          emitSafeProgress(emitProgress, {
            feature: 'summary',
            phase: 'downloading-runtime',
            message: 'Downloading the Summaries & Chat runtime…',
            percent: mapRuntimePercent(sliceStart + sliceSpan * 0.9 * archiveFraction),
            downloadedBytes: aggregateDownloaded,
            totalBytes: aggregateTotal,
            speedBytesPerSec,
            etaSeconds,
            modelId,
          });
        },
      });
    } catch (downloadError) {
      if (isAiAddonCancelError(downloadError) && unlinkSync) {
        try {
          unlinkSync(tempPath);
        } catch (cleanupError) {
          // Best effort cleanup only.
        }
        try {
          unlinkSync(`${tempPath}.meta.json`);
        } catch (cleanupError) {
          // Best effort cleanup only.
        }
      }
      throw downloadError;
    }

    try {
      emitSafeProgress(emitProgress, {
        feature: 'summary',
        phase: 'validating',
        message: 'Verifying the Summaries & Chat runtime download…',
        modelId,
        percent: mapRuntimePercent(sliceStart + sliceSpan * 0.95),
      });
      throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
    } catch (cancelError) {
      if (unlinkSync) {
        try {
          unlinkSync(tempPath);
        } catch (cleanupError) {
          // Best effort cleanup only.
        }
      }
      throw cancelError;
    }

    const actualSha256 = downloadResultVerifiedSha256(runtimeDownloadResult, runtimeArchive.sha256)
      ? runtimeArchive.sha256
      : await hashFileSha256(tempPath, fsModule);
    if (actualSha256 !== runtimeArchive.sha256) {
      if (unlinkSync) {
        try {
          unlinkSync(tempPath);
        } catch (cleanupError) {
          // Best effort cleanup only.
        }
      }
      throw new Error('Downloaded llama.cpp runtime checksum does not match the pinned checksum.');
    }

    if (!fsModule.renameSync) {
      if (unlinkSync) {
        try {
          unlinkSync(tempPath);
        } catch (cleanupError) {
          // Best effort cleanup only.
        }
      }
      throw new Error('File system does not support installing summary runtime archives.');
    }
    fsModule.renameSync(tempPath, archivePath);
    emitSafeProgress(emitProgress, {
      feature: 'summary',
      phase: 'extracting-runtime',
      message: 'Installing the Summaries & Chat runtime…',
      modelId,
      percent: mapRuntimePercent(sliceEnd),
    });
    try {
      await extractor(archivePath, extractDir, runtimeArchive.archiveFormat, { cancelSignal });
    } catch (extractError) {
      if (rmSync) {
        rmSync(extractDir, { recursive: true, force: true });
      }
      if (unlinkSync) {
        try {
          unlinkSync(archivePath);
        } catch (cleanupError) {
          // Best effort cleanup only.
        }
      }
      throw extractError;
    }
    if (unlinkSync) {
      try {
        unlinkSync(archivePath);
      } catch (cleanupError) {
        // Best effort cleanup: runtime archives are redownloadable from the pinned catalog.
      }
    }
  }

  finalizeInstalledRuntimeExecutable({ userDataDir, artifact, runtimeArtifact, fsModule, catalog });

  const runtimeCache = await checkSummaryRuntimeCache({
    userDataDir,
    platform,
    arch,
    modelId,
    fsModule,
    catalog,
    verifyChecksum: true,
    runtimeDirOverride,
  });
  if (!runtimeCache.valid) {
    throw new Error(runtimeCache.reason || 'llama.cpp runtime installation did not produce the expected executable.');
  }

  return runtimeCache;
}

function clearCanceledNewSummaryModelEntry({
  userDataDir,
  selectedModelId,
  profile,
  message,
  now,
  fsModule,
  catalog,
}) {
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  if (manifest.summaryLibrary.models[selectedModelId]) {
    delete manifest.summaryLibrary.models[selectedModelId];
  }
  if (manifest.summaryLibrary.defaultModelId === selectedModelId) {
    manifest.summaryLibrary.defaultModelId = null;
  }
  const defaultEntry = manifest.summaryLibrary.defaultModelId
    ? manifest.summaryLibrary.models[manifest.summaryLibrary.defaultModelId]
    : null;
  manifest.features.summary = defaultEntry || {
    status: 'notConfigured',
    modelId: selectedModelId,
    artifactId: null,
    profile,
    lastValidation: createValidation('notConfigured', message, now),
    error: null,
  };
  return saveAiAddonManifest({ userDataDir, manifest, fsModule, catalog });
}

async function cleanupAdoptedLegacySummaryRuntimes({
  userDataDir,
  artifact,
  runtimeArtifact,
  sharedRuntimeDir,
  platform,
  arch,
  fsModule,
  catalog,
  runExclusiveMutation,
}) {
  if (!sharedRuntimeDir || !runtimeArtifact?.id || !fsModule.existsSync?.(sharedRuntimeDir)) {
    return;
  }
  const rmSync = bindFsMethod(fsModule, 'rmSync');
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  if (!rmSync) {
    return;
  }
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  const candidateArtifacts = [
    artifact,
    ...Object.keys(manifest.summaryLibrary.models || {})
      .map((id) => getSummaryArtifactForPlatform(id, platform, arch, catalog)),
  ].filter(Boolean);
  const allModelIds = new Set([
    ...((catalog?.summary?.models || []).map((item) => item.id)),
    ...((catalog?.summary?.retiredModels || []).map((item) => item.id)),
    ...Object.keys(manifest.summaryLibrary.models || {}),
  ]);
  const primaryRuntimeIds = new Set(
    [...allModelIds]
      .map((id) => getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, id)?.id)
      .filter(Boolean),
  );
  // An installed model pinned to another runtime, retired or not, still runs
  // on its legacy runtimes and its private runtime folder: keep them.
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const keptDirs = new Set();
  for (const id of allModelIds) {
    const otherArtifact = getSummaryArtifactForPlatform(id, platform, arch, catalog);
    const otherPrimaryId = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, id)?.id;
    if (!otherArtifact || !otherPrimaryId || otherPrimaryId === runtimeArtifact.id) {
      continue;
    }
    if (!manifest.summaryLibrary.models[id] && !existsSync?.(getSummaryModelCacheDir(userDataDir, id))) {
      continue;
    }
    keptDirs.add(getLegacySummaryRuntimeDir(userDataDir, otherArtifact));
    for (const legacyRuntime of getCompatibleLegacySummaryRuntimes(platform, arch, catalog, id)) {
      const legacySharedDir = getSharedSummaryRuntimeDir(userDataDir, { ...otherArtifact, runtimeArtifactId: legacyRuntime.id }, catalog);
      for (const variant of [legacySharedDir, `${legacySharedDir}.staging`, `${legacySharedDir}.backup`, `${legacySharedDir}.adopting`]) {
        keptDirs.add(variant);
      }
    }
  }
  const dirsToRemove = [];
  for (const candidateArtifact of candidateArtifacts) {
    if (getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, candidateArtifact.modelId)?.id !== runtimeArtifact.id) {
      continue;
    }
    const legacyDir = getLegacySummaryRuntimeDir(userDataDir, candidateArtifact);
    if (legacyDir && legacyDir !== sharedRuntimeDir && fsModule.existsSync?.(legacyDir) && !dirsToRemove.includes(legacyDir)) {
      dirsToRemove.push(legacyDir);
    }
    for (const legacyRuntime of getCompatibleLegacySummaryRuntimes(platform, arch, catalog, candidateArtifact.modelId)) {
      if (!legacyRuntime?.id || legacyRuntime.id === runtimeArtifact.id || primaryRuntimeIds.has(legacyRuntime.id)) {
        continue;
      }
      const legacySharedDir = getSharedSummaryRuntimeDir(
        userDataDir,
        { ...candidateArtifact, runtimeArtifactId: legacyRuntime.id },
        catalog,
      );
      if (!legacySharedDir || legacySharedDir === sharedRuntimeDir) {
        continue;
      }
      for (const variant of [legacySharedDir, `${legacySharedDir}.staging`, `${legacySharedDir}.backup`, `${legacySharedDir}.adopting`]) {
        if (fsModule.existsSync?.(variant) && !dirsToRemove.includes(variant)) {
          dirsToRemove.push(variant);
        }
      }
    }
  }
  const removableDirs = dirsToRemove.filter((dir) => !keptDirs.has(dir));
  if (!removableDirs.length) {
    return;
  }
  await runExclusiveMutation(async () => {
    for (const legacyDir of removableDirs) {
      rmSync(legacyDir, { recursive: true, force: true });
      const runtimeParent = path.dirname(legacyDir);
      if (readdirSync && fsModule.existsSync?.(runtimeParent)) {
        try {
          if (readdirSync(runtimeParent).length === 0) {
            rmSync(runtimeParent, { recursive: true, force: true });
          }
        } catch (_) {
          // Best effort cleanup of empty legacy runtime parent.
        }
      }
    }
  });
}

function getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }) {
  const defaultId = loadManifest({ userDataDir, fsModule, catalog }).summaryLibrary.defaultModelId;
  return defaultId ? undefined : selectedModelId;
}

// True for an active model on a per-model legacy runtime folder when Repair can
// install the pinned runtime on this device (the same repairFit the library uses).
function isPerModelRuntimeRepairReachable({
  runtimeCache, model, artifact, platform, arch, catalog, cudaStatus, summaryCudaStatus, deviceMemory, distributionMode,
}) {
  if (runtimeCache?.legacyPerModelRuntime !== true || runtimeCache.runtimeOutdated !== true || !model || model.retired) {
    return false;
  }
  const primaryRuntimeArtifact = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, model.id);
  const replacementAvailability = getSummaryAvailability(platform, arch, {
    cudaStatus,
    summaryCudaStatus,
    runtimeCudaMajor: getSummaryRuntimeCudaMajor(primaryRuntimeArtifact) || 13,
    distributionMode,
  });
  const repairFit = getSummaryModelFit({
    model,
    artifact: artifact || getSummaryArtifactForPlatform(model.id, platform, arch, catalog),
    availability: replacementAvailability,
    runtimeArtifact: primaryRuntimeArtifact,
    deviceMemory,
    platform,
  });
  return repairFit?.blocked !== true;
}

async function validateSummaryModel({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  modelId,
  profile,
  safeStorage,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  now = () => new Date().toISOString(),
  emitProgress,
  runtimeValidator,
  cancelSignal,
  cudaStatus,
  summaryCudaStatus,
  deviceMemory,
  getDeviceMemory = null,
  runExclusiveMutation = async (operation) => operation(),
  validationPercent = 95,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
  runtimeOnlyRepair = false,
} = {}) {
  const isStore = isStoreSummaryDistribution(distributionMode);
  const requestedId = modelId || loadManifest({ userDataDir, fsModule, catalog }).summaryLibrary.defaultModelId;
  const knownModel = requestedId ? getKnownSummaryModelById(requestedId, catalog) : null;
  if (modelId && !knownModel) throw new Error('Unknown summary model.');
  const selectedModelId = knownModel ? knownModel.id : resolveModelId('summary', requestedId, catalog);
  const selectedModel = getKnownSummaryModelById(selectedModelId, catalog);
  if (selectedModel?.retired) {
    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    const retiredArtifact = getSummaryArtifactForPlatform(selectedModelId, platform, arch, catalog);
    const retiredPath = retiredArtifact ? getSummaryArtifactPath(userDataDir, retiredArtifact) : null;
    const existsSync = bindFsMethod(fsModule, 'existsSync');
    if (!manifest.summaryLibrary.models[selectedModelId] && !(retiredPath && existsSync?.(retiredPath))) {
      throw new Error('Unknown summary model.');
    }
  }
  throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
  emitSafeProgress(emitProgress, {
    feature: 'summary',
    phase: 'validating',
    message: 'Checking the Summaries & Chat model…',
    modelId: selectedModelId,
    percent: validationPercent,
  });

  const cache = await checkSummaryModelCache({
    userDataDir,
    platform,
    arch,
    modelId: selectedModelId,
    fsModule,
    catalog,
    verifyChecksum: true,
  });
  const runtimeCache = await checkSummaryRuntimeCache({
    userDataDir,
    platform,
    arch,
    modelId: selectedModelId,
    fsModule,
    catalog,
    verifyChecksum: true,
    distributionMode,
    resourcesPath,
  });
  // A legacy CUDA 12 install keeps the admission it had; everything else is CUDA 13.
  const availability = getSummaryAvailability(platform, arch, {
    cudaStatus,
    summaryCudaStatus,
    runtimeCudaMajor: getSummaryRuntimeCudaMajor(runtimeCache.runtimeArtifact),
  });
  let status = cache.valid ? 'ready' : 'error';
  let message = cache.valid ? 'Local summary model is ready.' : cache.reason;

  if (!availability.supported) {
    status = 'unsupported';
    message = availability.reason;
  } else if (cache.valid && !runtimeCache.valid) {
    status = 'error';
    message = runtimeCache.reason;
  } else if (!cache.installed) {
    status = 'notConfigured';
  } else if (cache.valid && runtimeCache.valid && isPerModelRuntimeRepairReachable({
    runtimeCache, model: selectedModel, artifact: cache.artifact, platform, arch, catalog,
    cudaStatus, summaryCudaStatus, deviceMemory, distributionMode,
  })) {
    // Decision D13: an active model whose Repair is reachable does not run on an
    // unpinned per-model folder, not even for the setup smoke test.
    status = 'error';
    message = SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE;
  } else if (cache.valid && runtimeCache.valid && typeof runtimeValidator === 'function') {
    try {
      await runtimeValidator({
        modelId: selectedModelId,
        cache,
        runtimeCache,
        runtimeArtifact: runtimeCache.runtimeArtifact,
        runtimeDir: runtimeCache.runtimeDir,
        cancelSignal,
        cudaStatus,
        summaryCudaStatus,
      });
    } catch (runtimeError) {
      if (isAiAddonCancelError(runtimeError)) {
        throw runtimeError;
      }
      status = 'error';
      message = runtimeError.message || 'Local summary runtime validation failed.';
    }
  }

  throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
  updateManifestFeature({
    userDataDir,
    feature: 'summary',
    fsModule,
    catalog,
    updates: buildFeatureUpdates({
      status,
      modelId: selectedModelId,
      artifactId: cache.artifactId || null,
      profile,
      validation: createValidation(status, message, now),
      error: status === 'ready' ? null : message,
    }),
  });

  if (!isStore && status === 'ready' && cache.artifact && runtimeCache.runtimeArtifact) {
    const sharedRuntimeDir = getSharedSummaryRuntimeDir(userDataDir, cache.artifact, catalog);
    if (sharedRuntimeDir && runtimeCache.runtimeDir === sharedRuntimeDir) {
      await cleanupAdoptedLegacySummaryRuntimes({
        userDataDir,
        artifact: cache.artifact,
        runtimeArtifact: runtimeCache.runtimeArtifact,
        sharedRuntimeDir,
        platform,
        arch,
        fsModule,
        catalog,
        runExclusiveMutation,
      });
    }
  }

  emitSafeProgress(emitProgress, {
    feature: 'summary',
    phase: status,
    status,
    message,
    modelId: selectedModelId,
    percent: status === 'ready' ? 100 : undefined,
  });

  const finalDeviceMemory = typeof getDeviceMemory === 'function'
    ? await getDeviceMemory()
    : deviceMemory;

  return checkAiAddonSetupStatus({
    userDataDir,
    platform,
    arch,
    safeStorage,
    fsModule,
    catalog,
    verifyChecksums: true,
    verifySelectedSummaryOnly: true,
    cudaStatus,
    summaryCudaStatus,
    summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
    deviceMemory: finalDeviceMemory,
    distributionMode,
    resourcesPath,
  });
}

async function setupSummaryModel({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  modelId,
  profile,
  safeStorage,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  now = () => new Date().toISOString(),
  emitProgress,
  downloader = downloadFile,
  huggingFaceDownloader = downloadHuggingFaceSummaryArtifact,
  extractor = extractRuntimeArchive,
  runtimeValidator,
  pythonExe,
  backendPath,
  cancelSignal,
  cudaStatus,
  summaryCudaStatus,
  deviceMemory,
  getDeviceMemory = null,
  runExclusiveMutation = async (operation) => operation(),
  validationPercent = 95,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
  runtimeOnlyRepair = false,
} = {}) {
  const isStore = isStoreSummaryDistribution(distributionMode);
  const requestedRetired = modelId ? getRetiredSummaryModelById(modelId, catalog) : null;
  if (modelId && !requestedRetired && !catalog.summary.models.some((model) => model.id === modelId)) throw new Error('Unknown summary model.');
  const setupManifest = loadManifest({ userDataDir, fsModule, catalog });
  const defaultModelId = setupManifest.summaryLibrary.defaultModelId;
  const retiredModel = requestedRetired || (!modelId && defaultModelId ? getRetiredSummaryModelById(defaultModelId, catalog) : null);
  if (retiredModel) {
    // A retired model never downloads again. Its owner may only Repair the
    // runtime of an install that is still on disk (runtimeOnlyRepair).
    const retiredArtifact = getSummaryArtifactForPlatform(retiredModel.id, platform, arch, catalog);
    const retiredPath = retiredArtifact ? getSummaryArtifactPath(userDataDir, retiredArtifact) : null;
    const retiredInstalled = Boolean(setupManifest.summaryLibrary.models[retiredModel.id]
      || (retiredPath && bindFsMethod(fsModule, 'existsSync')?.(retiredPath)));
    if (!runtimeOnlyRepair || !retiredInstalled) {
      throw new Error(`${retiredModel.label} has been replaced by ${retiredModel.replacedByLabel || 'a newer model'}. Download ${retiredModel.replacedByLabel || 'the replacement model'} in Settings instead.`);
    }
  }
  const selectedModelId = retiredModel ? retiredModel.id : resolveModelId('summary', modelId || defaultModelId, catalog);
  throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
  const sourceArtifact = getSummaryArtifactForPlatform(selectedModelId, platform, arch, catalog);
  const runtimeArtifact = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, selectedModelId);
  const artifact = sourceArtifact && { ...sourceArtifact, runtimeArtifactId: runtimeArtifact?.id };
  const availability = getSummaryAvailability(platform, arch, {
    cudaStatus,
    summaryCudaStatus,
    runtimeCudaMajor: getSummaryRuntimeCudaMajor(runtimeArtifact),
    distributionMode,
  });
  const artifactError = availability.supported ? validatePinnedSummarySetup({ artifact, runtimeArtifact }) : availability.reason;
  const model = getKnownSummaryModelById(selectedModelId, catalog);
  const initialDeviceMemory = deviceMemory !== undefined
    ? deviceMemory
    : (typeof getDeviceMemory === 'function' ? await getDeviceMemory() : undefined);
  const readLatestDeviceMemory = async () => (
    typeof getDeviceMemory === 'function' ? await getDeviceMemory() : initialDeviceMemory
  );
  const fit = getSummaryModelFit({ model, artifact, availability, runtimeArtifact, deviceMemory: initialDeviceMemory, platform });
  if (fit.blocked) throw new Error(fit.reason || 'This device cannot safely run the selected summary model.');

  emitSafeProgress(emitProgress, {
    feature: 'summary',
    phase: 'downloading',
    message: 'Checking Summaries & Chat files…',
    modelId: selectedModelId,
    percent: 0,
  });

  if (artifactError) {
    if (!isStore) {
      const existingModel = await checkSummaryModelCache({
        userDataDir,
        platform,
        arch,
        modelId: selectedModelId,
        fsModule,
        catalog,
        verifyChecksum: true,
      });
      const existingRuntime = existingModel.valid
        ? await checkSummaryRuntimeCache({
          userDataDir,
          platform,
          arch,
          modelId: selectedModelId,
          fsModule,
          catalog,
          verifyChecksum: true,
          distributionMode,
          resourcesPath,
        })
        : null;
      if (existingModel.valid && existingRuntime?.valid && existingRuntime.runtimeOutdated === true) {
        const detail = String(artifactError).trim().replace(/\.+$/, '');
        const { legacyLabel } = describeLegacySummaryRuntimeRepair(existingRuntime, runtimeArtifact);
        const repairMessage = `Repair failed: ${detail}. The model keeps using ${legacyLabel}.`;
        updateManifestFeature({
          userDataDir,
          feature: 'summary',
          fsModule,
          catalog,
          updates: buildFeatureUpdates({
            status: 'ready',
            modelId: selectedModelId,
            artifactId: artifact && artifact.artifactId,
            profile,
            validation: createValidation('error', repairMessage, now),
            error: repairMessage,
          }),
        });
        emitSafeProgress(emitProgress, {
          feature: 'summary',
          phase: 'error',
          status: 'ready',
          message: repairMessage,
          modelId: selectedModelId,
        });
        return checkAiAddonSetupStatus({
          userDataDir,
          platform,
          arch,
          safeStorage,
          fsModule,
          catalog,
          verifyChecksums: true,
          verifySelectedSummaryOnly: true,
          cudaStatus,
          summaryCudaStatus,
          deviceMemory: initialDeviceMemory,
          summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
          distributionMode,
          resourcesPath,
        });
      }
    }
    const status = availability.supported ? 'error' : 'unsupported';
    updateManifestFeature({
      userDataDir,
      feature: 'summary',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status,
        modelId: selectedModelId,
        artifactId: artifact && artifact.artifactId,
        profile,
        validation: createValidation(status, artifactError, now),
        error: artifactError,
      }),
    });
    emitSafeProgress(emitProgress, { feature: 'summary', phase: status, status, message: artifactError, modelId: selectedModelId });
    return checkAiAddonSetupStatus({
      userDataDir,
      platform,
      arch,
      safeStorage,
      fsModule,
      catalog,
      cudaStatus,
      summaryCudaStatus,
      deviceMemory: initialDeviceMemory,
      summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
      distributionMode,
      resourcesPath,
    });
  }

  // Adopt a private runtime from a legacy installation without fetching it again,
  // only when every extracted file matches the current runtime's pins.
  const sharedRuntimeDir = isStore ? null : getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
  if (!isStore && sharedRuntimeDir && !fsModule.existsSync(sharedRuntimeDir) && typeof fsModule.renameSync === 'function'
    && getSummaryRuntimeRequiredFiles(runtimeArtifact).length > 0) {
    const manifest = loadManifest({ userDataDir, fsModule, catalog });
    for (const installedModelId of Object.keys(manifest.summaryLibrary.models)) {
      const candidate = await checkSummaryRuntimeCache({ userDataDir, platform, arch, modelId: installedModelId, fsModule, catalog, verifyChecksum: true });
      if (candidate.valid && candidate.runtimeArtifact?.id === runtimeArtifact?.id && candidate.runtimeDir !== sharedRuntimeDir) {
        try {
          await runExclusiveMutation(async () => {
            throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
            if (!fsModule.existsSync(sharedRuntimeDir)) {
              fsModule.mkdirSync(path.dirname(sharedRuntimeDir), { recursive: true });
              fsModule.renameSync(candidate.runtimeDir, sharedRuntimeDir);
            }
          });
        } catch (error) {
          if (error.code !== 'EXDEV') throw error;
          // A private runtime on a separate volume stays available to its owner.
        }
        break;
      }
    }
  }
  if (!isStore && sharedRuntimeDir && fsModule.existsSync(sharedRuntimeDir)) {
    const sharedCheck = await checkSummaryRuntimeCache({
      userDataDir,
      platform,
      arch,
      modelId: selectedModelId,
      fsModule,
      catalog,
      verifyChecksum: true,
      runtimeDirOverride: sharedRuntimeDir,
    });
    if (sharedCheck.valid) {
      await cleanupAdoptedLegacySummaryRuntimes({
        userDataDir,
        artifact,
        runtimeArtifact,
        sharedRuntimeDir,
        platform,
        arch,
        fsModule,
        catalog,
        runExclusiveMutation,
      });
    }
  }
  const cache = await checkSummaryModelCache({ userDataDir, platform, arch, modelId: selectedModelId, fsModule, catalog, verifyChecksum: true });
  if (runtimeOnlyRepair && !cache.valid) {
    const detail = String(cache.reason || 'Local summary model files are missing or failed checksum verification.').trim().replace(/\.+$/, '');
    const message = retiredModel
      ? `${detail}. ${retiredModel.label} has been replaced by ${retiredModel.replacedByLabel || 'a newer model'}, so its model files cannot be downloaded again. Remove it and download ${retiredModel.replacedByLabel || 'the replacement model'} instead.`
      : `${detail}. Confirm Repair again to download replacement model weights.`;
    updateManifestFeature({
      userDataDir,
      feature: 'summary',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status: 'error',
        modelId: selectedModelId,
        artifactId: artifact && artifact.artifactId,
        profile,
        validation: createValidation('error', message, now),
        error: message,
      }),
    });
    emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'error', message, modelId: selectedModelId });
    const consentError = new Error(message);
    if (!retiredModel) consentError.code = 'SUMMARY_MODEL_DOWNLOAD_CONSENT_REQUIRED';
    throw consentError;
  }
  const installedRuntimeCache = await checkSummaryRuntimeCache({
    userDataDir,
    platform,
    arch,
    modelId: selectedModelId,
    fsModule,
    catalog,
    verifyChecksum: true,
    distributionMode,
    resourcesPath,
  });
  // Repair of a legacy CUDA 12 install: the old build still works, but setup
  // installs the pinned CUDA 13.5 build. The old files are removed only after
  // the new runtime passes validation (validateSummaryModel cleanup).
  const repairingLegacyRuntime = installedRuntimeCache.runtimeOutdated === true;
  const runtimeCache = repairingLegacyRuntime
    ? { ...installedRuntimeCache, installed: false, valid: false }
    : installedRuntimeCache;
  if (isStore && !runtimeCache.valid) {
    const message = runtimeCache.reason || 'The bundled Store llama.cpp runtime is missing or invalid. Reinstall AvaNevis from the store.';
    updateManifestFeature({
      userDataDir,
      feature: 'summary',
      fsModule,
      catalog,
      updates: buildFeatureUpdates({
        status: 'error',
        modelId: selectedModelId,
        artifactId: artifact && artifact.artifactId,
        profile,
        validation: createValidation('error', message, now),
        error: message,
      }),
    });
    emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'error', message, modelId: selectedModelId });
    throw createStoreBundledRuntimeMissingError(message);
  }
  const storageFit = getSummaryStorageFit({
    userDataDir,
    artifact,
    runtimeArtifact,
    cache,
    runtimeCache,
    fsModule,
    catalog,
    distributionMode,
  });
  if (storageFit?.blocked) {
    const shortfall = storageFit.requiredBytes - storageFit.availableBytes;
    throw new Error(`Not enough free disk space for the summary model download and setup. Free ${(shortfall / 1e9).toFixed(2)} GB and retry.`);
  }
  const hadValidModelBeforeSetup = cache.valid;
  const hadValidRuntimeBeforeSetup = runtimeCache.valid;
  // A retired model leaves the library at notConfigured and is never downloaded
  // again, so a cancelled Repair keeps the status it had and stays the default.
  const statusBeforeSetup = setupManifest.summaryLibrary.models[selectedModelId]?.status;
  const canceledValidModelStatus = retiredModel && statusBeforeSetup && statusBeforeSetup !== 'notConfigured'
    ? statusBeforeSetup
    : 'notConfigured';
  // A kept error status keeps its message, so the row never shows an empty error.
  const canceledValidModelError = canceledValidModelStatus === 'error'
    ? (setupManifest.summaryLibrary.models[selectedModelId]?.error || null)
    : null;
  const initialRuntimeDir = isStore ? runtimeCache.runtimeDir : getSummaryRuntimeDir(userDataDir, artifact, fsModule, catalog);
  const hadRuntimeFilesBeforeSetup = Boolean(initialRuntimeDir && fsModule.existsSync(initialRuntimeDir));
  let promotedRuntimeState = null;
  // Shards that were on disk before this run and matched their full pinned
  // SHA-256 again in it. A cancel removes only what this run downloaded.
  const keptShardPathsOnCancel = new Set();
  // A cancel that keeps verified shards keeps the record the earlier run left,
  // as a failed run does, so the shards stay visible and removable.
  const clearCanceledNewModelEntry = (message) => {
    if (keptShardPathsOnCancel.size > 0 && statusBeforeSetup) return;
    clearCanceledNewSummaryModelEntry({ userDataDir, selectedModelId, profile, message, now, fsModule, catalog });
  };
  const commitPromotedRuntime = async () => {
    if (!promotedRuntimeState) {
      return;
    }
    const { backupDir } = promotedRuntimeState;
    promotedRuntimeState = null;
    const rmSync = bindFsMethod(fsModule, 'rmSync');
    const existsSync = bindFsMethod(fsModule, 'existsSync');
    if (rmSync && backupDir && existsSync?.(backupDir)) {
      await runExclusiveMutation(async () => {
        rmSync(backupDir, { recursive: true, force: true });
      });
    }
  };
  const cleanupDownloadedSummaryArtifacts = async ({
    includeModel = !hadValidModelBeforeSetup,
    includeRuntime = !hadValidRuntimeBeforeSetup,
    includePartial = true,
    keepModelPaths = null,
  } = {}) => {
    const rmSync = bindFsMethod(fsModule, 'rmSync');
    const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');
    const renameSync = bindFsMethod(fsModule, 'renameSync');
    const existsSync = bindFsMethod(fsModule, 'existsSync');
    const artifactFiles = artifact ? getSummaryArtifactFilePaths(userDataDir, artifact) : [];
    const artifactPaths = artifactFiles.length > 0
      ? artifactFiles.map((file) => file.filePath).filter(Boolean)
      : (artifact ? [getSummaryArtifactPath(userDataDir, artifact)].filter(Boolean) : []);
    if (includePartial && artifactPaths.length > 0) {
      for (const filePath of artifactPaths) {
        if (unlinkSync) {
          try {
            unlinkSync(`${filePath}.download`);
          } catch (cleanupError) {
            // Best effort cleanup.
          }
          try {
            unlinkSync(`${filePath}.download.meta.json`);
          } catch (cleanupError) {
            // Best effort cleanup.
          }
        }
        const hfDownloadDir = `${filePath}.download.hf-download`;
        if (rmSync && existsSync?.(hfDownloadDir)) {
          try {
            rmSync(hfDownloadDir, { recursive: true, force: true });
          } catch (cleanupError) {
            // Best effort cleanup.
          }
        }
      }
    }
    if (!rmSync) {
      return;
    }
    await runExclusiveMutation(async () => {
      if (!isStore && includeRuntime) {
        if (promotedRuntimeState) {
          const { targetDir, backupDir, hadBackup } = promotedRuntimeState;
          promotedRuntimeState = null;
          if (targetDir) {
            rmSync(targetDir, { recursive: true, force: true });
          }
          if (hadBackup && backupDir && existsSync?.(backupDir) && renameSync) {
            renameSync(backupDir, targetDir);
          } else if (backupDir && existsSync?.(backupDir)) {
            rmSync(backupDir, { recursive: true, force: true });
          }
        } else if (!hadRuntimeFilesBeforeSetup) {
          const cleanupRuntimeDir = getSummaryRuntimeDir(userDataDir, artifact, fsModule, catalog);
          if (cleanupRuntimeDir) {
            rmSync(cleanupRuntimeDir, { recursive: true, force: true });
          }
        }
      }
      if (includeModel) {
        // Remove only this download. The model can also own a legacy runtime.
        for (const filePath of artifactPaths) {
          if (keepModelPaths?.has(filePath)) continue;
          rmSync(filePath, { force: true });
        }
      }
    });
  };
  if (cache.valid && runtimeCache.valid) {
    try {
      return await validateSummaryModel({
        userDataDir,
        platform,
        arch,
        modelId: selectedModelId,
        profile,
        safeStorage,
        fsModule,
        catalog,
        now,
        emitProgress,
        runtimeValidator,
        cancelSignal,
        cudaStatus,
        summaryCudaStatus,
        deviceMemory: initialDeviceMemory,
        getDeviceMemory,
        runExclusiveMutation,
        distributionMode,
        resourcesPath,
      });
    } catch (validationError) {
      if (isAiAddonCancelError(validationError)) {
        const message = 'Summaries & Chat setup was cancelled. Existing local model and runtime were kept.';
        await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: false });
        updateManifestFeature({
          userDataDir,
          feature: 'summary',
          fsModule,
          catalog,
          updates: buildFeatureUpdates({
            status: 'ready',
            modelId: selectedModelId,
            artifactId: artifact && artifact.artifactId,
            profile,
            validation: createValidation('ready', message, now),
            error: null,
          }),
        });
        emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: 'ready', message, modelId: selectedModelId, percent: 100 });
        return checkAiAddonSetupStatus({
          userDataDir,
          platform,
          arch,
          safeStorage,
          fsModule,
          catalog,
          cudaStatus,
          summaryCudaStatus,
          deviceMemory: await readLatestDeviceMemory(),
          summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
          distributionMode,
          resourcesPath,
        });
      }
      throw validationError;
    }
  }

  const totalRuntimeBytes = (runtimeArtifact?.artifacts || []).reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0);
  const expectedModelBytes = Math.max(0, Number(artifact?.estimatedSizeBytes || artifact?.source?.sizeBytes) || 0);
  const runtimeEndPercent = cache.valid
    ? 95
    : ((totalRuntimeBytes > 0 && expectedModelBytes > 0)
      ? Math.min(45, Math.max(5, Math.round((totalRuntimeBytes / (totalRuntimeBytes + expectedModelBytes)) * 95)))
      : 15);

  if (!runtimeCache.valid) {
    try {
      throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
      const target = getSharedSummaryRuntimeDir(userDataDir, artifact, catalog);
      const staging = `${target}.staging`;
      const backup = `${target}.backup`;
      fsModule.rmSync(staging, { recursive: true, force: true });
      try {
        await installSummaryRuntime({ userDataDir, platform, arch, modelId: selectedModelId, fsModule, catalog,
          emitProgress, downloader, extractor, cancelSignal, runtimeDirOverride: staging,
          percentStart: 0, percentEnd: runtimeEndPercent, distributionMode, resourcesPath });
        await runExclusiveMutation(async () => {
          throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
          if (!fsModule.existsSync(target) && fsModule.existsSync(backup)) fsModule.renameSync(backup, target);
          fsModule.rmSync(backup, { recursive: true, force: true });
          const hadTarget = fsModule.existsSync(target);
          if (hadTarget) fsModule.renameSync(target, backup);
          try {
            fsModule.renameSync(staging, target);
          } catch (error) {
            if (hadTarget && fsModule.existsSync(backup)) fsModule.renameSync(backup, target);
            throw error;
          }
          promotedRuntimeState = { targetDir: target, backupDir: backup, hadBackup: hadTarget };
        });
        // Older runtimes are removed by validateSummaryModel, only after this one passes.
      } finally {
        fsModule.rmSync(staging, { recursive: true, force: true });
      }
    } catch (runtimeError) {
      if (isAiAddonCancelError(runtimeError) && repairingLegacyRuntime && hadValidModelBeforeSetup) {
        const { legacyLabel } = describeLegacySummaryRuntimeRepair(installedRuntimeCache, runtimeArtifact);
        const message = `Repair was cancelled. The model keeps using ${legacyLabel} until Repair finishes.`;
        await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: true });
        emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: 'ready', message, modelId: selectedModelId, percent: 0 });
        return checkAiAddonSetupStatus({
          userDataDir,
          platform,
          arch,
          safeStorage,
          fsModule,
          catalog,
          cudaStatus,
          summaryCudaStatus,
          deviceMemory: await readLatestDeviceMemory(),
          summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
          distributionMode,
          resourcesPath,
        });
      }
      if (isAiAddonCancelError(runtimeError)) {
        const message = 'Summaries & Chat setup was cancelled. Partial downloads were removed.';
        const canceledStatus = hadValidModelBeforeSetup ? canceledValidModelStatus : 'notConfigured';
        if (!hadValidModelBeforeSetup) {
          clearCanceledNewModelEntry(message);
        } else {
          updateManifestFeature({
            userDataDir,
            feature: 'summary',
            fsModule,
            catalog,
            updates: buildFeatureUpdates({
              status: canceledStatus,
              modelId: selectedModelId,
              artifactId: artifact && artifact.artifactId,
              profile,
              validation: createValidation(canceledStatus, message, now),
              error: canceledStatus === 'error' ? canceledValidModelError : null,
            }),
          });
        }
        await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: !hadValidRuntimeBeforeSetup });
        emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: canceledStatus, message, modelId: selectedModelId, percent: 0 });
        return checkAiAddonSetupStatus({
          userDataDir,
          platform,
          arch,
          safeStorage,
          fsModule,
          catalog,
          cudaStatus,
          summaryCudaStatus,
          deviceMemory: await readLatestDeviceMemory(),
          summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
          distributionMode,
          resourcesPath,
        });
      }

      const keepLegacy = repairingLegacyRuntime && hadValidModelBeforeSetup;
      const { legacyLabel, targetLabel } = describeLegacySummaryRuntimeRepair(installedRuntimeCache, runtimeArtifact);
      const message = keepLegacy
        ? `Repair failed: ${runtimeError.message || `${targetLabel} could not be set up`}. The model keeps using ${legacyLabel}.`
        : (runtimeError.message || 'Local summary runtime setup failed.');
      updateManifestFeature({
        userDataDir,
        feature: 'summary',
        fsModule,
        catalog,
        updates: buildFeatureUpdates({
          status: keepLegacy ? 'ready' : 'error',
          modelId: selectedModelId,
          artifactId: artifact && artifact.artifactId,
          profile,
          validation: createValidation('error', message, now),
          error: message,
        }),
      });
      emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: keepLegacy ? 'ready' : 'error', message, modelId: selectedModelId });
      return checkAiAddonSetupStatus({
        userDataDir,
        platform,
        arch,
        safeStorage,
        fsModule,
        catalog,
        cudaStatus,
        summaryCudaStatus,
        deviceMemory: await readLatestDeviceMemory(),
        summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
        distributionMode,
        resourcesPath,
      });
    }
  }

  if (!cache.valid) {
    if (runtimeOnlyRepair) {
      await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: !hadValidRuntimeBeforeSetup });
      const message = 'Local summary model files are missing or failed checksum verification. Confirm Repair again to download replacement model weights.';
      const consentError = new Error(message);
      consentError.code = 'SUMMARY_MODEL_DOWNLOAD_CONSENT_REQUIRED';
      throw consentError;
    }
    const artifactFiles = getSummaryArtifactFilePaths(userDataDir, artifact);
    const isMultiShard = Array.isArray(artifact.files) && artifact.files.length > 1;
    const mkdirSync = bindFsMethod(fsModule, 'mkdirSync');
    const renameSync = bindFsMethod(fsModule, 'renameSync');
    const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');
    const existsSync = bindFsMethod(fsModule, 'existsSync');
    const modelStartPercent = !runtimeCache.valid ? runtimeEndPercent : 0;
    const totalModelBytes = artifactFiles.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0)
      || Math.max(0, Number(artifact.estimatedSizeBytes || artifact.source?.sizeBytes) || 0);
    let completedModelBytes = 0;
    // Shards whose full pinned hash matched in this run; a later failure keeps them.
    const verifiedShardPaths = new Set();

    for (let index = 0; index < artifactFiles.length; index += 1) {
      const shard = artifactFiles[index];
      const artifactPath = shard.filePath;
      const tempPath = `${artifactPath}.download`;
      const shardBytes = Math.max(0, Number(shard.sizeBytes) || 0);
      const sliceStart = isMultiShard
        ? (totalModelBytes > 0
          ? modelStartPercent + ((100 - modelStartPercent) * (completedModelBytes / totalModelBytes))
          : modelStartPercent + ((100 - modelStartPercent) * (index / artifactFiles.length)))
        : modelStartPercent;
      const sliceEnd = isMultiShard
        ? (totalModelBytes > 0
          ? modelStartPercent + ((100 - modelStartPercent) * ((completedModelBytes + shardBytes) / totalModelBytes))
          : modelStartPercent + ((100 - modelStartPercent) * ((index + 1) / artifactFiles.length)))
        : 100;
      const sliceSpan = Math.max(0, sliceEnd - sliceStart);
      if (mkdirSync) {
        mkdirSync(path.dirname(artifactPath), { recursive: true });
      }

      if (isMultiShard && existsSync?.(artifactPath)) {
        let existingSha256 = null;
        try {
          existingSha256 = await hashFileSha256(artifactPath, fsModule);
        } catch (existingHashError) {
          const message = existingHashError?.message || 'Could not verify existing local summary model shard.';
          updateManifestFeature({
            userDataDir,
            feature: 'summary',
            fsModule,
            catalog,
            updates: buildFeatureUpdates({
              status: 'error',
              modelId: selectedModelId,
              artifactId: artifact.artifactId,
              profile,
              validation: createValidation('error', message, now),
              error: message,
            }),
          });
          emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'error', message, modelId: selectedModelId });
          return checkAiAddonSetupStatus({
            userDataDir,
            platform,
            arch,
            safeStorage,
            fsModule,
            catalog,
            cudaStatus,
            summaryCudaStatus,
            deviceMemory: await readLatestDeviceMemory(),
            summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
            distributionMode,
            resourcesPath,
          });
        }
        // Record a full-hash match before looking at a cancel, so a cancel that
        // arrived while this shard was hashed still keeps it. A hash that does
        // not match keeps nothing.
        if (existingSha256 === shard.sha256) {
          verifiedShardPaths.add(artifactPath);
          keptShardPathsOnCancel.add(artifactPath);
        }
        try {
          throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
        } catch (cancelError) {
          const message = 'Summaries & Chat setup was cancelled. Partial downloads were removed.';
          if (!hadValidModelBeforeSetup) {
            clearCanceledNewModelEntry(message);
          } else {
            updateManifestFeature({
              userDataDir,
              feature: 'summary',
              fsModule,
              catalog,
              updates: buildFeatureUpdates({
                status: 'notConfigured',
                modelId: selectedModelId,
                artifactId: artifact.artifactId,
                profile,
                validation: createValidation('notConfigured', message, now),
                error: null,
              }),
            });
          }
          await cleanupDownloadedSummaryArtifacts({ includeModel: !hadValidModelBeforeSetup, includeRuntime: !hadValidRuntimeBeforeSetup, keepModelPaths: keptShardPathsOnCancel });
          emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: 'notConfigured', message, modelId: selectedModelId, percent: 0 });
          return checkAiAddonSetupStatus({
            userDataDir,
            platform,
            arch,
            safeStorage,
            fsModule,
            catalog,
            cudaStatus,
            summaryCudaStatus,
            deviceMemory: await readLatestDeviceMemory(),
            summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
            distributionMode,
            resourcesPath,
          });
        }
        if (existingSha256 === shard.sha256) {
          completedModelBytes += shardBytes;
          emitSafeProgress(emitProgress, {
            feature: 'summary',
            phase: 'validating',
            message: 'Verifying the Summaries & Chat model download…',
            percent: Math.round(sliceEnd * 100) / 100,
            downloadedBytes: clampBytes(completedModelBytes, totalModelBytes),
            totalBytes: totalModelBytes || artifact.estimatedSizeBytes,
            modelId: selectedModelId,
          });
          continue;
        }
        if (unlinkSync) {
          await runExclusiveMutation(async () => {
            try {
              unlinkSync(artifactPath);
            } catch (_cleanupError) {
              // Best effort before redownloading a mismatched shard.
            }
          });
        }
      }

      const shardArtifact = isMultiShard
        ? {
          ...artifact,
          fileName: shard.fileName,
          sha256: shard.sha256,
          downloadUrl: shard.downloadUrl,
          estimatedSizeBytes: shard.sizeBytes || artifact.estimatedSizeBytes,
          source: artifact.source ? {
            ...artifact.source,
            fileName: shard.fileName,
            repoPath: shard.repoPath || shard.fileName,
            lfsSha256: shard.sha256,
            sizeBytes: shard.sizeBytes || artifact.source.sizeBytes,
            downloadUrl: shard.downloadUrl,
          } : null,
        }
        : artifact;

      let modelDownloadResult;
      try {
        const selectedDownloader = isHuggingFaceSummaryArtifact(shardArtifact) && pythonExe && backendPath
          ? (options) => huggingFaceDownloader({ ...options, artifact: shardArtifact, userDataDir, pythonExe, backendPath, fsModule })
          : downloader;
        modelDownloadResult = await selectedDownloader({
          url: shard.downloadUrl,
          destinationPath: tempPath,
          expectedSizeBytes: shard.sizeBytes || artifact.estimatedSizeBytes,
          expectedSha256: shard.sha256,
          cancelSignal,
          onProgress: (progress) => {
            if (cancelSignal && cancelSignal.aborted) return;
            const isValidating = progress.phase === 'validating' || progress.phase === 'downloaded';
            let percent;
            if (isValidating) {
              const rawVal = progress.percent ?? 100;
              percent = Math.round((sliceStart + (sliceSpan * clampPercent(rawVal)) / 100) * 100) / 100;
            } else if (Number.isFinite(progress.percent)) {
              percent = Math.round((sliceStart + (sliceSpan * clampPercent(progress.percent)) / 100) * 100) / 100;
            } else if (isMultiShard && shardBytes > 0 && Number.isFinite(progress.downloaded)) {
              const shardPercent = clampPercent((progress.downloaded / shardBytes) * 100);
              percent = Math.round((sliceStart + (sliceSpan * shardPercent) / 100) * 100) / 100;
            } else {
              percent = undefined;
            }
            const aggregateTotal = isMultiShard
              ? (totalModelBytes || progress.total || artifact.estimatedSizeBytes)
              : (progress.total || artifact.estimatedSizeBytes);
            const aggregateDownloaded = isMultiShard
              ? clampBytes(completedModelBytes + (progress.downloaded || 0), aggregateTotal)
              : progress.downloaded;
            const speedBytesPerSec = Number.isFinite(progress.speedBytesPerSec) && progress.speedBytesPerSec >= 0
              ? progress.speedBytesPerSec
              : undefined;
            let etaSeconds = Number.isFinite(progress.etaSeconds) && progress.etaSeconds >= 0
              ? progress.etaSeconds
              : undefined;
            if (isMultiShard && speedBytesPerSec && speedBytesPerSec > 0 && aggregateTotal > 0) {
              const remaining = Math.max(0, aggregateTotal - (aggregateDownloaded || 0));
              etaSeconds = remaining === 0 ? 0 : Math.max(1, Math.ceil(remaining / speedBytesPerSec));
            }
            emitSafeProgress(emitProgress, {
              feature: 'summary',
              phase: isValidating ? 'validating' : 'downloading',
              message: isValidating
                ? 'Verifying the Summaries & Chat model download…'
                : (isHuggingFaceSummaryArtifact(shardArtifact)
                  ? 'Downloading the Summaries & Chat model…'
                  : 'Downloading Summaries & Chat files…'),
              percent,
              downloadedBytes: aggregateDownloaded,
              totalBytes: aggregateTotal,
              speedBytesPerSec,
              etaSeconds,
              modelId: selectedModelId,
            });
          },
        });
      } catch (downloadError) {
        if (isAiAddonCancelError(downloadError) && unlinkSync) {
          try {
            unlinkSync(tempPath);
          } catch (cleanupError) {
            // Best effort cleanup only.
          }
          try {
            unlinkSync(`${tempPath}.meta.json`);
          } catch (cleanupError) {
            // Best effort cleanup only.
          }
        }
        if (isAiAddonCancelError(downloadError)) {
          const message = 'Summaries & Chat setup was cancelled. Partial downloads were removed.';
          if (!hadValidModelBeforeSetup) {
            clearCanceledNewModelEntry(message);
          } else {
            updateManifestFeature({
              userDataDir,
              feature: 'summary',
              fsModule,
              catalog,
              updates: buildFeatureUpdates({
                status: 'notConfigured',
                modelId: selectedModelId,
                artifactId: artifact.artifactId,
                profile,
                validation: createValidation('notConfigured', message, now),
                error: null,
              }),
            });
          }
          await cleanupDownloadedSummaryArtifacts({ includeModel: !hadValidModelBeforeSetup, includeRuntime: !hadValidRuntimeBeforeSetup, keepModelPaths: keptShardPathsOnCancel });
          emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: 'notConfigured', message, modelId: selectedModelId, percent: 0 });
          return checkAiAddonSetupStatus({
            userDataDir,
            platform,
            arch,
            safeStorage,
            fsModule,
            catalog,
            cudaStatus,
            summaryCudaStatus,
            deviceMemory: await readLatestDeviceMemory(),
            summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
            distributionMode,
            resourcesPath,
          });
        }
        const message = downloadError.message || 'Local summary model download failed.';
        updateManifestFeature({
          userDataDir,
          feature: 'summary',
          fsModule,
          catalog,
          updates: buildFeatureUpdates({
            status: 'error',
            modelId: selectedModelId,
            artifactId: artifact.artifactId,
            profile,
            validation: createValidation('error', message, now),
            error: message,
          }),
        });
        const hasResumableMeta = Boolean(
          tempPath
          && typeof fsModule.existsSync === 'function'
          && (fsModule.existsSync(`${tempPath}.meta.json`) || fsModule.existsSync(`${tempPath}.hf-download`)),
        );
        const isChecksumError = Boolean(downloadError && downloadError.code === 'CHECKSUM_MISMATCH');
        const preserveCommittedShards = isMultiShard && !isChecksumError;
        await cleanupDownloadedSummaryArtifacts({
          includeModel: !hadValidModelBeforeSetup && !preserveCommittedShards && (!hasResumableMeta || isChecksumError),
          includeRuntime: !hadValidRuntimeBeforeSetup && (isChecksumError || (!preserveCommittedShards && !hasResumableMeta)),
          includePartial: !hasResumableMeta || isChecksumError,
          keepModelPaths: verifiedShardPaths,
        });
        emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'error', message, modelId: selectedModelId });
        return checkAiAddonSetupStatus({
          userDataDir,
          platform,
          arch,
          safeStorage,
          fsModule,
          catalog,
          cudaStatus,
          summaryCudaStatus,
          deviceMemory: await readLatestDeviceMemory(),
          summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
          distributionMode,
          resourcesPath,
        });
      }

      try {
        throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
      } catch (cancelError) {
        if (unlinkSync) {
          try {
            unlinkSync(tempPath);
          } catch (cleanupError) {
            // Best effort cleanup only.
          }
        }
        const message = 'Summaries & Chat setup was cancelled. Partial downloads were removed.';
        if (!hadValidModelBeforeSetup) {
          clearCanceledNewModelEntry(message);
        } else {
          updateManifestFeature({
            userDataDir,
            feature: 'summary',
            fsModule,
            catalog,
            updates: buildFeatureUpdates({
              status: 'notConfigured',
              modelId: selectedModelId,
              artifactId: artifact.artifactId,
              profile,
              validation: createValidation('notConfigured', message, now),
              error: null,
            }),
          });
        }
        await cleanupDownloadedSummaryArtifacts({ includeModel: !hadValidModelBeforeSetup, includeRuntime: !hadValidRuntimeBeforeSetup, keepModelPaths: keptShardPathsOnCancel });
        emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: 'notConfigured', message, modelId: selectedModelId, percent: 0 });
        return checkAiAddonSetupStatus({
          userDataDir,
          platform,
          arch,
          safeStorage,
          fsModule,
          catalog,
          cudaStatus,
          summaryCudaStatus,
          deviceMemory: await readLatestDeviceMemory(),
          summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
          distributionMode,
          resourcesPath,
        });
      }

      emitSafeProgress(emitProgress, {
        feature: 'summary',
        phase: 'validating',
        message: 'Verifying the Summaries & Chat model download…',
        modelId: selectedModelId,
        percent: Math.round(sliceEnd * 100) / 100,
      });

      // Skip the second full pass only when downloadFile itself hashed this file
      // against the same pin; the Hugging Face and injected downloaders do not.
      let actualSha256;
      try {
        actualSha256 = downloadResultVerifiedSha256(modelDownloadResult, shard.sha256)
          ? shard.sha256
          : await hashFileSha256(tempPath, fsModule);
        throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
      } catch (verifyError) {
        if (unlinkSync) {
          try {
            unlinkSync(tempPath);
          } catch (_cleanupError) {
            // Best effort cleanup only.
          }
        }
        if (isAiAddonCancelError(verifyError)) {
          const message = 'Summaries & Chat setup was cancelled. Partial downloads were removed.';
          if (!hadValidModelBeforeSetup) {
            clearCanceledNewModelEntry(message);
          } else {
            updateManifestFeature({
              userDataDir,
              feature: 'summary',
              fsModule,
              catalog,
              updates: buildFeatureUpdates({
                status: 'notConfigured',
                modelId: selectedModelId,
                artifactId: artifact.artifactId,
                profile,
                validation: createValidation('notConfigured', message, now),
                error: null,
              }),
            });
          }
          await cleanupDownloadedSummaryArtifacts({ includeModel: !hadValidModelBeforeSetup, includeRuntime: !hadValidRuntimeBeforeSetup, keepModelPaths: keptShardPathsOnCancel });
          emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status: 'notConfigured', message, modelId: selectedModelId, percent: 0 });
          return checkAiAddonSetupStatus({
            userDataDir,
            platform,
            arch,
            safeStorage,
            fsModule,
            catalog,
            cudaStatus,
            summaryCudaStatus,
            deviceMemory: await readLatestDeviceMemory(),
            summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
            distributionMode,
            resourcesPath,
          });
        }
        const message = verifyError?.message || 'Failed to verify downloaded summary setup artifact.';
        updateManifestFeature({
          userDataDir,
          feature: 'summary',
          fsModule,
          catalog,
          updates: buildFeatureUpdates({
            status: 'error',
            modelId: selectedModelId,
            artifactId: artifact.artifactId,
            profile,
            validation: createValidation('error', message, now),
            error: message,
          }),
        });
        await cleanupDownloadedSummaryArtifacts({ includeModel: !hadValidModelBeforeSetup, includeRuntime: !hadValidRuntimeBeforeSetup, keepModelPaths: verifiedShardPaths });
        emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'error', message, modelId: selectedModelId });
        return checkAiAddonSetupStatus({
          userDataDir,
          platform,
          arch,
          safeStorage,
          fsModule,
          catalog,
          cudaStatus,
          summaryCudaStatus,
          deviceMemory: await readLatestDeviceMemory(),
          summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
          distributionMode,
          resourcesPath,
        });
      }
      if (actualSha256 !== shard.sha256) {
        if (unlinkSync) {
          try {
            unlinkSync(tempPath);
          } catch (cleanupError) {
            // Best effort cleanup only.
          }
        }
        const message = 'Downloaded summary setup artifact checksum does not match the pinned checksum.';
        updateManifestFeature({
          userDataDir,
          feature: 'summary',
          fsModule,
          catalog,
          updates: buildFeatureUpdates({
            status: 'error',
            modelId: selectedModelId,
            artifactId: artifact.artifactId,
            profile,
            validation: createValidation('error', message, now),
            error: message,
          }),
        });
        await cleanupDownloadedSummaryArtifacts({ includeModel: !hadValidModelBeforeSetup, includeRuntime: !hadValidRuntimeBeforeSetup, keepModelPaths: verifiedShardPaths });
        emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'error', message, modelId: selectedModelId });
        return checkAiAddonSetupStatus({
          userDataDir,
          platform,
          arch,
          safeStorage,
          fsModule,
          catalog,
          cudaStatus,
          summaryCudaStatus,
          deviceMemory: await readLatestDeviceMemory(),
          summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
          distributionMode,
          resourcesPath,
        });
      }

      if (!renameSync) {
        throw new Error('File system does not support installing summary setup artifacts.');
      }
      try {
        await runExclusiveMutation(async () => renameSync(tempPath, artifactPath));
        verifiedShardPaths.add(artifactPath);
      } catch (installError) {
        if (unlinkSync) {
          try {
            unlinkSync(tempPath);
          } catch (_cleanupError) {
            // Best effort cleanup only.
          }
        }
        const message = installError?.message || 'Failed to install downloaded summary setup artifact.';
        updateManifestFeature({
          userDataDir,
          feature: 'summary',
          fsModule,
          catalog,
          updates: buildFeatureUpdates({
            status: 'error',
            modelId: selectedModelId,
            artifactId: artifact.artifactId,
            profile,
            validation: createValidation('error', message, now),
            error: message,
          }),
        });
        await cleanupDownloadedSummaryArtifacts({ includeModel: !hadValidModelBeforeSetup, includeRuntime: !hadValidRuntimeBeforeSetup, keepModelPaths: verifiedShardPaths });
        emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'error', message, modelId: selectedModelId });
        return checkAiAddonSetupStatus({
          userDataDir,
          platform,
          arch,
          safeStorage,
          fsModule,
          catalog,
          cudaStatus,
          summaryCudaStatus,
          deviceMemory: await readLatestDeviceMemory(),
          summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
          distributionMode,
          resourcesPath,
        });
      }
      completedModelBytes += shardBytes;
    }
  }

  try {
    const validated = await validateSummaryModel({
      userDataDir,
      platform,
      arch,
      modelId: selectedModelId,
      profile,
      safeStorage,
      fsModule,
      catalog,
      now,
      emitProgress,
      runtimeValidator,
      cancelSignal,
      cudaStatus,
      summaryCudaStatus,
      deviceMemory: initialDeviceMemory,
      getDeviceMemory,
      runExclusiveMutation,
      validationPercent: cache.valid ? 95 : 100,
      distributionMode,
      resourcesPath,
    });
    const persistedSelectedEntry = loadManifest({ userDataDir, fsModule, catalog }).summaryLibrary.models[selectedModelId];
    const validatedSelectedEntry = validated?.summaryLibrary?.models?.find((item) => item.modelId === selectedModelId)
      || (validated?.features?.summary?.modelId === selectedModelId ? validated.features.summary : null);
    const selectedValidationStatus = persistedSelectedEntry?.status
      || validatedSelectedEntry?.status
      || validated?.features?.summary?.status;
    const selectedValidationError = persistedSelectedEntry?.error
      || validatedSelectedEntry?.error
      || (validated?.features?.summary?.modelId === selectedModelId ? validated.features.summary.error : null);
    if (!isStore && repairingLegacyRuntime && hadValidModelBeforeSetup && selectedValidationStatus !== 'ready') {
      const { legacyLabel, targetLabel } = describeLegacySummaryRuntimeRepair(installedRuntimeCache, runtimeArtifact);
      const detail = selectedValidationError || `${targetLabel} failed validation`;
      const message = `Repair failed: ${detail}. The model keeps using ${legacyLabel}.`;
      await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: true });
      updateManifestFeature({
        userDataDir,
        feature: 'summary',
        fsModule,
        catalog,
        updates: buildFeatureUpdates({
          status: 'ready',
          modelId: selectedModelId,
          artifactId: artifact && artifact.artifactId,
          profile,
          validation: createValidation('error', message, now),
          error: message,
        }),
      });
      emitSafeProgress(emitProgress, { feature: 'summary', phase: 'error', status: 'ready', message, modelId: selectedModelId });
      return checkAiAddonSetupStatus({
        userDataDir,
        platform,
        arch,
        safeStorage,
        fsModule,
        catalog,
        verifyChecksums: true,
        verifySelectedSummaryOnly: true,
        cudaStatus,
        summaryCudaStatus,
        deviceMemory: await readLatestDeviceMemory(),
        summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
        distributionMode,
        resourcesPath,
      });
    }
    await commitPromotedRuntime();
    return validated;
  } catch (validationError) {
    if (isAiAddonCancelError(validationError)) {
      const keepLegacy = repairingLegacyRuntime && hadValidModelBeforeSetup;
      const status = (hadValidModelBeforeSetup && hadValidRuntimeBeforeSetup) || keepLegacy
        ? 'ready'
        : (hadValidModelBeforeSetup ? canceledValidModelStatus : 'notConfigured');
      const percent = status === 'ready' ? 100 : 0;
      const { legacyLabel } = describeLegacySummaryRuntimeRepair(installedRuntimeCache, runtimeArtifact);
      const message = keepLegacy
        ? `Repair was cancelled. The model keeps using ${legacyLabel} until Repair finishes.`
        : hadValidModelBeforeSetup && hadValidRuntimeBeforeSetup
          ? 'Summaries & Chat setup was cancelled. Existing local model and runtime were kept.'
          : 'Summaries & Chat setup was cancelled. Partial downloads were removed.';
      await cleanupDownloadedSummaryArtifacts({
        includeModel: !hadValidModelBeforeSetup,
        includeRuntime: !hadValidRuntimeBeforeSetup,
        keepModelPaths: keptShardPathsOnCancel,
      });
      if (!hadValidModelBeforeSetup) {
        clearCanceledNewModelEntry(message);
      } else {
        updateManifestFeature({
          userDataDir,
          feature: 'summary',
          fsModule,
          catalog,
          updates: buildFeatureUpdates({
            status,
            modelId: selectedModelId,
            artifactId: artifact && artifact.artifactId,
            profile,
            validation: createValidation(status, message, now),
            error: status === 'error' ? canceledValidModelError : null,
          }),
        });
      }
      emitSafeProgress(emitProgress, { feature: 'summary', phase: 'cancelled', status, message, modelId: selectedModelId, percent });
      return checkAiAddonSetupStatus({
        userDataDir,
        platform,
        arch,
        safeStorage,
        fsModule,
        catalog,
        cudaStatus,
        summaryCudaStatus,
        deviceMemory: await readLatestDeviceMemory(),
        summaryModelId: getSummaryStatusTargetModelId({ userDataDir, selectedModelId, fsModule, catalog }),
        distributionMode,
        resourcesPath,
      });
    }
    if (!isStore && repairingLegacyRuntime && hadValidModelBeforeSetup && promotedRuntimeState) {
      await cleanupDownloadedSummaryArtifacts({ includeModel: false, includeRuntime: true });
    }
    throw validationError;
  }
}

function validateSummaryModelRemovalRequest({
  userDataDir,
  modelId,
  replacementModelId,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
} = {}) {
  const manifest = loadManifest({ userDataDir, fsModule, catalog });
  const selectedModelId = modelId || manifest.summaryLibrary.defaultModelId || resolveModelId('summary', null, catalog);
  if (!getKnownSummaryModelById(selectedModelId, catalog)) {
    throw new Error('Unknown summary model.');
  }
  const pending = manifest.summaryLibrary.models[selectedModelId];
  const alternatives = Object.entries(manifest.summaryLibrary.models)
    .filter(([id, entry]) => id !== selectedModelId && entry.status === 'ready')
    .map(([id]) => id);
  const savedReplacementId = pending?.replacementModelId;
  const resolvedReplacementId = replacementModelId || (alternatives.includes(savedReplacementId) ? savedReplacementId : undefined);
  if (manifest.summaryLibrary.defaultModelId === selectedModelId && alternatives.length > 1 && !resolvedReplacementId) {
    throw new Error('Choose a replacement default before removing this model.');
  }
  if (resolvedReplacementId && !alternatives.includes(resolvedReplacementId)) {
    throw new Error('Replacement summary model is not ready.');
  }
  return {
    manifest,
    selectedModelId,
    replacementModelId: resolvedReplacementId,
    alternatives,
  };
}

async function removeSummaryModel({
  userDataDir, platform = process.platform, arch = process.arch, modelId,
  replacementModelId, safeStorage, fsModule = fs, catalog = AI_MODEL_CATALOG,
  now = () => new Date().toISOString(), emitProgress, cudaStatus = null, summaryCudaStatus = null, deviceMemory,
  runExclusiveMutation = async (operation) => operation(),
  distributionMode = null,
  resourcesPath = process.resourcesPath,
} = {}) {
  const isStore = isStoreSummaryDistribution(distributionMode);
  const validated = validateSummaryModelRemovalRequest({
    userDataDir,
    modelId,
    replacementModelId,
    fsModule,
    catalog,
  });
  const { manifest, selectedModelId, alternatives } = validated;
  const resolvedReplacementId = validated.replacementModelId;
  const entry = manifest.summaryLibrary.models[selectedModelId] || { modelId: selectedModelId, status: 'error' };
  entry.status = 'error';
  entry.error = 'Removal is incomplete. Retry removal.';
  entry.removalPending = true;
  entry.replacementModelId = resolvedReplacementId || alternatives[0] || null;
  manifest.summaryLibrary.models[selectedModelId] = entry;
  if (manifest.summaryLibrary.defaultModelId === selectedModelId) {
    manifest.summaryLibrary.defaultModelId = entry.replacementModelId;
    manifest.features.summary = manifest.summaryLibrary.models[entry.replacementModelId] || {
      status: 'notConfigured', modelId: selectedModelId, artifactId: null,
      lastValidation: createValidation('notConfigured', 'No default summary model is installed.', now), error: null,
    };
  }
  saveAiAddonManifest({ userDataDir, manifest, fsModule, catalog });
  emitSafeProgress(emitProgress, { feature: 'summary', phase: 'removing', message: 'Removing the Summaries & Chat model…', modelId: selectedModelId });
  try {
    await runExclusiveMutation(async () => {
      fsModule.rmSync(getSummaryModelCacheDir(userDataDir, selectedModelId), { recursive: true, force: true });
      if (isStore) {
        return;
      }
      const artifact = getSummaryArtifactForPlatform(selectedModelId, platform, arch, catalog);
      const primaryRuntime = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, selectedModelId);
      const candidateRuntimes = [
        primaryRuntime,
        ...getCompatibleLegacySummaryRuntimes(platform, arch, catalog, selectedModelId),
      ].filter((runtime) => runtime && runtime.id);
      const seenRuntimeIds = new Set();
      for (const candidateRuntime of candidateRuntimes) {
        if (seenRuntimeIds.has(candidateRuntime.id)) {
          continue;
        }
        seenRuntimeIds.add(candidateRuntime.id);
        const otherReference = hasOtherActiveSummaryRuntimeReference({
          userDataDir,
          manifest,
          excludeModelId: selectedModelId,
          runtimeId: candidateRuntime.id,
          platform,
          arch,
          fsModule,
          catalog,
        });
        if (!otherReference) {
          const shared = getSharedSummaryRuntimeDir(
            userDataDir,
            artifact ? { ...artifact, runtimeArtifactId: candidateRuntime.id } : null,
            catalog,
          );
          if (shared) {
            for (const dir of [shared, `${shared}.staging`, `${shared}.backup`, `${shared}.adopting`]) {
              fsModule.rmSync(dir, { recursive: true, force: true });
            }
          }
        }
      }
    });
  } catch (error) {
    throw new Error('Could not remove the local summary model. Retry removal in Settings.', { cause: error });
  }
  delete manifest.summaryLibrary.models[selectedModelId];
  manifest.features.summary = manifest.summaryLibrary.models[manifest.summaryLibrary.defaultModelId] || {
    status: 'notConfigured', modelId: selectedModelId, artifactId: null,
    lastValidation: createValidation('notConfigured', 'Local summary model was removed.', now), error: null,
  };
  saveAiAddonManifest({ userDataDir, manifest, fsModule, catalog });
  return checkAiAddonSetupStatus({
    userDataDir,
    platform,
    arch,
    safeStorage,
    fsModule,
    catalog,
    cudaStatus,
    summaryCudaStatus,
    deviceMemory,
    distributionMode,
    resourcesPath,
  });
}

module.exports = {
  installSummaryRuntime,
  setupSummaryModel,
  validateSummaryModel,
  removeSummaryModel,
  validateSummaryModelRemovalRequest,
};
