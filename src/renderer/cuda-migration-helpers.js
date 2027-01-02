(function initCudaMigrationHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./ai-addon-ui-helpers'), require('./download-facts-helpers'), require('./formatters'), require('./ai-addon-error-helpers'), require('./transcription-error-helpers'));
    return;
  }

  root.cudaMigrationHelpers = factory(root.aiAddonUiHelpers, root.downloadFactsHelpers, root.formatters, root.aiAddonErrorHelpers, root.transcriptionErrorHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildCudaMigrationHelpers(
  aiAddonUiHelpers, downloadFactsHelpers, formatters, aiAddonErrorHelpers, transcriptionErrorHelpers,
) {
  'use strict';

  const { describeAddonError, describeFitReason } = aiAddonErrorHelpers;
  const { describeEngineError } = transcriptionErrorHelpers;

  const { getIpcErrorMessage, isSetupCancelError } = aiAddonUiHelpers;
  const { formatDownloadTotal } = downloadFactsHelpers;

  const CUDA_MIGRATION_DOWNLOAD_ID = 'cuda-migration';

  const CUDA_MIGRATION_STEP_KINDS = Object.freeze({
    UNLOAD_MODEL: 'unload-model',
    REMOVE_LEGACY_CUDA12: 'remove-legacy-cuda12',
    REPAIR_PARAKEET_CUDA: 'repair-parakeet-cuda',
    REPAIR_SUMMARY_MODEL: 'repair-summary-model',
  });

  // CUDA 13 gates that main enforces again before every Parakeet GPU setup.
  const MIN_CUDA13_COMPUTE_CAPABILITY = 7.5;
  const LINUX_CUDA13_MIN_DRIVER = '580.65.06';
  const DOWNLOAD_SIZE_UNKNOWN_LABEL = 'Size unknown';
  const REMOVAL_SIZE_UNKNOWN_LABEL = 'Size unknown';

  function normalizePositiveBytes(value) {
    if (value == null || value === '') return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return Math.floor(numeric);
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

  // Reasons the runtime-only Repair step would always refuse this model, whatever the hardware.
  // A retired model with valid weights gets runtime-only Repair, as on its library row;
  // its weights are never downloaded again, so without them it can only be replaced.
  function getSummaryRepairRefusal(model) {
    if (model.retired === true) {
      if (model.modelWeightsValid === true) return null;
      const replacement = String(model.replacedByModelName || '').trim() || 'a newer model';
      return `Some of its model files are missing or damaged, and this model was replaced by ${replacement}, so they cannot be downloaded again. Remove it below and download ${replacement} instead.`;
    }
    if (model.modelWeightsValid === false) {
      return 'Some of its model files are missing or damaged. Use Repair on this model below, which also downloads new model files.';
    }
    return null;
  }

  /** Why a model cannot be upgraded, in plain words. */
  function describeSummaryRepairBlocker(model, name) {
    const fit = model.repairFit || {};
    return describeFitReason(name, { ...fit, reason: model.repairBlockedReason || fit.reason }) || 'This computer does not meet CUDA 13 requirements.';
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
        const refusal = getSummaryRepairRefusal(model);
        const blockedOnlyByLoadedModel = isSummaryRepairBlockedOnlyByLoadedModel(repairFit, loadedModelState);
        const blocked = Boolean(refusal) || (!blockedOnlyByLoadedModel && (
          model.repairAvailable === false
          || Boolean(repairFit && repairFit.blocked === true)
        ));
        const blockedReason = blocked
          ? refusal || describeSummaryRepairBlocker(model, model.modelName || 'This model')
          : null;

        results.push({
          modelId: String(model.modelId || '').trim(),
          modelName: String(model.modelName || model.modelId || 'Summaries & Chat model').trim(),
          downloadFacts: model.downloadFacts || null,
          requiredFreeBytes: normalizePositiveBytes((model.storageFit && model.storageFit.requiredBytes) ?? model.peakFreeBytes),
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
    const refusal = getSummaryRepairRefusal(summary);
    const blockedOnlyByLoadedModel = isSummaryRepairBlockedOnlyByLoadedModel(repairFit, loadedModelState);
    const blocked = Boolean(refusal) || (!blockedOnlyByLoadedModel && (
      summary.repairAvailable === false
      || Boolean(repairFit && repairFit.blocked === true)
    ));
    const blockedReason = blocked
      ? refusal || describeSummaryRepairBlocker(summary, summary.modelName || 'This model')
      : null;
    const modelId = String(summary.modelId || '').trim() || 'default';
    results.push({
      modelId,
      modelName: String(summary.modelName || modelId || 'Summaries & Chat model').trim(),
      downloadFacts: summary.downloadFacts || null,
      blocked,
      blockedReason,
    });
    return results;
  }

  function isDriverOlderThan(version, minimum) {
    const text = String(version == null ? '' : version).trim();
    if (!/^\d+(?:\.\d+)*$/.test(text)) return false;
    const found = text.split('.').map(Number);
    const required = minimum.split('.').map(Number);
    for (let i = 0; i < Math.max(found.length, required.length); i += 1) {
      const diff = (found[i] || 0) - (required[i] || 0);
      if (diff !== 0) return diff < 0;
    }
    return false;
  }

  // Parakeet's passive status has no GPU verdict, so read the GPU check directly. Unknown never blocks:
  // main runs the authoritative check before the step downloads anything.
  function describeCuda13GpuBlocker(platform, gpuInfo, systemCuda) {
    if (!gpuInfo || gpuInfo.probeError) return null;
    if (gpuInfo.hasGPU === false) {
      return 'No NVIDIA GPU or driver was detected.';
    }
    const driver = (systemCuda && systemCuda.driver) || {};
    const capability = Number(gpuInfo.computeCapability || driver.computeCapability || NaN);
    if (Number.isFinite(capability) && capability < MIN_CUDA13_COMPUTE_CAPABILITY) {
      return 'This NVIDIA GPU does not support CUDA 13. A Turing or newer GPU is required.';
    }
    if (platform === 'linux' && isDriverOlderThan(gpuInfo.driverVersion, LINUX_CUDA13_MIN_DRIVER)) {
      return `NVIDIA driver ${String(gpuInfo.driverVersion).trim()} is too old. Install driver ${LINUX_CUDA13_MIN_DRIVER} or newer, then restart AvaNevis.`;
    }
    const backend = systemCuda && systemCuda.backends && systemCuda.backends.parakeetGpu;
    if (platform === 'win32' && backend && backend.status === 'driver_too_old') {
      return String(backend.guidance || backend.reason || '').trim()
        || 'The NVIDIA driver is too old for CUDA 13. Update it, then restart AvaNevis.';
    }
    return null;
  }

  function detectLegacyParakeetCuda(platform, parakeetCudaStatus, parakeetEngineStatus, gpuBlocker) {
    const candidate = (parakeetCudaStatus && typeof parakeetCudaStatus === 'object')
      ? parakeetCudaStatus
      : ((parakeetEngineStatus && typeof parakeetEngineStatus === 'object' && parakeetEngineStatus.device === 'cuda')
        ? parakeetEngineStatus
        : null);

    if (!candidate) return null;
    if (candidate.status !== 'repair-required' || candidate.runtimeOutdated !== true || candidate.device !== 'cuda') {
      return null;
    }
    // An outdated CUDA 13 runtime needs an ordinary Repair, not this upgrade.
    if (Number(candidate.legacyCudaMajor) !== 12) return null;

    const defaultAdapterId = platform === 'win32'
      ? 'parakeet-onnx-win-cuda-v1'
      : 'parakeet-onnx-linux-cuda-v1';
    const adapterId = typeof candidate.adapterId === 'string' && candidate.adapterId.trim()
      ? candidate.adapterId.trim()
      : defaultAdapterId;

    const blocked = Boolean(
      gpuBlocker
      || candidate.repairAvailable === false
      || candidate.gpuAvailable === false
      || candidate.code === 'PARAKEET_GPU_UNAVAILABLE',
    );
    const blockedReason = blocked
      ? gpuBlocker || (candidate.message || candidate.code
        ? describeEngineError({ message: candidate.message, code: candidate.code }, { engine: 'parakeet', action: '' }).message
        : 'An NVIDIA GPU and CUDA 13-capable driver are required for Parakeet v3 GPU.')
      : null;

    // A repair-required status can carry the download only in its adapter list.
    const adapter = Array.isArray(candidate.availableAdapters)
      ? candidate.availableAdapters.find((item) => item && item.adapterId === adapterId)
      : null;

    return {
      adapterId,
      device: 'cuda',
      downloadFacts: candidate.downloadFacts || (adapter && adapter.downloadFacts) || null,
      requiredFreeBytes: normalizePositiveBytes(candidate.requiredFreeBytes ?? (adapter && adapter.requiredFreeBytes)),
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
      isStoreBuild ? null : describeCuda13GpuBlocker(platform, gpuInfo, effectiveSystemCuda),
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

    // Until every installed item has been read, a plan could be missing steps that depend on each other.
    if (!isStoreBuild && input.installedStatusReady === false) {
      return hiddenBase;
    }

    if (isStoreBuild) {
      const guidanceBody = platform === 'win32'
        ? 'This Store version cannot download CUDA runtimes. Install the CUDA 13 Toolkit and cuDNN 9 for CUDA 13 on this computer, then select Re-check graphics software (CUDA) in GPU Acceleration.'
        : 'This Store version cannot download CUDA runtimes. Update the NVIDIA driver outside AvaNevis. Recordings and transcripts are kept.';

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
        badgeText: 'CUDA 12 detected',
        summaryText: platform === 'win32'
          ? 'CUDA 12 detected. This Store version uses the CUDA 13 Toolkit installed on this computer.'
          : 'CUDA 12 detected. This Store version cannot upgrade it.',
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
      detectedParts.push('the shared CUDA 12 runtime');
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
      ? `AvaNevis now uses CUDA 13 for GPU features. Still on CUDA 12: ${detectedParts.join(', ')}.`
      : `Still on CUDA 12: ${detectedParts.join(', ')}. This computer cannot upgrade them to CUDA 13 yet, and GPU add-ons do not fall back to the CPU.`;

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
      keepsLinuxRuntimeForBlockedModels: Boolean(legacyManagedLinuxRuntime && hasBlockedLinuxSummary),
      canRunMigration,
      showGpuSettingsLink: false,
      badgeText: canRunMigration ? 'CUDA 12 detected' : 'Upgrade blocked',
      summaryText,
      guidanceBody: '',
    };
  }

  // Sum of known sizes plus a label that never presents an unknown size as zero.
  function summarizeSizes(items, fmtBytes, unknownLabel) {
    const known = items.filter((item) => item.bytes != null);
    const bytes = known.reduce((sum, item) => sum + item.bytes, 0);
    const hasUnknown = known.length < items.length;
    let label = '';
    if (known.length > 0) {
      label = hasUnknown ? `at least ${fmtBytes(bytes)}` : fmtBytes(bytes);
    } else if (hasUnknown) {
      label = unknownLabel;
    }
    return { bytes, hasUnknown, label };
  }

  // A size stands only where main's facts state one; other byte fields are not a second source.
  function describePlannedDownload(downloadFacts) {
    const size = formatDownloadTotal(downloadFacts);
    return {
      facts: downloadFacts,
      bytes: size === null ? null : downloadFacts.totalBytes,
      sizeLabel: size === null ? DOWNLOAD_SIZE_UNKNOWN_LABEL : size,
    };
  }

  // One unknown size leaves the total unknown: a sum of the others would read as the whole download.
  function summarizeDownloads(downloads) {
    const bytes = downloads.reduce((sum, item) => sum + (item.bytes ?? 0), 0);
    const hasUnknown = downloads.some((item) => item.bytes === null);
    const upperBound = downloads.some((item) => item.facts?.upperBound === true);
    const total = formatDownloadTotal({ totalBytes: hasUnknown ? null : bytes, upperBound });
    return { bytes, hasUnknown, label: downloads.length === 0 ? '' : total || 'unknown' };
  }

  // The runtime is one download for every model, so the largest one stated stands for all of them.
  function pickSharedRuntimeFacts(models) {
    const stated = models.map((model) => model.downloadFacts).filter((value) => formatDownloadTotal(value) !== null);
    return stated.sort((a, b) => b.totalBytes - a.totalBytes)[0] || null;
  }

  function buildCudaMigrationPlan(detectionInput, options = {}) {
    const detection = (detectionInput && typeof detectionInput === 'object' && Object.prototype.hasOwnProperty.call(detectionInput, 'mode'))
      ? detectionInput
      : detectCudaMigrationState(detectionInput || {});
    const fmtBytes = typeof options.formatBytes === 'function' ? options.formatBytes : formatters.formatBytes;

    const emptyPlan = {
      visible: Boolean(detection.visible),
      mode: detection.mode || 'none',
      canRunMigration: false,
      removals: [],
      downloads: [],
      totalRemovalBytes: 0,
      hasUnknownRemovalSize: false,
      totalRemovalLabel: '',
      totalDownloadBytes: 0,
      hasUnknownDownloadSize: false,
      totalDownloadLabel: '',
      notes: [],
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
      label: 'Unload local model',
      detail: 'Unloads any resident local model before updating CUDA runtimes.',
    });

    if (willRemoveLinuxRuntime) {
      const bytes = detection.legacyManagedLinuxRuntime.bytes;
      removals.push({
        id: 'linux-managed-cuda12',
        kind: 'linux-managed-cuda12',
        label: 'Shared CUDA 12 runtime installed by an older AvaNevis version',
        bytes,
        sizeLabel: bytes != null ? fmtBytes(bytes) : REMOVAL_SIZE_UNKNOWN_LABEL,
      });
    }

    // Step 2: Repair Parakeet v3 CUDA adapter to CUDA 13.
    if (parakeetItem) {
      removals.push({
        id: 'parakeet-cuda12-runtime',
        kind: 'parakeet-cuda12',
        label: 'Parakeet v3 (GPU) CUDA 12 runtime',
        bytes: null,
        sizeLabel: REMOVAL_SIZE_UNKNOWN_LABEL,
      });
      // Parakeet Repair fetches the model again together with the runtime.
      downloads.push({
        id: 'parakeet-cuda-runtime',
        kind: 'parakeet-cuda',
        label: 'Parakeet v3 (GPU) model and CUDA 13 runtime',
        ...describePlannedDownload(parakeetItem.downloadFacts),
        requiredFreeBytes: parakeetItem.requiredFreeBytes ?? null,
      });
      steps.push({
        id: 'repair-parakeet-cuda',
        kind: CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA,
        label: 'Upgrade Parakeet v3 (GPU) to CUDA 13',
        detail: 'Installs and verifies the pinned Parakeet v3 CUDA 13 runtime.',
        adapterId: parakeetItem.adapterId,
        device: 'cuda',
      });
    }

    // Steps 3..N: Repair each affected Summaries & Chat model one at a time.
    // The shared llama.cpp CUDA 13.5 runtime is downloaded ONCE and reused across models.
    if (repairableSummaries.length > 0) {
      removals.push({
        id: 'summary-cuda12-runtime',
        kind: 'summary-cuda12',
        label: 'Summaries & Chat CUDA 12 runtime',
        bytes: null,
        sizeLabel: REMOVAL_SIZE_UNKNOWN_LABEL,
      });

      const modelNames = repairableSummaries.map((m) => m.modelName);
      downloads.push({
        id: 'summary-cuda13-runtime',
        kind: 'summary-runtime',
        label: modelNames.length > 1
          ? `Summaries & Chat CUDA 13 runtime, shared by ${modelNames.join(', ')}`
          : `Summaries & Chat CUDA 13 runtime for ${modelNames[0]}`,
        ...describePlannedDownload(pickSharedRuntimeFacts(repairableSummaries)),
        requiredFreeBytes: Math.max(0, ...repairableSummaries.map((m) => m.requiredFreeBytes || 0)) || null,
        sharedByModels: modelNames,
      });

      for (const model of repairableSummaries) {
        steps.push({
          id: `repair-summary-${model.modelId}`,
          kind: CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL,
          label: `Upgrade ${model.modelName} to CUDA 13`,
          detail: 'Switches installed weights to the pinned CUDA 13 runtime and runs a local check.',
          modelId: model.modelId,
          modelName: model.modelName,
        });
      }
    }

    // Last step: remove the shared Linux CUDA 12 tree (via the existing jailed uninstallGPU). Legacy
    // Summaries & Chat models run on it until their Repair succeeds, and the runner stops at the
    // first step that fails or is cancelled, so the tree only goes once nothing needs it.
    if (willRemoveLinuxRuntime) {
      steps.push({
        id: 'remove-legacy-cuda12',
        kind: CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12,
        label: 'Remove shared CUDA 12 runtime',
        detail: 'Removes the retired AvaNevis CUDA 12 runtime directory.',
      });
    }

    const removalSize = summarizeSizes(removals, fmtBytes, 'unknown');
    const downloadSize = summarizeDownloads(downloads);
    // Old runtimes stay until their replacement works, so the steps' needs add up.
    const freeSpace = summarizeSizes(downloads.map((item) => ({ bytes: item.requiredFreeBytes })), formatters.formatBytesRoundedUp, '');

    const notes = [
      'Any loaded model is unloaded first. Steps then run one at a time.',
      'Your recordings, transcripts and Summaries & Chat model files are kept.',
    ];
    if (parakeetItem || repairableSummaries.length > 0) {
      notes.push('Each add-on’s CUDA 12 runtime is removed only after its CUDA 13 replacement passes a check on this computer.');
    }
    if (willRemoveLinuxRuntime && repairableSummaries.length > 0) {
      notes.push('The shared CUDA 12 runtime is removed last. If the upgrade stops early, Summaries & Chat models that are not upgraded keep working on CUDA 12.');
    }
    if (detection.platform === 'linux' && repairableSummaries.length > 0 && !detection.legacyManagedLinuxRuntime) {
      notes.push('The shared CUDA 12 runtime is already gone, so Summaries & Chat models that are not upgraded yet do not run.');
    }

    return {
      visible: true,
      mode: 'direct',
      canRunMigration: true,
      removals,
      downloads,
      totalRemovalBytes: removalSize.bytes,
      hasUnknownRemovalSize: removalSize.hasUnknown,
      totalRemovalLabel: removalSize.label,
      totalDownloadBytes: downloadSize.bytes,
      hasUnknownDownloadSize: downloadSize.hasUnknown,
      totalDownloadLabel: downloadSize.label,
      requiredFreeLabel: freeSpace.label,
      notes,
      blockedItems: Array.isArray(detection.blockedItems) ? detection.blockedItems.slice() : [],
      steps,
    };
  }

  // Identity of everything the preview shows plus the steps behind it. A click may only run the plan
  // whose signature matches the preview on screen.
  function getCudaMigrationPlanSignature(plan) {
    if (!plan || !plan.canRunMigration) return '';
    return JSON.stringify([
      plan.steps.map((step) => [step.id, step.kind, step.adapterId || '', step.modelId || '']),
      plan.removals.map((item) => [item.id, item.label, item.sizeLabel]),
      plan.downloads.map((item) => [item.id, item.label, item.sizeLabel, item.facts, item.requiredFreeBytes ?? null]),
      plan.notes,
    ]);
  }

  const BUSY_RECORDING_STATES = new Set(['countdown', 'starting', 'recording', 'stopping', 'cancelling']);

  // Work in this app that the upgrade would interrupt or that still uses the runtimes it replaces.
  function getCudaMigrationActivityBlocker({
    recordingState = 'idle',
    transcriptionBusy = false,
    summaryGenerating = false,
    chatAnswering = false,
    modelStatus = '',
    setupActive = false,
  } = {}) {
    if (BUSY_RECORDING_STATES.has(recordingState)) {
      return { code: 'recording', message: 'You can upgrade when the current recording ends.' };
    }
    if (transcriptionBusy) {
      return { code: 'transcription', message: 'You can upgrade when transcription finishes.' };
    }
    if (summaryGenerating) {
      return { code: 'summary', message: 'You can upgrade when the current summary finishes.' };
    }
    if (chatAnswering) {
      return { code: 'chat', message: 'You can upgrade when Chat finishes answering.' };
    }
    if (setupActive) {
      return { code: 'setup', message: 'You can upgrade when the other add-on setup finishes.' };
    }
    if (modelStatus === 'loading' || modelStatus === 'unloading') {
      return { code: 'model', message: `You can upgrade when the local model finishes ${modelStatus}.` };
    }
    return null;
  }

  function describeFinishedSteps(outcome) {
    const total = Array.isArray(outcome.steps) ? outcome.steps.length : 0;
    const done = Array.isArray(outcome.completedSteps) ? outcome.completedSteps.length : 0;
    return `${done} of ${total} steps finished.`;
  }

  function hasSummaryUpgradeLeft(plan) {
    return plan.steps.some((step) => step.kind === CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL);
  }

  // What these steps move to CUDA 13. Unloading and removing a runtime upgrade nothing.
  function listUpgradedComponents(steps) {
    return (Array.isArray(steps) ? steps : []).flatMap((step) => {
      if (step.kind === CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA) return ['Parakeet v3 (GPU)'];
      if (step.kind === CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL) return [step.modelName || step.modelId];
      return [];
    });
  }

  function describePlannedUpgrades(plan) {
    const upgrades = listUpgradedComponents(plan.steps);
    return upgrades.length > 0
      ? `This run upgrades only: ${upgrades.join(', ')}.`
      : 'This run only removes the shared CUDA 12 runtime.';
  }

  function buildCudaMigrationPreview(plan, isRetry) {
    // When no removal has a size, one line says so instead of repeating it on every row.
    const anyRemovalMeasured = plan.removals.some((item) => item.bytes != null);
    return {
      intro: [
        plan.blockedItems.length > 0 ? describePlannedUpgrades(plan) : '',
        isRetry ? 'Retry runs only the remaining steps listed below.' : '',
      ].filter(Boolean).join(' '),
      removals: plan.removals.map((item) => ({
        id: item.id,
        label: item.label,
        sizeLabel: anyRemovalMeasured ? item.sizeLabel : '',
      })),
      removalTotal: plan.removals.length > 0 ? `Space to be freed: ${plan.totalRemovalLabel}` : '',
      downloads: plan.downloads,
      downloadTotal: plan.downloads.length > 0 ? [
        `Total download: ${plan.totalDownloadLabel}`,
        ...(plan.requiredFreeLabel ? [`Requires about ${plan.requiredFreeLabel} free disk space.`] : []),
      ].join('. ') : '',
      notes: plan.notes,
      signature: getCudaMigrationPlanSignature(plan),
    };
  }

  /**
   * Everything the card shows, as data. Exactly one state applies at a time, and a preview is present
   * only where a click could start (or is waiting to start) the same plan.
   */
  function buildCudaMigrationCardView({
    detection,
    plan,
    busy = false,
    running = false,
    cancelRequested = false,
    progress = null,
    pendingSteps = [],
    outcome = null,
    activityBlocker = null,
    notice = '',
  } = {}) {
    const view = {
      state: 'hidden',
      visible: false,
      tone: '',
      badgeText: '',
      badgeClass: 'setting-badge',
      summary: '',
      blockers: [],
      blockersTitle: '',
      blockersTone: '',
      blockerNote: '',
      preview: null,
      waitMessage: '',
      progress: null,
      feedback: null,
      start: null,
      cancel: null,
      showGpuLink: false,
      showDismiss: false,
      announcement: '',
    };
    if (!detection || (detection.platform !== 'win32' && detection.platform !== 'linux')) {
      return view;
    }

    if (busy || running) {
      const snapshot = progress || { percent: 0, message: 'Starting upgrade to CUDA 13…', steps: pendingSteps };
      const percent = Number.isFinite(snapshot.percent) ? Math.max(0, Math.min(100, Math.round(snapshot.percent))) : 0;
      let text = snapshot.message || 'Upgrading to CUDA 13…';
      if (!running) text = 'Checking what is installed now…';
      else if (cancelRequested) text = 'Cancelling after the current step finishes…';
      return {
        ...view,
        state: running ? 'running' : 'settling',
        visible: true,
        badgeText: running && cancelRequested ? 'Cancelling…' : (running ? 'Upgrading…' : 'Checking…'),
        badgeClass: 'setting-badge installing',
        summary: 'Steps run one at a time. Keep AvaNevis open until the upgrade finishes.',
        progress: { percent, text, steps: snapshot.steps || [] },
        cancel: running
          ? { label: cancelRequested ? 'Cancelling…' : 'Cancel after current step', requested: cancelRequested }
          : null,
        announcement: text,
      };
    }

    if (detection.visible && detection.mode === 'store-guidance') {
      return {
        ...view,
        state: 'store',
        visible: true,
        tone: 'is-store-guidance',
        badgeText: detection.badgeText || 'CUDA 12 detected',
        summary: detection.guidanceBody || detection.summaryText,
        showGpuLink: Boolean(detection.showGpuSettingsLink),
      };
    }

    const outcomeStatus = outcome ? outcome.status : '';
    if (!detection.visible) {
      if (outcomeStatus === 'completed') {
        const text = 'CUDA 13 upgrade complete.';
        const upgraded = listUpgradedComponents(outcome.completedSteps);
        return {
          ...view,
          state: 'complete',
          visible: true,
          tone: 'is-complete',
          badgeText: 'Upgraded',
          badgeClass: 'setting-badge enabled',
          summary: `${upgraded.length > 0 ? `Upgraded: ${upgraded.join(', ')}. ` : ''}AvaNevis no longer uses its CUDA 12 runtimes.`,
          progress: { percent: 100, text: describeFinishedSteps(outcome), steps: outcome.steps || [] },
          feedback: { tone: 'is-success', text },
          showDismiss: true,
          announcement: text,
        };
      }
      if (outcomeStatus === 'failed' || outcomeStatus === 'cancelled') {
        // The leftovers were repaired or removed outside this card, so there is nothing to retry.
        const text = `The last upgrade ${outcomeStatus === 'failed' ? 'stopped early' : 'was cancelled'}, but no CUDA 12 items are left to upgrade.`;
        return {
          ...view,
          state: 'nothing-left',
          visible: true,
          badgeText: 'Nothing left',
          summary: text,
          showDismiss: true,
          announcement: text,
        };
      }
      return view;
    }

    const canRun = Boolean(plan && plan.canRunMigration);
    const isRetry = outcomeStatus === 'failed' || outcomeStatus === 'cancelled';
    // Legacy Linux models need the shared tree, which may have been removed before this run.
    const legacyStillRuns = detection.platform !== 'linux' || Boolean(detection.legacyManagedLinuxRuntime);
    const keepsWorking = canRun && legacyStillRuns && hasSummaryUpgradeLeft(plan)
      ? 'Summaries & Chat models that are not upgraded keep working on CUDA 12. '
      : '';
    // Only Linux has a button that removes the older runtime.
    const otherButtons = detection.platform === 'linux'
      ? 'the separate Repair and "Uninstall GPU libraries" buttons in Settings'
      : 'the separate Repair buttons in Settings';
    let feedback = null;
    if (outcomeStatus === 'failed') {
      const label = (outcome.failedStep && outcome.failedStep.label) || 'Upgrade step';
      const { message, details } = describeStepFailure(outcome.failedStep, outcome.errorMessage);
      feedback = {
        tone: 'is-error',
        details,
        text: `Upgrade stopped at "${label}". ${message} ${describeFinishedSteps(outcome)} ${keepsWorking}${canRun ? 'You can retry, or use' : 'You can still use'} ${otherButtons}.`,
      };
    } else if (outcomeStatus === 'cancelled') {
      feedback = {
        tone: '',
        text: `Upgrade cancelled. ${describeFinishedSteps(outcome)} ${keepsWorking}${canRun ? 'You can retry, or use' : 'You can still use'} ${otherButtons}.`,
      };
    } else if (outcomeStatus === 'completed') {
      const upgradedNow = listUpgradedComponents(outcome.completedSteps);
      feedback = canRun
        ? { tone: 'is-error', text: `The upgrade finished, but the components below still use CUDA 12. Run it again, or use ${otherButtons}.` }
        : { tone: 'is-success', text: `CUDA 13 upgrade complete${upgradedNow.length > 0 ? ` for ${upgradedNow.join(', ')}` : ''}. The components listed below still use CUDA 12.` };
    }

    let state = canRun ? 'ready' : 'blocked';
    if (outcomeStatus === 'failed' || outcomeStatus === 'cancelled') state = outcomeStatus;
    let badgeText = detection.badgeText || 'CUDA 12 detected';
    if (state === 'failed') badgeText = 'Upgrade stopped';
    else if (state === 'cancelled') badgeText = 'Cancelled';

    const blockers = detection.blockedItems || [];
    const waiting = canRun && activityBlocker;
    return {
      ...view,
      state,
      visible: true,
      tone: state === 'failed' ? 'is-error' : '',
      badgeText,
      badgeClass: state === 'failed' || !canRun ? 'setting-badge disabled' : 'setting-badge',
      summary: detection.summaryText,
      blockers,
      blockersTitle: blockers.length > 0
        ? (canRun ? 'Some components cannot be upgraded yet' : 'Cannot upgrade to CUDA 13 yet')
        : '',
      blockersTone: blockers.length > 0 && !canRun ? 'is-error' : '',
      blockerNote: detection.keepsLinuxRuntimeForBlockedModels
        ? 'The shared CUDA 12 runtime stays installed while these models need it.'
        : '',
      preview: canRun ? buildCudaMigrationPreview(plan, isRetry) : null,
      waitMessage: waiting ? activityBlocker.message : (canRun ? notice : ''),
      feedback,
      start: canRun
        ? { label: isRetry ? 'Retry upgrade to CUDA 13' : 'Upgrade to CUDA 13', disabled: Boolean(waiting) }
        : null,
      announcement: (canRun && !waiting && notice) || (feedback ? feedback.text : ''),
    };
  }

  /** What a step that failed says. The runner keeps the text and code of main. */
  function describeStepFailure(step, errorMessage) {
    const error = { message: errorMessage, code: step?.code || null };
    if (step?.kind === CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA) return describeEngineError(error, { engine: 'parakeet', action: 'repair' });
    if (step?.kind === CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12) return describeAddonError(error, { action: 'remove', name: 'The older CUDA 12 runtime' });
    if (step?.kind === CUDA_MIGRATION_STEP_KINDS.UNLOAD_MODEL) return describeAddonError(error, { action: 'unload' });
    return describeAddonError(error, { action: 'repair', name: step?.modelName || 'The model' });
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
        throw new Error('Parakeet v3 CUDA 13 repair handler is unavailable.');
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
          const wasCancelled = isSetupCancelError(failureSource);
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

          const errorMessage = getIpcErrorMessage(failureSource, `${current.label} failed.`);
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
        message: 'CUDA 13 upgrade complete.',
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

  // The download source a step works on. Its later success or removal outside the migration makes a
  // pinned failure of that step stale.
  function getCudaMigrationStepTarget(step) {
    switch (step && step.kind) {
      case CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA:
        return { source: 'parakeet' };
      case CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL:
        return { source: 'summary', modelId: step.modelId || null };
      case CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12:
        return { source: 'legacy-cuda12' };
      default:
        return null;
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
    const failure = status === 'error' ? describeStepFailure(snapshot.failedStep || snapshot.step, snapshot.errorMessage || message) : null;
    const resolvedBy = status === 'error'
      ? getCudaMigrationStepTarget(snapshot.failedStep || snapshot.step)
      : null;
    // The running step reports its own download progress; the indicator folds that into this entry.
    const covers = status === 'active' || status === 'cancelling'
      ? getCudaMigrationStepTarget(snapshot.step)
      : null;

    return {
      id: CUDA_MIGRATION_DOWNLOAD_ID,
      source: 'migration',
      label: 'CUDA 13 upgrade',
      phase,
      status,
      percent: Number.isFinite(snapshot.percent) ? Math.max(0, Math.min(100, Math.round(snapshot.percent))) : null,
      message: failure ? `Stopped at step ${stepIndex + 1}${stepLabel ? ` (${stepLabel})` : ''}. ${failure.message}` : message,
      ...(failure ? { errorDetails: failure.details } : {}),
      cancellable: status === 'active' && !cancelRequested,
      settingsTarget: 'ai-addons',
      ...(resolvedBy ? { resolvedBy } : {}),
      ...(covers ? { covers } : {}),
    };
  }

  return {
    CUDA_MIGRATION_DOWNLOAD_ID,
    CUDA_MIGRATION_STEP_KINDS,
    LINUX_CUDA13_MIN_DRIVER,
    isDriverOlderThan,
    detectCudaMigrationState,
    buildCudaMigrationPlan,
    getCudaMigrationPlanSignature,
    getCudaMigrationActivityBlocker,
    buildCudaMigrationCardView,
    createCudaMigrationRunnerState,
    runCudaMigrationPlan,
    buildCudaMigrationDownloadsEntry,
  };
}));
