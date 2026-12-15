(function initCudaMigrationHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.cudaMigrationHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildCudaMigrationHelpers() {
  'use strict';

  const CUDA_MIGRATION_DOWNLOAD_ID = 'cuda-migration';

  const CUDA_MIGRATION_STEP_KINDS = Object.freeze({
    UNLOAD_MODEL: 'unload-model',
    REMOVE_LEGACY_CUDA12: 'remove-legacy-cuda12',
    REPAIR_PARAKEET_CUDA: 'repair-parakeet-cuda',
    REPAIR_SUMMARY_MODEL: 'repair-summary-model',
  });

  const CANCEL_ERROR_CODES = new Set([
    'AI_ADDON_SETUP_CANCELLED',
    'PARAKEET_SETUP_CANCELLED',
  ]);

  function normalizePositiveBytes(value) {
    if (value == null || value === '') return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return Math.floor(numeric);
  }

  function normalizeNonNegativeBytes(value) {
    if (value == null || value === '') return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    return Math.floor(numeric);
  }

  function defaultFormatBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return '';
    if (value === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let size = value;
    let unitIndex = 0;
    while (size >= 1024 && unitIndex < units.length - 1) {
      size /= 1024;
      unitIndex += 1;
    }
    const decimals = unitIndex >= 2 && size < 10 ? 1 : (unitIndex >= 3 ? 2 : 0);
    return `${size.toFixed(decimals)} ${units[unitIndex]}`;
  }

  function isSummaryRepairBlockedOnlyByLoadedModel(repairFit, loadedModelState) {
    return Boolean(
      loadedModelState
      && loadedModelState.status === 'loaded'
      && repairFit
      && repairFit.blocked === true
      && repairFit.status === 'needs_more_memory'
      && repairFit.memoryType !== 'unified memory'
      && repairFit.minimumRuntimeBytes != null
      && repairFit.totalMemoryBytes != null
      && repairFit.totalMemoryBytes >= repairFit.minimumRuntimeBytes
      && repairFit.availableMemoryBytes != null
      && repairFit.availableMemoryBytes < repairFit.minimumRuntimeBytes,
    );
  }

  function detectLegacySummaryModels(aiStatus, loadedModelState) {
    const results = [];
    const libraryModels = aiStatus && aiStatus.summaryLibrary && Array.isArray(aiStatus.summaryLibrary.models)
      ? aiStatus.summaryLibrary.models
      : null;

    if (libraryModels) {
      for (const model of libraryModels) {
        if (!model || typeof model !== 'object') continue;
        if (model.installed !== true || model.removalPending === true) continue;
        if (model.runtimeOutdated !== true || model.legacyCudaMajor !== 12) continue;

        const repairFit = model.repairFit || null;
        const blockedOnlyByLoadedModel = isSummaryRepairBlockedOnlyByLoadedModel(repairFit, loadedModelState);
        const blocked = !blockedOnlyByLoadedModel && (
          model.repairAvailable === false
          || Boolean(repairFit && repairFit.blocked === true)
        );
        const blockedReason = blocked
          ? String(model.repairBlockedReason || (repairFit && repairFit.reason) || 'This device does not meet CUDA 13 requirements.').trim()
          : null;

        results.push({
          modelId: String(model.modelId || '').trim(),
          modelName: String(model.modelName || model.modelId || 'Summaries & Chat model').trim(),
          runtimeDownloadBytes: normalizeNonNegativeBytes(model.runtimeDownloadBytes),
          remainingModelDownloadBytes: normalizeNonNegativeBytes(model.remainingModelDownloadBytes) || 0,
          modelWeightsValid: model.modelWeightsValid !== false,
          blocked,
          blockedReason,
        });
      }
      return results.filter((item) => Boolean(item.modelId));
    }

    // Fallback when summaryLibrary is absent
    const summary = aiStatus && aiStatus.features && aiStatus.features.summary
      ? aiStatus.features.summary
      : null;
    if (!summary || typeof summary !== 'object') {
      return results;
    }

    const legacyMajor = summary.legacyCudaMajor ?? (summary.runtimeCache && summary.runtimeCache.legacyCudaMajor);
    const isInstalled = Boolean(
      summary.status === 'ready'
      || summary.setupComplete === true
      || (summary.cache && summary.cache.installed === true),
    );
    if (!isInstalled || summary.runtimeOutdated !== true || legacyMajor !== 12) {
      return results;
    }

    const repairFit = summary.repairFit || null;
    const blockedOnlyByLoadedModel = isSummaryRepairBlockedOnlyByLoadedModel(repairFit, loadedModelState);
    const blocked = !blockedOnlyByLoadedModel && (
      summary.repairAvailable === false
      || Boolean(repairFit && repairFit.blocked === true)
    );
    const blockedReason = blocked
      ? String(summary.repairBlockedReason || (repairFit && repairFit.reason) || 'This device does not meet CUDA 13 requirements.').trim()
      : null;
    const modelId = String(summary.modelId || '').trim() || 'default';
    results.push({
      modelId,
      modelName: String(summary.modelName || modelId || 'Summaries & Chat model').trim(),
      runtimeDownloadBytes: normalizeNonNegativeBytes(summary.runtimeDownloadBytes),
      remainingModelDownloadBytes: normalizeNonNegativeBytes(summary.remainingModelDownloadBytes) || 0,
      modelWeightsValid: summary.modelWeightsValid !== false,
      blocked,
      blockedReason,
    });
    return results;
  }

  function detectLegacyParakeetCuda(platform, parakeetCudaStatus, parakeetEngineStatus) {
    const candidate = (parakeetCudaStatus && typeof parakeetCudaStatus === 'object')
      ? parakeetCudaStatus
      : ((parakeetEngineStatus && typeof parakeetEngineStatus === 'object' && parakeetEngineStatus.device === 'cuda')
        ? parakeetEngineStatus
        : null);

    if (!candidate) return null;
    if (candidate.status !== 'repair-required' || candidate.runtimeOutdated !== true || candidate.device !== 'cuda') {
      return null;
    }

    const defaultAdapterId = platform === 'win32'
      ? 'parakeet-onnx-win-cuda-v1'
      : 'parakeet-onnx-linux-cuda-v1';
    const adapterId = typeof candidate.adapterId === 'string' && candidate.adapterId.trim()
      ? candidate.adapterId.trim()
      : defaultAdapterId;

    const blocked = Boolean(
      candidate.repairAvailable === false
      || candidate.gpuAvailable === false
      || candidate.code === 'PARAKEET_GPU_UNAVAILABLE',
    );
    const blockedReason = blocked
      ? String(candidate.repairBlockedReason || candidate.message || 'An NVIDIA GPU and CUDA 13-capable driver are required for Parakeet GPU.').trim()
      : null;

    return {
      adapterId,
      device: 'cuda',
      downloadBytes: normalizePositiveBytes(candidate.downloadBytes ?? candidate.runtimeDownloadBytes),
      storageBytes: normalizePositiveBytes(candidate.storageBytes),
      blocked,
      blockedReason,
    };
  }

  function hasStoreSystemCuda12Only(platform, systemCuda) {
    if (platform !== 'win32' || !systemCuda || typeof systemCuda !== 'object') {
      return false;
    }
    const backends = systemCuda.backends && typeof systemCuda.backends === 'object'
      ? systemCuda.backends
      : {};
    const hasCuda12Without13 = Boolean(systemCuda.cuda12 && !systemCuda.cuda13);
    const hasIncompatibleMajorBackend = Boolean(
      (backends.parakeetGpu && backends.parakeetGpu.status === 'incompatible_cuda_major')
      || (backends.llamaCpp && backends.llamaCpp.status === 'incompatible_cuda_major'),
    );
    const hasCudnn12Without13 = Boolean(
      systemCuda.cudnn9
      && systemCuda.cudnn9.found === true
      && systemCuda.cudnn9.cudaMajor === 12
      && !systemCuda.cuda13,
    );
    return hasCuda12Without13 || hasIncompatibleMajorBackend || hasCudnn12Without13;
  }

  function detectCudaMigrationState(input = {}) {
    const platform = String(input.platform || '').trim();
    const isStoreBuild = Boolean(
      input.distributionMode
      && (input.distributionMode.isStoreBuild === true || input.distributionMode.allowsRuntimeCodeDownload === false),
    );

    const hiddenBase = {
      visible: false,
      mode: 'none',
      platform,
      isStoreBuild,
      hasLegacyItems: false,
      legacyManagedLinuxRuntime: null,
      parakeetCudaLegacy: null,
      legacySummaryModels: [],
      storeSystemCuda12Only: false,
      blockedItems: [],
      canRunMigration: false,
      showGpuSettingsLink: false,
      title: 'Upgrade from CUDA 12 to CUDA 13',
      badgeText: '',
      summaryText: '',
      guidanceBody: '',
    };

    // macOS never shows the CUDA migration card; unsupported platforms stay hidden too.
    if (platform !== 'win32' && platform !== 'linux') {
      return hiddenBase;
    }

    const cudaInfo = input.cudaInfo && typeof input.cudaInfo === 'object' ? input.cudaInfo : null;
    const gpuInfo = input.gpuInfo && typeof input.gpuInfo === 'object' ? input.gpuInfo : null;
    const effectiveSystemCuda = (input.systemCuda && typeof input.systemCuda === 'object' ? input.systemCuda : null)
      || (cudaInfo && cudaInfo.systemCuda && typeof cudaInfo.systemCuda === 'object' ? cudaInfo.systemCuda : null)
      || (gpuInfo && gpuInfo.systemCuda && typeof gpuInfo.systemCuda === 'object' ? gpuInfo.systemCuda : null);

    const legacyManagedLinuxRuntime = (platform === 'linux' && cudaInfo && cudaInfo.managedRuntimePresent === true)
      ? {
        present: true,
        bytes: normalizePositiveBytes(
          cudaInfo.managedRuntimeBytes
          ?? cudaInfo.runtimeBytes
          ?? cudaInfo.storageBytes
          ?? cudaInfo.sizeBytes,
        ),
      }
      : null;

    const parakeetCudaLegacy = detectLegacyParakeetCuda(
      platform,
      input.parakeetCudaStatus,
      input.parakeetEngineStatus,
    );

    const legacySummaryModels = detectLegacySummaryModels(input.aiStatus, input.loadedModelState);
    const hasLegacyItems = Boolean(
      legacyManagedLinuxRuntime
      || parakeetCudaLegacy
      || legacySummaryModels.length > 0,
    );
    const storeSystemCuda12Only = isStoreBuild && hasStoreSystemCuda12Only(platform, effectiveSystemCuda);

    if (!hasLegacyItems && !storeSystemCuda12Only) {
      return hiddenBase;
    }

    if (isStoreBuild) {
      const guidanceBody = platform === 'win32'
        ? 'Store builds do not download CUDA runtime libraries in-app. Install the system CUDA 13 Toolkit and cuDNN 9 (for CUDA 13) on this PC, then re-check status in GPU Acceleration.'
        : 'Store builds do not download CUDA runtime libraries in-app. Update your NVIDIA driver and system CUDA 13 setup outside AvaNevis; installed recordings and transcripts remain untouched.';

      return {
        ...hiddenBase,
        visible: true,
        mode: 'store-guidance',
        hasLegacyItems,
        legacyManagedLinuxRuntime,
        parakeetCudaLegacy,
        legacySummaryModels,
        storeSystemCuda12Only,
        canRunMigration: false,
        showGpuSettingsLink: platform === 'win32',
        badgeText: 'Store guidance',
        summaryText: 'CUDA 12 configuration detected. Store builds require system CUDA 13 instead of an in-app runtime upgrade.',
        guidanceBody,
      };
    }

    const blockedItems = [];
    if (parakeetCudaLegacy && parakeetCudaLegacy.blocked) {
      blockedItems.push({
        id: 'parakeet-cuda',
        label: 'Parakeet v3 (GPU)',
        reason: parakeetCudaLegacy.blockedReason || 'CUDA 13 GPU requirements are not met.',
      });
    }
    for (const model of legacySummaryModels) {
      if (model.blocked) {
        blockedItems.push({
          id: `summary-${model.modelId}`,
          label: model.modelName,
          reason: model.blockedReason || 'CUDA 13 GPU requirements are not met.',
        });
      }
    }

    const hasBlockedLinuxSummary = platform === 'linux' && legacySummaryModels.some((m) => m.blocked);
    const canRemoveLinuxRuntime = Boolean(legacyManagedLinuxRuntime && !hasBlockedLinuxSummary);
    const hasRepairableParakeet = Boolean(parakeetCudaLegacy && !parakeetCudaLegacy.blocked);
    const hasRepairableSummary = legacySummaryModels.some((m) => !m.blocked);
    const canRunMigration = Boolean(canRemoveLinuxRuntime || hasRepairableParakeet || hasRepairableSummary);

    const detectedParts = [];
    if (legacyManagedLinuxRuntime) {
      detectedParts.push('legacy Linux CUDA 12 runtime');
    }
    if (parakeetCudaLegacy) {
      detectedParts.push('Parakeet v3 (GPU)');
    }
    if (legacySummaryModels.length === 1) {
      detectedParts.push(`1 Summaries & Chat model (${legacySummaryModels[0].modelName})`);
    } else if (legacySummaryModels.length > 1) {
      detectedParts.push(`${legacySummaryModels.length} Summaries & Chat models`);
    }

    const summaryText = canRunMigration
      ? `Detected CUDA 12 items: ${detectedParts.join(', ')}. Review what will be removed and downloaded before upgrading to CUDA 13.`
      : `Detected CUDA 12 items (${detectedParts.join(', ')}), but this device currently cannot upgrade them to CUDA 13. No CPU fallback is used for GPU add-ons.`;

    return {
      ...hiddenBase,
      visible: true,
      mode: 'direct',
      hasLegacyItems,
      legacyManagedLinuxRuntime,
      parakeetCudaLegacy,
      legacySummaryModels,
      storeSystemCuda12Only: false,
      blockedItems,
      canRunMigration,
      showGpuSettingsLink: false,
      badgeText: canRunMigration ? 'CUDA 12 detected' : 'Upgrade blocked',
      summaryText,
      guidanceBody: '',
    };
  }

  function buildCudaMigrationPlan(detectionInput, options = {}) {
    const detection = (detectionInput && typeof detectionInput === 'object' && Object.prototype.hasOwnProperty.call(detectionInput, 'mode'))
      ? detectionInput
      : detectCudaMigrationState(detectionInput || {});
    const fmtBytes = typeof options.formatBytes === 'function' ? options.formatBytes : defaultFormatBytes;

    const emptyPlan = {
      visible: Boolean(detection.visible),
      mode: detection.mode || 'none',
      canRunMigration: false,
      removals: [],
      downloads: [],
      totalRemovalBytes: 0,
      hasUnknownRemovalSize: false,
      totalDownloadBytes: 0,
      hasUnknownDownloadSize: false,
      totalDownloadLabel: '0 B',
      blockedItems: Array.isArray(detection.blockedItems) ? detection.blockedItems.slice() : [],
      steps: [],
    };

    if (!detection.visible || detection.mode !== 'direct' || !detection.canRunMigration) {
      return emptyPlan;
    }

    const removals = [];
    const downloads = [];
    const steps = [];

    const hasBlockedLinuxSummary = detection.platform === 'linux'
      && Array.isArray(detection.legacySummaryModels)
      && detection.legacySummaryModels.some((m) => m.blocked);

    const willRemoveLinuxRuntime = Boolean(
      detection.platform === 'linux'
      && detection.legacyManagedLinuxRuntime
      && detection.legacyManagedLinuxRuntime.present
      && !hasBlockedLinuxSummary,
    );
    const parakeetItem = detection.parakeetCudaLegacy && !detection.parakeetCudaLegacy.blocked
      ? detection.parakeetCudaLegacy
      : null;
    const repairableSummaries = Array.isArray(detection.legacySummaryModels)
      ? detection.legacySummaryModels.filter((m) => !m.blocked)
      : [];

    if (!willRemoveLinuxRuntime && !parakeetItem && repairableSummaries.length === 0) {
      return emptyPlan;
    }

    // Step 1: Always release any loaded model before touching runtimes or GPU memory.
    steps.push({
      id: 'unload-model',
      kind: CUDA_MIGRATION_STEP_KINDS.UNLOAD_MODEL,
      label: 'Release loaded model',
      detail: 'Unloads any resident local model before updating CUDA runtimes.',
    });

    // Step 2: Remove legacy Linux managed CUDA 12 runtime (via existing jailed uninstallGPU).
    if (willRemoveLinuxRuntime) {
      const bytes = detection.legacyManagedLinuxRuntime.bytes;
      removals.push({
        id: 'linux-managed-cuda12',
        kind: 'linux-managed-cuda12',
        label: 'Legacy AvaNevis CUDA 12 runtime (Linux)',
        bytes,
        sizeLabel: bytes != null ? fmtBytes(bytes) : 'Size measured during cleanup',
      });
      steps.push({
        id: 'remove-legacy-cuda12',
        kind: CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12,
        label: 'Remove legacy CUDA 12 runtime',
        detail: 'Removes the retired AvaNevis CUDA 12 runtime directory.',
      });
    }

    // Step 3: Repair Parakeet v3 CUDA adapter to CUDA 13.
    if (parakeetItem) {
      removals.push({
        id: 'parakeet-cuda12-runtime',
        kind: 'parakeet-cuda12',
        label: 'Older Parakeet v3 CUDA 12 runtime',
        bytes: parakeetItem.storageBytes,
        sizeLabel: parakeetItem.storageBytes != null ? fmtBytes(parakeetItem.storageBytes) : 'Replaced after CUDA 13 check',
      });
      downloads.push({
        id: 'parakeet-cuda-runtime',
        kind: 'parakeet-cuda',
        label: 'Parakeet v3 CUDA 13 runtime',
        bytes: parakeetItem.downloadBytes,
        sizeLabel: parakeetItem.downloadBytes != null ? fmtBytes(parakeetItem.downloadBytes) : 'Size checked during download',
      });
      steps.push({
        id: 'repair-parakeet-cuda',
        kind: CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA,
        label: 'Upgrade Parakeet v3 (GPU) to CUDA 13',
        detail: 'Installs and verifies the pinned Parakeet v3 CUDA 13 runtime.',
        adapterId: parakeetItem.adapterId,
        device: 'cuda',
        downloadBytes: parakeetItem.downloadBytes,
      });
    }

    // Steps 4..N: Repair each affected Summaries & Chat model one at a time.
    // The shared llama.cpp CUDA 13.5 runtime is downloaded ONCE and reused across models.
    if (repairableSummaries.length > 0) {
      removals.push({
        id: 'summary-cuda12-runtime',
        kind: 'summary-cuda12',
        label: 'Older Summaries & Chat CUDA 12 runtime (model weights kept)',
        bytes: null,
        sizeLabel: 'Replaced after CUDA 13 check',
      });

      const knownRuntimeSizes = repairableSummaries
        .map((m) => m.runtimeDownloadBytes)
        .filter((value) => value != null);
      let sharedRuntimeBytes = null;
      if (knownRuntimeSizes.length > 0) {
        sharedRuntimeBytes = Math.max(...knownRuntimeSizes);
      }

      if (sharedRuntimeBytes !== 0) {
        const modelNames = repairableSummaries.map((m) => m.modelName);
        const sharedLabel = modelNames.length > 1
          ? `Summaries & Chat CUDA 13 runtime (shared by ${modelNames.length} models)`
          : `Summaries & Chat CUDA 13 runtime (${modelNames[0]})`;
        downloads.push({
          id: 'summary-cuda13-runtime',
          kind: 'summary-runtime',
          label: sharedLabel,
          bytes: sharedRuntimeBytes,
          sizeLabel: sharedRuntimeBytes != null ? fmtBytes(sharedRuntimeBytes) : 'Size checked during download',
          sharedByModels: modelNames,
        });
      }

      for (const model of repairableSummaries) {
        steps.push({
          id: `repair-summary-${model.modelId}`,
          kind: CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL,
          label: `Upgrade ${model.modelName} to CUDA 13`,
          detail: 'Switches installed weights to the pinned CUDA 13 runtime and runs a local check.',
          modelId: model.modelId,
          modelName: model.modelName,
          runtimeDownloadBytes: model.runtimeDownloadBytes,
        });
      }
    }

    let totalRemovalBytes = 0;
    let hasUnknownRemovalSize = false;
    for (const item of removals) {
      if (item.bytes != null) {
        totalRemovalBytes += item.bytes;
      } else {
        hasUnknownRemovalSize = true;
      }
    }

    let totalDownloadBytes = 0;
    let hasUnknownDownloadSize = false;
    for (const item of downloads) {
      if (item.bytes != null) {
        totalDownloadBytes += item.bytes;
      } else {
        hasUnknownDownloadSize = true;
      }
    }

    let totalDownloadLabel = '0 B';
    if (downloads.length === 0) {
      totalDownloadLabel = 'No download needed';
    } else if (totalDownloadBytes > 0 && hasUnknownDownloadSize) {
      totalDownloadLabel = `At least ${fmtBytes(totalDownloadBytes)}`;
    } else if (totalDownloadBytes > 0) {
      totalDownloadLabel = fmtBytes(totalDownloadBytes);
    } else if (hasUnknownDownloadSize) {
      totalDownloadLabel = 'Size checked during download';
    }

    return {
      visible: true,
      mode: 'direct',
      canRunMigration: true,
      removals,
      downloads,
      totalRemovalBytes,
      hasUnknownRemovalSize,
      totalDownloadBytes,
      hasUnknownDownloadSize,
      totalDownloadLabel,
      blockedItems: Array.isArray(detection.blockedItems) ? detection.blockedItems.slice() : [],
      steps,
    };
  }

  function createCudaMigrationRunnerState() {
    return {
      running: false,
      cancelRequested: false,
    };
  }

  const defaultRunnerState = createCudaMigrationRunnerState();

  function cloneStepStates(stepStates) {
    return stepStates.map((item) => ({ ...item }));
  }

  function isCancelledResultOrError(resultOrError) {
    if (!resultOrError || typeof resultOrError !== 'object') return false;
    const code = String(resultOrError.code || '').trim();
    if (CANCEL_ERROR_CODES.has(code)) return true;
    if (resultOrError.canceled === true || resultOrError.cancelled === true) return true;
    if (resultOrError.name === 'AbortError') return true;
    return false;
  }

  async function invokeStepExecutor(step, executors) {
    const safeExecutors = executors && typeof executors === 'object' ? executors : {};
    if (step.kind === CUDA_MIGRATION_STEP_KINDS.UNLOAD_MODEL) {
      if (typeof safeExecutors.unloadModel !== 'function') {
        throw new Error('Model unload handler is unavailable.');
      }
      return safeExecutors.unloadModel(step);
    }
    if (step.kind === CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12) {
      if (typeof safeExecutors.removeLegacyCudaRuntime !== 'function') {
        throw new Error('Legacy CUDA 12 runtime removal handler is unavailable.');
      }
      return safeExecutors.removeLegacyCudaRuntime(step);
    }
    if (step.kind === CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA) {
      if (typeof safeExecutors.repairParakeetCuda !== 'function') {
        throw new Error('Parakeet CUDA 13 repair handler is unavailable.');
      }
      return safeExecutors.repairParakeetCuda(step);
    }
    if (step.kind === CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL) {
      if (typeof safeExecutors.repairSummaryModel !== 'function') {
        throw new Error('Summaries & Chat CUDA 13 repair handler is unavailable.');
      }
      return safeExecutors.repairSummaryModel(step);
    }
    throw new Error(`Unknown migration step kind: ${step.kind}`);
  }

  async function runCudaMigrationPlan(plan, executors, options = {}) {
    if (!plan || typeof plan !== 'object' || plan.mode !== 'direct' || !plan.canRunMigration || !Array.isArray(plan.steps) || plan.steps.length === 0) {
      return {
        ok: false,
        status: 'not-applicable',
        code: 'CUDA_MIGRATION_NOT_APPLICABLE',
        cancelled: false,
        completedSteps: [],
        failedStep: null,
        skippedSteps: [],
        errorMessage: 'CUDA 12 to CUDA 13 upgrade is not applicable for the current setup.',
        steps: [],
      };
    }

    const runnerState = options.state && typeof options.state === 'object'
      ? options.state
      : defaultRunnerState;

    // Re-entrancy guard: never allow two concurrent migrations.
    if (runnerState.running) {
      return {
        ok: false,
        status: 'already-running',
        code: 'CUDA_MIGRATION_ALREADY_RUNNING',
        cancelled: false,
        completedSteps: [],
        failedStep: null,
        skippedSteps: [],
        errorMessage: 'A CUDA 12 to CUDA 13 upgrade is already in progress.',
        steps: [],
      };
    }

    runnerState.running = true;
    const checkCancelled = () => Boolean(
      runnerState.cancelRequested
      || (typeof options.isCancelled === 'function' && options.isCancelled()),
    );
    const emitProgress = (snapshot) => {
      if (typeof options.onProgress === 'function') {
        try {
          options.onProgress(snapshot);
        } catch (_ignored) {
          // Listener errors must never derail migration settlement.
        }
      }
    };

    const stepStates = plan.steps.map((step, index) => ({
      ...step,
      index,
      status: 'pending',
      error: null,
      code: null,
      reason: null,
    }));
    const totalSteps = stepStates.length;

    try {
      for (let i = 0; i < totalSteps; i += 1) {
        const current = stepStates[i];

        if (checkCancelled()) {
          for (let j = i; j < totalSteps; j += 1) {
            stepStates[j].status = 'skipped';
            stepStates[j].reason = 'cancelled';
          }
          const completedSteps = stepStates.filter((s) => s.status === 'completed');
          const skippedSteps = stepStates.filter((s) => s.status === 'skipped');
          emitProgress({
            status: 'cancelled',
            cancelRequested: true,
            stepIndex: i,
            totalSteps,
            percent: Math.round((completedSteps.length / totalSteps) * 100),
            step: null,
            message: completedSteps.length > 0
              ? `Upgrade cancelled after "${completedSteps[completedSteps.length - 1].label}".`
              : 'Upgrade cancelled before starting.',
            steps: cloneStepStates(stepStates),
          });
          return {
            ok: false,
            status: 'cancelled',
            code: 'CUDA_MIGRATION_CANCELLED',
            cancelled: true,
            completedSteps: cloneStepStates(completedSteps),
            failedStep: null,
            skippedSteps: cloneStepStates(skippedSteps),
            errorMessage: null,
            steps: cloneStepStates(stepStates),
          };
        }

        current.status = 'running';
        emitProgress({
          status: 'running',
          cancelRequested: checkCancelled(),
          stepIndex: i,
          totalSteps,
          percent: Math.round((i / totalSteps) * 100),
          step: { ...current },
          message: `Step ${i + 1} of ${totalSteps}: ${current.label}`,
          steps: cloneStepStates(stepStates),
        });

        let stepResult = null;
        let stepError = null;
        try {
          stepResult = await invokeStepExecutor(current, executors);
        } catch (error) {
          stepError = error;
        }

        const failedByResult = !stepError && stepResult && typeof stepResult === 'object' && stepResult.ok === false;
        if (stepError || failedByResult) {
          const failureSource = stepError || stepResult;
          const wasCancelled = isCancelledResultOrError(failureSource);
          if (wasCancelled) {
            current.status = 'cancelled';
            current.reason = 'cancelled';
            for (let j = i + 1; j < totalSteps; j += 1) {
              stepStates[j].status = 'skipped';
              stepStates[j].reason = 'cancelled';
            }
            const completedSteps = stepStates.filter((s) => s.status === 'completed');
            const skippedSteps = stepStates.filter((s) => s.status === 'skipped');
            emitProgress({
              status: 'cancelled',
              cancelRequested: true,
              stepIndex: i,
              totalSteps,
              percent: Math.round((completedSteps.length / totalSteps) * 100),
              step: { ...current },
              message: `Upgrade cancelled during "${current.label}".`,
              steps: cloneStepStates(stepStates),
            });
            return {
              ok: false,
              status: 'cancelled',
              code: 'CUDA_MIGRATION_CANCELLED',
              cancelled: true,
              completedSteps: cloneStepStates(completedSteps),
              failedStep: null,
              skippedSteps: cloneStepStates(skippedSteps),
              errorMessage: null,
              steps: cloneStepStates(stepStates),
            };
          }

          const errorMessage = String(
            (failureSource && (failureSource.message || failureSource.error))
            || `${current.label} failed.`,
          ).trim();
          const errorCode = failureSource && failureSource.code ? String(failureSource.code) : null;

          current.status = 'failed';
          current.error = errorMessage;
          current.code = errorCode;

          for (let j = i + 1; j < totalSteps; j += 1) {
            stepStates[j].status = 'skipped';
            stepStates[j].reason = 'prior-step-failed';
          }

          const failedStep = {
            ...current,
            index: i,
            error: errorMessage,
            code: errorCode,
          };
          const completedSteps = stepStates.filter((s) => s.status === 'completed');
          const skippedSteps = stepStates.filter((s) => s.status === 'skipped');

          emitProgress({
            status: 'failed',
            cancelRequested: false,
            stepIndex: i,
            totalSteps,
            percent: Math.round((completedSteps.length / totalSteps) * 100),
            step: { ...current },
            failedStep,
            errorMessage,
            message: `Stopped at step ${i + 1} (${current.label}): ${errorMessage}`,
            steps: cloneStepStates(stepStates),
          });

          return {
            ok: false,
            status: 'failed',
            code: errorCode || 'CUDA_MIGRATION_STEP_FAILED',
            cancelled: false,
            completedSteps: cloneStepStates(completedSteps),
            failedStep,
            skippedSteps: cloneStepStates(skippedSteps),
            errorMessage,
            steps: cloneStepStates(stepStates),
          };
        }

        current.status = 'completed';
        emitProgress({
          status: 'running',
          cancelRequested: checkCancelled(),
          stepIndex: i,
          totalSteps,
          percent: Math.round(((i + 1) / totalSteps) * 100),
          step: { ...current },
          message: checkCancelled()
            ? 'Cancelling after the current step finishes…'
            : `Completed step ${i + 1} of ${totalSteps}: ${current.label}`,
          steps: cloneStepStates(stepStates),
        });
      }

      emitProgress({
        status: 'completed',
        cancelRequested: false,
        stepIndex: totalSteps - 1,
        totalSteps,
        percent: 100,
        step: null,
        message: 'Upgrade to CUDA 13 complete.',
        steps: cloneStepStates(stepStates),
      });

      return {
        ok: true,
        status: 'completed',
        code: null,
        cancelled: false,
        completedSteps: cloneStepStates(stepStates),
        failedStep: null,
        skippedSteps: [],
        errorMessage: null,
        steps: cloneStepStates(stepStates),
      };
    } finally {
      runnerState.running = false;
      runnerState.cancelRequested = false;
    }
  }

  function buildCudaMigrationDownloadsEntry(snapshot = {}) {
    const statusRaw = String(snapshot.status || 'running').toLowerCase();
    const cancelRequested = Boolean(snapshot.cancelRequested);
    const totalSteps = Number.isFinite(snapshot.totalSteps) && snapshot.totalSteps > 0 ? snapshot.totalSteps : 1;
    const stepIndex = Number.isFinite(snapshot.stepIndex) && snapshot.stepIndex >= 0 ? snapshot.stepIndex : 0;
    const stepLabel = snapshot.step && snapshot.step.label ? String(snapshot.step.label) : '';

    let status = 'active';
    let phase = 'migrating';
    if (statusRaw === 'completed' || statusRaw === 'cancelled') {
      status = statusRaw;
      phase = statusRaw;
    } else if (statusRaw === 'failed' || statusRaw === 'error') {
      status = 'error';
      phase = 'error';
    } else if (cancelRequested) {
      status = 'cancelling';
      phase = 'cancelling';
    }

    const message = cancelRequested && status === 'cancelling'
      ? 'Cancelling after the current step finishes…'
      : (String(snapshot.message || '').trim()
        || (stepLabel ? `Step ${stepIndex + 1} of ${totalSteps}: ${stepLabel}` : 'Upgrading CUDA 12 to CUDA 13…'));

    return {
      id: CUDA_MIGRATION_DOWNLOAD_ID,
      source: 'migration',
      label: 'CUDA 12 → 13 upgrade',
      phase,
      status,
      percent: Number.isFinite(snapshot.percent) ? Math.max(0, Math.min(100, Math.round(snapshot.percent))) : null,
      message,
      cancellable: status === 'active' && !cancelRequested,
      settingsTarget: 'ai-addons',
    };
  }

  return {
    CUDA_MIGRATION_DOWNLOAD_ID,
    CUDA_MIGRATION_STEP_KINDS,
    detectCudaMigrationState,
    buildCudaMigrationPlan,
    createCudaMigrationRunnerState,
    runCudaMigrationPlan,
    buildCudaMigrationDownloadsEntry,
  };
}));
