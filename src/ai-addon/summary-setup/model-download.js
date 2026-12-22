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
  checkAiAddonSetupStatus,
  getSummaryArtifactFilePaths,
  bindFsMethod,
  updateManifestFeature,
  hashFileSha256,
  createValidation,
  buildFeatureUpdates,
} = require('../manifest-store');
const { getSummaryStatusTargetModelId } = require('./setup-helpers');

// Keeps a file from an earlier run when its full hash still matches, and removes it
// when it does not. `done` ends the setup with the status promise in `result`.
async function reuseExistingShard({
  request, artifactPath, shard, verifiedShardPaths, keptShardPathsOnCancel, hadValidModelBeforeSetup,
  clearCanceledNewModelEntry, cleanupDownloadedSummaryArtifacts, hadValidRuntimeBeforeSetup, summarySetupState,
  shardBytes, sliceEnd, totalModelBytes, unlinkSync,
}) {
  const {
    userDataDir, platform, arch, selectedModelId, artifact, profile, safeStorage, fsModule, catalog, now,
    emitProgress, cancelSignal, cudaStatus, summaryCudaStatus, readLatestDeviceMemory, runExclusiveMutation,
    distributionMode, resourcesPath,
  } = request;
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
    return { done: true, result: checkAiAddonSetupStatus({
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
    }) };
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
    return { done: true, result: checkAiAddonSetupStatus({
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
    }) };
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

// Downloads one file next to its place. A download that can go on later keeps its part.
async function fetchModelShard({
  request, isMultiShard, shard, tempPath, sliceStart, sliceSpan, shardBytes, totalModelBytes, summarySetupState,
  unlinkSync, hadValidModelBeforeSetup, clearCanceledNewModelEntry, cleanupDownloadedSummaryArtifacts,
  hadValidRuntimeBeforeSetup, keptShardPathsOnCancel, verifiedShardPaths,
}) {
  const {
    userDataDir, platform, arch, selectedModelId, artifact, profile, safeStorage, fsModule, catalog, now,
    emitProgress, downloader, huggingFaceDownloader, pythonExe, backendPath, cancelSignal, cudaStatus,
    summaryCudaStatus, readLatestDeviceMemory, distributionMode, resourcesPath,
  } = request;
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
      return { done: true, result: checkAiAddonSetupStatus({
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
      }) };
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
    return { done: true, result: checkAiAddonSetupStatus({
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
    }) };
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
    return { done: true, result: checkAiAddonSetupStatus({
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
    }) };
  }
  return { done: false, modelDownloadResult };
}

// Checks the downloaded file and moves it in.
async function verifyAndInstallShard({
  request, sliceEnd, modelDownloadResult, shard, tempPath, unlinkSync, hadValidModelBeforeSetup,
  clearCanceledNewModelEntry, cleanupDownloadedSummaryArtifacts, hadValidRuntimeBeforeSetup,
  keptShardPathsOnCancel, verifiedShardPaths, renameSync, artifactPath, summarySetupState, shardBytes,
}) {
  const {
    userDataDir, platform, arch, selectedModelId, artifact, profile, safeStorage, fsModule, catalog, now,
    emitProgress, cancelSignal, cudaStatus, summaryCudaStatus, readLatestDeviceMemory, runExclusiveMutation,
    distributionMode, resourcesPath,
  } = request;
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
      return { done: true, result: checkAiAddonSetupStatus({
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
      }) };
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
    return { done: true, result: checkAiAddonSetupStatus({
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
    }) };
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
    return { done: true, result: checkAiAddonSetupStatus({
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
    }) };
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
    return { done: true, result: checkAiAddonSetupStatus({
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
    }) };
  }
  summarySetupState.completedModelBytes += shardBytes;
  return { done: false };
}

// Runs the three steps above for each file. The first one that ends the setup ends the loop.
async function downloadModelFiles({
  request, runtimeOnlyRepair, cleanupDownloadedSummaryArtifacts, hadValidRuntimeBeforeSetup, runtimeCache,
  runtimeEndPercent, summarySetupState, keptShardPathsOnCancel, hadValidModelBeforeSetup,
  clearCanceledNewModelEntry,
}) {
  const { userDataDir, artifact, fsModule } = request;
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
  // Shards whose full pinned hash matched in this run; a later failure keeps them.
  const verifiedShardPaths = new Set();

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
        request, artifactPath, shard, verifiedShardPaths, keptShardPathsOnCancel, hadValidModelBeforeSetup,
        clearCanceledNewModelEntry, cleanupDownloadedSummaryArtifacts, hadValidRuntimeBeforeSetup, summarySetupState,
        shardBytes, sliceEnd, totalModelBytes, unlinkSync,
      });
      if (reuseStep.done) return reuseStep;
      if (reuseStep.reused) continue;
    }

    const fetchStep = await fetchModelShard({
      request, isMultiShard, shard, tempPath, sliceStart, sliceSpan, shardBytes, totalModelBytes, summarySetupState,
      unlinkSync, hadValidModelBeforeSetup, clearCanceledNewModelEntry, cleanupDownloadedSummaryArtifacts,
      hadValidRuntimeBeforeSetup, keptShardPathsOnCancel, verifiedShardPaths,
    });
    if (fetchStep.done) return fetchStep;

    const installStep = await verifyAndInstallShard({
      request, sliceEnd, modelDownloadResult: fetchStep.modelDownloadResult, shard, tempPath, unlinkSync,
      hadValidModelBeforeSetup, clearCanceledNewModelEntry, cleanupDownloadedSummaryArtifacts,
      hadValidRuntimeBeforeSetup, keptShardPathsOnCancel, verifiedShardPaths, renameSync, artifactPath,
      summarySetupState, shardBytes,
    });
    if (installStep.done) return installStep;
  }
  return { done: false };
}

module.exports = { downloadModelFiles };
