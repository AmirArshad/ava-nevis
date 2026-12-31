'use strict';

// Download, extract and check the pinned llama.cpp runtime.

const fs = require('fs');
const {
  AI_MODEL_CATALOG,
  getSummaryArtifactForPlatform,
  getSummaryRuntimeArtifactForPlatform,
} = require('../ai-addon-state');
const {
  emitSafeProgress,
  clampBytes,
  throwIfAiAddonCanceled,
  isAiAddonCancelError,
} = require('./progress-events');
const { downloadResultVerifiedSha256 } = require('./download-helpers');
const { createResumeReport, downloadKept, getSavedBytes } = require('./download-parts');
const {
  checkSummaryRuntimeCache,
  getSummaryRuntimeArchivePath,
  getSummaryRuntimeDir,
  getSummaryRuntimeExecutablePath,
  bindFsMethod,
  getSummaryRuntimeExtractDir,
  getSummaryRuntimeArchiveDir,
  hashFileSha256,
  validateSummaryRuntimeArtifact,
} = require('./manifest-store');
const { isStoreSummaryDistribution } = require('./manifest-paths');
const { extractRuntimeArchive, finalizeInstalledRuntimeExecutable } = require('./archive-install');
const {
  createStoreRuntimeDownloadDisabledError,
} = require('../main/distribution-mode');
const { renameWithRetrySync } = require('../main-process/rename-retry');

async function installSummaryRuntime({
  userDataDir,
  platform,
  arch,
  modelId,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  emitProgress: sendProgress,
  downloader = downloadKept,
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

  const resume = createResumeReport({
    savedBytes: getSavedBytes({
      userDataDir, fsModule, files: runtimeArtifact.artifacts.map((archive) => ({ ...archive, urls: [archive.downloadUrl] })),
    }),
    emit: (event) => sendProgress?.(event),
  });
  const emitProgress = resume.emit;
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
        userDataDir,
        onStartedAgain: resume.onStartedAgain,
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

    let actualSha256;
    try {
      emitSafeProgress(emitProgress, {
        feature: 'summary',
        phase: 'validating',
        message: 'Verifying the Summaries & Chat runtime download…',
        modelId,
        percent: mapRuntimePercent(sliceStart + sliceSpan * 0.95),
      });
      throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
      actualSha256 = downloadResultVerifiedSha256(runtimeDownloadResult, runtimeArchive.sha256)
        ? runtimeArchive.sha256
        : await hashFileSha256(tempPath, fsModule, cancelSignal);
    } catch (verifyError) {
      if (unlinkSync) {
        try {
          unlinkSync(tempPath);
        } catch (cleanupError) {
          // Best effort cleanup only.
        }
      }
      throw verifyError;
    }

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
    renameWithRetrySync(tempPath, archivePath, fsModule);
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

module.exports = {
  isStoreSummaryDistribution,
  installSummaryRuntime,
};
