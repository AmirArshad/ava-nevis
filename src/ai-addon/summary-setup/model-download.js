'use strict';

// Downloads the files of a summary model, one after the other, and checks each
// against its pin before it moves in.

const path = require('path');
const {
  emitSafeProgress,
  clampPercent,
  clampBytes,
  throwIfAiAddonCanceled,
  isAiAddonCancelError,
} = require('../progress-events');
const {
  downloadResultVerifiedSha256,
  isHuggingFaceSummaryArtifact,
} = require('../download-helpers');
const {
  getSummaryArtifactFilePaths,
  bindFsMethod,
  hashFileSha256,
} = require('../manifest-store');
const { createResumeReport, getSavedBytes } = require('../download-parts');
const { SOURCE_BLOCKED, SOURCE_UNREACHABLE } = require('../download-request-failure');
const { renameWithRetrySync } = require('../../main-process/rename-retry');
const { listSummaryDownloads } = require('./setup-helpers');

// Keeps a file from an earlier run when its full hash still matches, and removes it
// when it does not. `done` ends the setup with the status promise in `result`.
async function reuseExistingShard({
  request, artifactPath, shard, endCancelled, endFailedDownload, summarySetupState, shardBytes, sliceEnd,
  totalModelBytes, unlinkSync,
}) {
  const { selectedModelId, artifact, fsModule, emitProgress, cancelSignal, runExclusiveMutation } = request;
  let existingSha256 = null;
  try {
    existingSha256 = await hashFileSha256(artifactPath, fsModule, cancelSignal);
  } catch (existingHashError) {
    if (isAiAddonCancelError(existingHashError)) return endCancelled();
    return endFailedDownload(existingHashError?.message || 'Could not verify existing local summary model shard.');
  }
  try {
    throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
  } catch (cancelError) {
    return endCancelled();
  }
  if (existingSha256 === shard.sha256) {
    summarySetupState.completedModelBytes += shardBytes;
    emitSafeProgress(emitProgress, {
      feature: 'summary',
      phase: 'validating',
      message: 'Verifying the Summaries & Chat model download…',
      percent: Math.round(sliceEnd * 100) / 100,
      downloadedBytes: clampBytes(summarySetupState.completedModelBytes, totalModelBytes),
      totalBytes: totalModelBytes || artifact.estimatedSizeBytes,
      modelId: selectedModelId,
    });
    return { done: false, reused: true };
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
  return { done: false, reused: false };
}

// The app's own downloader goes on where an earlier one stopped. The Python helper cannot, and is only asked when the
// source cannot be reached or is blocked without it, because it uses the proxy that is set in the system. A saved part shows that the
// source was reached before: then the network is down, and the helper would only start the file from the beginning.
function createShardDownload({ request, shardArtifact, tempPath, onStartedAgain }) {
  const {
    userDataDir, fsModule, downloader, huggingFaceDownloader, pythonExe, backendPath, cancelSignal,
  } = request;
  // What the helper leaves when it does not finish, also in an earlier version. Nothing continues it.
  const removeHelperFiles = () => fsModule.rmSync?.(`${tempPath}.hf-download`, { recursive: true, force: true });
  return async (options) => {
    try {
      removeHelperFiles();
      return await downloader({ ...options, userDataDir, onStartedAgain });
    } catch (error) {
      const file = { urls: [options.url], sha256: options.expectedSha256, sizeBytes: options.expectedSizeBytes };
      if (![SOURCE_UNREACHABLE, SOURCE_BLOCKED].includes(error.failureCode) || cancelSignal?.aborted || getSavedBytes({ userDataDir, files: [file], fsModule }) > 0
        || !(isHuggingFaceSummaryArtifact(shardArtifact) && pythonExe && backendPath)) throw error;
      try {
        return await huggingFaceDownloader({ ...options, artifact: shardArtifact, userDataDir, pythonExe, backendPath, fsModule });
      } catch (helperError) {
        try {
          removeHelperFiles();
        } catch (_cleanupError) {
          // Held by another program. The next attempt tries again.
        }
        throw helperError;
      }
    }
  };
}

// Downloads one file next to its place. A download that can go on later keeps its part.
async function fetchModelShard({
  request, isMultiShard, shard, artifactPath, tempPath, sliceStart, sliceSpan, shardBytes, totalModelBytes,
  summarySetupState, resume, endCancelled, endFailedDownload,
}) {
  const { selectedModelId, artifact, fsModule, cancelSignal } = request;
  const emitProgress = resume.emit;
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
    const download = createShardDownload({ request, shardArtifact, tempPath, onStartedAgain: resume.onStartedAgain });
    modelDownloadResult = await download({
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
          ? clampBytes(summarySetupState.completedModelBytes + (progress.downloaded || 0), aggregateTotal)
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
    if (isAiAddonCancelError(downloadError)) {
      return endCancelled();
    }
    const hasResumableMeta = Boolean(
      tempPath
      && typeof fsModule.existsSync === 'function'
      && fsModule.existsSync(`${tempPath}.meta.json`),
    );
    return endFailedDownload(downloadError.message || 'Local summary model download failed.', {
      failedPath: artifactPath,
      keepPartial: hasResumableMeta && downloadError.code !== 'CHECKSUM_MISMATCH',
    });
  }

  try {
    throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
  } catch (cancelError) {
    return endCancelled();
  }
  return { done: false, modelDownloadResult };
}

// Checks the downloaded file and moves it in.
async function verifyAndInstallShard({
  request, sliceEnd, modelDownloadResult, shard, artifactPath, tempPath, endCancelled, endFailedDownload,
  renameSync, summarySetupState, shardBytes,
}) {
  const { selectedModelId, fsModule, emitProgress, cancelSignal, runExclusiveMutation } = request;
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
      : await hashFileSha256(tempPath, fsModule, cancelSignal);
    throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
  } catch (verifyError) {
    if (isAiAddonCancelError(verifyError)) {
      return endCancelled();
    }
    return endFailedDownload(verifyError?.message || 'Failed to verify downloaded summary setup artifact.', { failedPath: artifactPath });
  }
  if (actualSha256 !== shard.sha256) {
    return endFailedDownload('Downloaded summary setup artifact checksum does not match the pinned checksum.', { failedPath: artifactPath });
  }

  if (!renameSync) {
    throw new Error('File system does not support installing summary setup artifacts.');
  }
  try {
    await runExclusiveMutation(async () => renameWithRetrySync(tempPath, artifactPath, fsModule));
  } catch (installError) {
    return endFailedDownload(installError?.message || 'Failed to install downloaded summary setup artifact.', { failedPath: artifactPath });
  }
  summarySetupState.completedModelBytes += shardBytes;
  return { done: false };
}

// Runs the three steps above for each file. The first one that ends the setup ends the loop.
async function downloadModelFiles({
  request, runtimeCache, runtimeEndPercent, summarySetupState, endCancelled, endFailedDownload,
}) {
  const { userDataDir, artifact, fsModule } = request;
  const artifactFiles = getSummaryArtifactFilePaths(userDataDir, artifact);
  const isMultiShard = Array.isArray(artifact.files) && artifact.files.length > 1;
  const mkdirSync = bindFsMethod(fsModule, 'mkdirSync');
  const renameSync = bindFsMethod(fsModule, 'renameSync');
  const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const modelStartPercent = !runtimeCache.valid ? runtimeEndPercent : 0;
  const totalModelBytes = artifactFiles.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0)
    || Math.max(0, Number(artifact.estimatedSizeBytes || artifact.source?.sizeBytes) || 0);

  // The files that are in place already count as downloaded, so what is saved comes on top of them.
  const committedBytes = isMultiShard
    ? artifactFiles.reduce((sum, file) => sum + (existsSync?.(file.filePath) ? Number(file.sizeBytes) || 0 : 0), 0) : 0;
  const files = listSummaryDownloads(artifact, null).filter((file) => !isMultiShard
    || !existsSync?.(artifactFiles.find(({ fileName }) => fileName === file.fileName).filePath));
  const savedBytes = getSavedBytes({ userDataDir, files, fsModule });
  const resume = createResumeReport({
    savedBytes: savedBytes > 0 ? committedBytes + savedBytes : 0, emit: (event) => request.emitProgress?.(event),
  });

  for (let index = 0; index < artifactFiles.length; index += 1) {
    const shard = artifactFiles[index];
    const artifactPath = shard.filePath;
    const tempPath = `${artifactPath}.download`;
    const shardBytes = Math.max(0, Number(shard.sizeBytes) || 0);
    const sliceStart = isMultiShard
      ? (totalModelBytes > 0
        ? modelStartPercent + ((100 - modelStartPercent) * (summarySetupState.completedModelBytes / totalModelBytes))
        : modelStartPercent + ((100 - modelStartPercent) * (index / artifactFiles.length)))
      : modelStartPercent;
    const sliceEnd = isMultiShard
      ? (totalModelBytes > 0
        ? modelStartPercent + ((100 - modelStartPercent) * ((summarySetupState.completedModelBytes + shardBytes) / totalModelBytes))
        : modelStartPercent + ((100 - modelStartPercent) * ((index + 1) / artifactFiles.length)))
      : 100;
    const sliceSpan = Math.max(0, sliceEnd - sliceStart);
    if (mkdirSync) {
      mkdirSync(path.dirname(artifactPath), { recursive: true });
    }

    if (isMultiShard && existsSync?.(artifactPath)) {
      const reuseStep = await reuseExistingShard({
        request, artifactPath, shard, endCancelled, endFailedDownload, summarySetupState, shardBytes, sliceEnd,
        totalModelBytes, unlinkSync,
      });
      if (reuseStep.done) return reuseStep;
      if (reuseStep.reused) continue;
    }

    const fetchStep = await fetchModelShard({
      request, isMultiShard, shard, artifactPath, tempPath, sliceStart, sliceSpan, shardBytes, totalModelBytes,
      summarySetupState, resume, endCancelled, endFailedDownload,
    });
    if (fetchStep.done) return fetchStep;

    const installStep = await verifyAndInstallShard({
      request, sliceEnd, modelDownloadResult: fetchStep.modelDownloadResult, shard, artifactPath, tempPath,
      endCancelled, endFailedDownload, renameSync, summarySetupState, shardBytes,
    });
    if (installStep.done) return installStep;
  }
  return { done: false };
}

module.exports = { downloadModelFiles };
