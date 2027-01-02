// What each step of the onboarding wizard shows. onboarding-wizard-helpers.js exports these builders too.
(function initOnboardingWizardStepHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./record-banner-helpers'),
      require('./history-detail-helpers'),
      require('./gpu-status-helpers'),
      require('./cuda-migration-helpers'),
      require('./app-repair-helpers'),
      require('./formatters'),
      require('./error-message-helpers'),
      require('./ai-addon-error-helpers'),
    );
    return;
  }

  root.onboardingWizardStepHelpers = factory(
    root.recordBannerHelpers,
    root.historyDetailHelpers,
    root.gpuStatusHelpers,
    root.cudaMigrationHelpers,
    root.appRepairHelpers,
    root.formatters,
    root.errorMessageHelpers,
    root.aiAddonErrorHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildOnboardingWizardStepHelpers(
  recordBannerHelpers,
  historyDetailHelpers,
  gpuStatusHelpers,
  cudaMigrationHelpers,
  appRepairHelpers,
  formatters,
  errorMessageHelpers,
  aiAddonErrorHelpers,
) {
  'use strict';

  const LINUX_SPEAKRS_MIN_DRIVER = '525.60.13';
  const LINUX_CUDA13_MIN_DRIVER = '580.65.06';

  const ACTIVE_PARAKEET_STATES = new Set([
    'checking-device',
    'downloading',
    'verifying',
    'waiting-for-validation',
    'validating',
  ]);

  const TIER_LABELS = Object.freeze({
    compact: 'Compact',
    balanced: 'Balanced',
    'high-capability': 'Large',
  });

  /** What a step shows about a failure: the sentence, and the technical text for Details. */
  function errorFields(error) {
    const { message, details } = errorMessageHelpers.shownError(error);
    return { errorText: message, errorDetails: details };
  }

  /** Why an add-on cannot run on this computer. A reason that nobody knows becomes what the add-on needs. */
  function describeAddonLimit(feature, reason, needs, { isStoreBuild, platform }) {
    const view = aiAddonErrorHelpers.describeAddonError(String(reason), { feature, isStoreBuild, platform });
    return view.known ? view.message : needs;
  }

  function resolveFormatBytes(fn) {
    return typeof fn === 'function' ? fn : formatters.formatBytes;
  }

  function compareDriverVersions(versionA, versionB) {
    const parse = (raw) => {
      const text = String(raw == null ? '' : raw).trim();
      if (!/^\d+(?:\.\d+)*$/.test(text)) return null;
      return text.split('.').map((part) => Number(part));
    };
    const a = parse(versionA);
    const b = parse(versionB);
    if (!a || !b) return null;
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      const va = a[i] || 0;
      const vb = b[i] || 0;
      if (va !== vb) return va < vb ? -1 : 1;
    }
    return 0;
  }

  function resolveDriverVersion({ gpuInfo = null, cudaInfo = null, systemCuda = null } = {}) {
    const candidate = (gpuInfo && gpuInfo.driverVersion)
      || (systemCuda && systemCuda.driver && systemCuda.driver.driverVersion)
      || (cudaInfo && cudaInfo.driverVersion)
      || '';
    return String(candidate || '').trim();
  }

  function resolveComputeCapability({ gpuInfo = null, systemCuda = null } = {}) {
    const raw = (gpuInfo && gpuInfo.computeCapability != null && gpuInfo.computeCapability !== '')
      ? gpuInfo.computeCapability
      : (systemCuda && systemCuda.driver && systemCuda.driver.computeCapability != null && systemCuda.driver.computeCapability !== ''
        ? systemCuda.driver.computeCapability
        : null);
    if (raw == null || raw === '') return null;
    const numeric = Number(raw);
    return Number.isFinite(numeric) ? numeric : null;
  }

  function hasDetectedNvidiaGpu({ hasNvidiaGpu = false, gpuInfo = null, systemCuda = null } = {}) {
    return Boolean(
      hasNvidiaGpu
      || (gpuInfo && gpuInfo.hasGPU === true)
      || (systemCuda && systemCuda.driver && systemCuda.driver.available === true),
    );
  }

  function isLinuxDriverBelow(driverVersion, minVersion) {
    if (!driverVersion) return false;
    const cmp = compareDriverVersions(driverVersion, minVersion);
    return cmp !== null && cmp < 0;
  }

  // Summaries & Chat reports itself unsupported until the CUDA probe answers.
  function isSummaryDeviceCheckPending(aiStatus) {
    const models = aiStatus && aiStatus.summaryLibrary && aiStatus.summaryLibrary.models;
    return Array.isArray(models)
      && models.some((model) => model && model.fit && model.fit.status === 'runtime_checking');
  }

  function detectLegacyCudaContext({
    platform = '',
    isStoreBuild = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    parakeetStatus = null,
    parakeetCudaStatus = null,
    aiStatus = null,
  } = {}) {
    if (!cudaMigrationHelpers || typeof cudaMigrationHelpers.detectCudaMigrationState !== 'function') {
      return { visible: false, hasLegacyItems: false };
    }
    return cudaMigrationHelpers.detectCudaMigrationState({
      platform,
      distributionMode: { isStoreBuild: Boolean(isStoreBuild), allowsRuntimeCodeDownload: !isStoreBuild },
      gpuInfo,
      cudaInfo,
      systemCuda,
      parakeetEngineStatus: parakeetStatus,
      parakeetCudaStatus,
      aiStatus,
    });
  }

  // Linux GPU checks return only the GPU name, so the Summaries & Chat gate is
  // what reports a driver or GPU that cannot run CUDA 13.
  function getLinuxSummaryGpuBlocker(aiStatus) {
    const availability = aiStatus && aiStatus.features && aiStatus.features.summary && aiStatus.features.summary.availability;
    if (!availability || availability.supported !== false || isSummaryDeviceCheckPending(aiStatus)) {
      return '';
    }
    const reason = String(availability.reason || '').trim();
    if (!/driver|cuda\s*13|turing|580/i.test(reason)) return '';
    const view = aiAddonErrorHelpers.describeAddonError(reason, { feature: 'summary' });
    return view.known ? view.message : 'Summaries & Chat cannot use this GPU at the moment.';
  }

  // ==========================================================================
  // Step 1: CUDA / GPU Check View
  // ==========================================================================

  function buildOnboardingCudaStepView({
    platform = '',
    arch = '',
    isStoreBuild = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    parakeetStatus = null,
    parakeetCudaStatus = null,
    aiStatus = null,
    isRechecking = false,
    recheckError = '',
  } = {}) {
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    const effectiveSystemCuda = systemCuda || (gpuInfo && gpuInfo.systemCuda) || null;
    const driverInfo = effectiveSystemCuda && effectiveSystemCuda.driver ? effectiveSystemCuda.driver : null;
    const gpuName = (gpuInfo && gpuInfo.gpuName) || (driverInfo && driverInfo.gpuName) || 'NVIDIA GPU';
    const driverVersion = resolveDriverVersion({ gpuInfo, cudaInfo, systemCuda: effectiveSystemCuda });
    const computeCap = resolveComputeCapability({ gpuInfo, systemCuda: effectiveSystemCuda });
    const migration = detectLegacyCudaContext({
      platform: normalizedPlatform,
      isStoreBuild,
      gpuInfo,
      cudaInfo,
      systemCuda: effectiveSystemCuda,
      parakeetStatus,
      parakeetCudaStatus,
      aiStatus,
    });
    const hasLegacyCuda12 = Boolean(migration && migration.visible && migration.hasLegacyItems);
    const nvidiaDriverUrl = (gpuStatusHelpers && gpuStatusHelpers.STORE_NVIDIA_URLS && gpuStatusHelpers.STORE_NVIDIA_URLS.nvidiaDrivers)
      || 'https://www.nvidia.com/drivers';

    if (normalizedPlatform === 'win32' && isStoreBuild === true) {
      const storeVm = gpuStatusHelpers && typeof gpuStatusHelpers.buildStoreGpuStatusViewModel === 'function'
        ? gpuStatusHelpers.buildStoreGpuStatusViewModel(effectiveSystemCuda, { isRechecking, recheckError })
        : null;
      const isReady = Boolean(effectiveSystemCuda && effectiveSystemCuda.overallStatus === 'ready');
      return {
        isStoreBuild: true,
        gpuName,
        driverVersion,
        badgeText: storeVm ? storeVm.badgeText : (isReady ? 'GPU ready' : 'Setup needed'),
        badgeTone: isReady ? 'ready' : 'warning',
        summary: 'Faster transcription and Summaries & Chat in the Microsoft Store version use your NVIDIA driver, CUDA 13 Toolkit and cuDNN 9 for CUDA 13. You can record now and set up transcription on the processor here.',
        components: storeVm && Array.isArray(storeVm.components) ? storeVm.components : [],
        guidanceTitle: (storeVm && storeVm.guidance && storeVm.guidance.title) || (isReady ? 'NVIDIA graphics card ready (CUDA 13)' : 'Optional faster processing'),
        guidanceBody: (storeVm && storeVm.guidance && storeVm.guidance.body)
          || (isReady
            ? 'The NVIDIA driver, CUDA 13 Toolkit and cuDNN 9 on this computer are ready for faster transcription and Summaries & Chat.'
            : 'For faster transcription or Summaries & Chat, install the missing NVIDIA software, then select Re-check graphics software (CUDA).'),
        guidanceDetails: storeVm?.guidance?.details || '',
        links: (storeVm && storeVm.guidance && Array.isArray(storeVm.guidance.links)) ? storeVm.guidance.links : [],
        showRecheckButton: true,
        recheckDisabled: Boolean(isRechecking),
        recheckButtonLabel: isRechecking ? 'Re-checking…' : 'Re-check graphics software (CUDA)',
        hasLegacyCuda12: Boolean(migration && migration.storeSystemCuda12Only),
        legacyCudaNote: migration && migration.storeSystemCuda12Only
          ? 'CUDA 12 Toolkit is installed, but faster transcription and Summaries & Chat need CUDA 13 Toolkit.'
          : '',
        showOpenSettingsLink: false,
      };
    }

    const unsupportedGpu = computeCap !== null && computeCap < 7.5;
    if (unsupportedGpu) {
      return {
        isStoreBuild: false,
        gpuName,
        driverVersion,
        badgeText: 'Processor only',
        badgeTone: 'muted',
        summary: `${gpuName} is too old for graphics acceleration (older than Turing). You can record now and set up transcription on the processor here.`,
        components: [
          { id: 'gpu', label: 'Detected GPU', value: gpuName, tone: 'muted' },
          ...(driverVersion ? [{ id: 'driver', label: 'NVIDIA Driver', value: driverVersion, tone: 'muted' }] : []),
        ],
        guidanceTitle: 'Older NVIDIA graphics card (before Turing)',
        guidanceBody: 'Faster transcription, Speaker Identification and Summaries & Chat need a GTX 16, RTX 20 or newer NVIDIA card (Turing or newer).',
        links: [],
        showRecheckButton: false,
        recheckDisabled: false,
        recheckButtonLabel: '',
        hasLegacyCuda12,
        legacyCudaNote: hasLegacyCuda12
          ? 'Older graphics files (CUDA 12) were also found. You can remove them in Settings > AI Add-ons.'
          : '',
        showOpenSettingsLink: hasLegacyCuda12,
      };
    }

    const linuxOldDriver = normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER);
    const winOldDriver = normalizedPlatform === 'win32' && Boolean(
      effectiveSystemCuda
      && effectiveSystemCuda.backends
      && (
        (effectiveSystemCuda.backends.parakeetGpu && effectiveSystemCuda.backends.parakeetGpu.status === 'driver_too_old')
        || (effectiveSystemCuda.backends.llamaCpp && effectiveSystemCuda.backends.llamaCpp.status === 'driver_too_old')
      ),
    );
    const driverTooOld = linuxOldDriver || winOldDriver;
    const linuxGpuBlocker = normalizedPlatform === 'linux' && !driverTooOld ? getLinuxSummaryGpuBlocker(aiStatus) : '';

    const components = [
      { id: 'gpu', label: 'Detected GPU', value: gpuName, tone: hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda: effectiveSystemCuda }) ? 'success' : 'muted' },
    ];
    if (driverVersion) {
      components.push({
        id: 'driver',
        label: 'NVIDIA Driver',
        value: driverVersion,
        tone: driverTooOld ? 'warning' : 'success',
      });
    }
    if (hasLegacyCuda12) {
      components.push({
        id: 'legacy-cuda',
        label: 'Older graphics files (CUDA 12)',
        value: 'Found',
        tone: 'warning',
      });
    }

    let guidanceTitle = 'NVIDIA graphics card found';
    let guidanceBody = 'Speaker Identification uses the NVIDIA driver and does not need CUDA 13.';
    const links = [];

    if (driverTooOld) {
      const minDriver = normalizedPlatform === 'linux' ? LINUX_CUDA13_MIN_DRIVER : '580.00';
      const speakrsStillOk = normalizedPlatform === 'linux'
        && !isLinuxDriverBelow(driverVersion, LINUX_SPEAKRS_MIN_DRIVER);
      guidanceTitle = 'NVIDIA driver update needed (CUDA 13)';
      guidanceBody = speakrsStillOk
        ? `Driver ${driverVersion} works for Speaker Identification. Faster transcription and Summaries & Chat need NVIDIA driver ${minDriver} or newer. Update it and restart AvaNevis.`
        : `Faster transcription and Summaries & Chat need NVIDIA driver ${minDriver} or newer. Update it and restart AvaNevis.`;
      links.push({ label: 'Download NVIDIA drivers', url: nvidiaDriverUrl });
    } else if (hasLegacyCuda12) {
      guidanceTitle = 'Older graphics files found (CUDA 12)';
      guidanceBody = 'Faster transcription and Summaries & Chat use newer graphics files now (CUDA 13). You can finish setup and update them later.';
    }

    if (linuxGpuBlocker) {
      const legacyGuidance = hasLegacyCuda12 ? ` ${guidanceBody}` : '';
      guidanceTitle = 'Graphics acceleration (CUDA 13) isn’t available on this card or driver';
      guidanceBody = `${linuxGpuBlocker} If the card is a GTX 16, RTX 20 or newer (Turing or newer), update the NVIDIA driver to ${LINUX_CUDA13_MIN_DRIVER} or newer and restart AvaNevis.${legacyGuidance}`;
      links.push({ label: 'Download NVIDIA drivers', url: nvidiaDriverUrl });
    }

    return {
      isStoreBuild: false,
      gpuName,
      driverVersion,
      badgeText: driverTooOld ? 'Driver update needed' : (hasLegacyCuda12 ? 'Older files (CUDA 12)' : 'Check graphics card'),
      badgeTone: 'warning',
      summary: 'Faster transcription and Summaries & Chat need a compatible NVIDIA card and driver (CUDA 13). You can record now and set up transcription on the processor here.',
      components,
      guidanceTitle,
      guidanceBody,
      links,
      showRecheckButton: false,
      recheckDisabled: false,
      recheckButtonLabel: '',
      hasLegacyCuda12,
      legacyCudaNote: hasLegacyCuda12
        ? 'Update or remove the older graphics files (CUDA 12) in Settings > AI Add-ons.'
        : '',
      showOpenSettingsLink: hasLegacyCuda12,
    };
  }

  // ==========================================================================
  // Whether Parakeet v3 can run on the NVIDIA card
  // ==========================================================================

  function isParakeetCudaEligible({
    platform = '',
    arch = '',
    isStoreBuild = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    aiStatus = null,
  } = {}) {
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    if (normalizedPlatform !== 'win32' && normalizedPlatform !== 'linux') {
      return false;
    }
    const effectiveSystemCuda = systemCuda || (gpuInfo && gpuInfo.systemCuda) || null;
    if (normalizedPlatform === 'linux') {
      const driverVersion = resolveDriverVersion({ gpuInfo, cudaInfo, systemCuda: effectiveSystemCuda });
      if (isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER)) {
        return false;
      }
      if ((gpuInfo && gpuInfo.cuda13Supported === false) || (cudaInfo && cudaInfo.cuda13Supported === false)) {
        return false;
      }
      // Parakeet GPU and Summaries & Chat share the Linux CUDA 13 driver and GPU floor.
      if (getLinuxSummaryGpuBlocker(aiStatus)) {
        return false;
      }
    }
    if (!gpuStatusHelpers || typeof gpuStatusHelpers.buildBackendGpuGuidance !== 'function') {
      return Boolean(!isStoreBuild && gpuInfo && gpuInfo.hasGPU);
    }
    const guidance = gpuStatusHelpers.buildBackendGpuGuidance({
      backend: 'parakeet',
      platform: normalizedPlatform,
      arch,
      isStoreBuild: Boolean(isStoreBuild),
      gpuInfo: gpuInfo || { hasGPU: false },
      cudaInfo,
      systemCuda: effectiveSystemCuda,
    });
    return Boolean(guidance && !guidance.missingComponent);
  }

  // ==========================================================================
  // Step 3: Preferred Settings (Audio & Capture) View
  // ==========================================================================

  // ==========================================================================
  // Step 4: Optional AI Add-ons & Inline Summaries Model Picker
  // ==========================================================================

  function selectOnboardingSummaryModel(modelOptions, { preferredModelId = '', suggestedModelId = '', defaultModelId = '' } = {}) {
    if (!Array.isArray(modelOptions) || modelOptions.length === 0) {
      return null;
    }
    const enabled = modelOptions.filter((m) => m && !m.disabled);
    if (enabled.length === 0) {
      return null;
    }
    const preferred = String(preferredModelId || '').trim();
    if (preferred) {
      const match = enabled.find((m) => m.modelId === preferred);
      if (match) return match;
    }
    // With nothing that works, the installed model to repair comes before a model to download.
    if (!enabled.some((m) => m.ready)) {
      const broken = enabled.find((m) => m.needsRepair && m.modelId === defaultModelId) || enabled.find((m) => m.needsRepair);
      if (broken) return broken;
    }
    const suggested = enabled.find((m) => m.modelId === String(suggestedModelId || '').trim());
    if (suggested) return suggested;
    const defId = String(defaultModelId || '').trim();
    if (defId) {
      const match = enabled.find((m) => m.modelId === defId);
      if (match) return match;
    }
    const recommended = enabled.find((m) => m.recommended && !m.ready);
    if (recommended) return recommended;
    const anyRecommended = enabled.find((m) => m.recommended);
    if (anyRecommended) return anyRecommended;
    const firstUninstalled = enabled.find((m) => !m.ready);
    if (firstUninstalled) return firstUninstalled;
    return enabled[0];
  }

  function buildSummaryModelOptions(summaryLibrary) {
    const models = summaryLibrary && Array.isArray(summaryLibrary.models) ? summaryLibrary.models : [];
    return models
      .filter((model) => model && typeof model === 'object' && model.modelId)
      .map((model) => {
        const needsRepair = Boolean(model.installed && historyDetailHelpers.summaryModelNeedsRepair(model));
        const ready = Boolean(model.installed && model.setupComplete && model.status === 'ready' && !needsRepair);
        const fit = model.fit && typeof model.fit === 'object' ? model.fit : null;
        const memoryBlocked = Boolean(fit && (fit.status === 'needs_more_memory' || fit.blocked === true));
        const storageBlocked = Boolean(model.storageFit && (model.storageFit.blocked === true || model.storageFit.ok === false));
        const disabled = !ready && !needsRepair && (memoryBlocked || storageBlocked);

        let fitLabel = (fit && fit.label) || '';
        if (!fitLabel && fit && fit.status) {
          if (fit.status === 'fits') fitLabel = 'Fits on this computer';
          else if (fit.status === 'likely_fits') fitLabel = 'Should fit';
          else if (fit.status === 'tight') fitLabel = 'Tight on memory';
          else if (fit.status === 'needs_more_memory') fitLabel = 'Needs more memory';
        }

        let disabledReason = '';
        if (disabled) {
          if (memoryBlocked) {
            disabledReason = (fit && fit.reason) || 'This model needs more graphics memory (or shared memory on Mac) than this computer has.';
          } else if (storageBlocked) {
            disabledReason = (model.storageFit && model.storageFit.reason) || 'Not enough free disk space for this model.';
          }
        }

        return {
          modelId: String(model.modelId),
          modelName: String(model.modelName || model.modelId),
          tier: model.tier || null,
          tierLabel: TIER_LABELS[model.tier] || '',
          recommended: Boolean(model.recommended),
          installed: Boolean(model.installed),
          ready,
          needsRepair,
          downloadFacts: model.downloadFacts || null,
          requiredFreeBytes: Number((model.storageFit && model.storageFit.requiredBytes) ?? model.peakFreeBytes) || null,
          fitStatus: (fit && fit.status) || 'unknown',
          fitLabel,
          fitReason: (fit && fit.reason) || '',
          memoryBlocked,
          storageBlocked,
          disabled,
          disabledReason,
        };
      });
  }

  /** The Speaker Identification card. `device` is what the step found out about this computer. */
  function buildSpeakerIdAddonView({ diarization, diarizationProgress, diarizationBusy, summaryBusy }, {
    normalizedPlatform, normalizedArch, store, hasNvidiaGpu, gpuInfo, cudaInfo, effectiveSystemCuda, driverVersion,
  }) {
    const diarizationReady = Boolean(diarization && (diarization.status === 'ready' || diarization.setupComplete));
    const diarizationCancelling = Boolean(diarizationProgress && diarizationProgress.cancelling);
    const cliMissing = Boolean(diarization && diarization.cliPresent === false);

    let speakrsEligible = recordBannerHelpers && typeof recordBannerHelpers.isSpeakerIdHardwareEligible === 'function'
      ? recordBannerHelpers.isSpeakerIdHardwareEligible({
        diarization,
        platform: normalizedPlatform,
        arch: normalizedArch,
        isStoreBuild: store,
        hasNvidiaGpu: hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda: effectiveSystemCuda }),
        gpuInfo,
        cudaInfo,
        systemCuda: effectiveSystemCuda,
      })
      : Boolean(normalizedPlatform === 'darwin' ? normalizedArch === 'arm64' : hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda: effectiveSystemCuda }));

    if (normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_SPEAKRS_MIN_DRIVER)) {
      speakrsEligible = false;
    }
    if (cliMissing) {
      speakrsEligible = false;
    }

    const diarizationNeeds = normalizedPlatform === 'darwin'
      ? 'Needs a Mac with Apple Silicon.' : 'Needs a GTX 16, RTX 20 or newer NVIDIA card (Turing or newer).';
    let diarizationRequirement = '';
    if (!speakrsEligible) {
      if (cliMissing) {
        diarizationRequirement = diarization.cliMissingMessage || `Speaker Identification components are missing. ${appRepairHelpers.getAppRepairAdvice()}`;
      } else if (diarization && diarization.availability && diarization.availability.supported === false && diarization.availability.reason) {
        diarizationRequirement = describeAddonLimit('diarization', diarization.availability.reason, diarizationNeeds, { isStoreBuild: store, platform: normalizedPlatform });
      } else if (normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_SPEAKRS_MIN_DRIVER)) {
        diarizationRequirement = `Needs a GTX 16, RTX 20 or newer NVIDIA card (Turing or newer) and driver ${LINUX_SPEAKRS_MIN_DRIVER} or newer.`;
      } else if (gpuStatusHelpers && typeof gpuStatusHelpers.buildBackendGpuGuidance === 'function') {
        const g = gpuStatusHelpers.buildBackendGpuGuidance({
          backend: 'speakrs',
          platform: normalizedPlatform,
          arch: normalizedArch,
          isStoreBuild: store,
          gpuInfo: gpuInfo || { hasGPU: Boolean(hasNvidiaGpu) },
          cudaInfo,
          systemCuda: effectiveSystemCuda,
          availability: diarization && diarization.availability ? diarization.availability : null,
        });
        diarizationRequirement = (g && g.message) || diarizationNeeds;
      } else {
        diarizationRequirement = diarizationNeeds;
      }
    }

    const diarizationDownloadNote = `${store ? 'Model files only. ' : ''}Runs on this computer. No account or token is required.`;

    return {
      isEligible: speakrsEligible,
      isReady: diarizationReady,
      isBusy: diarizationBusy,
      isCancelling: diarizationCancelling,
      showSetupButton: Boolean(speakrsEligible && !diarizationReady && !diarizationBusy),
      setupDisabled: Boolean(summaryBusy),
      showCancelButton: diarizationBusy,
      cancelDisabled: diarizationCancelling,
      buttonLabel: 'Set up Speaker Identification',
      cancelButtonLabel: diarizationCancelling ? 'Cancelling…' : 'Cancel',
      statusBadge: diarizationReady ? 'Ready' : (diarizationBusy ? 'Setting up' : (speakrsEligible ? 'Optional' : 'Unavailable')),
      statusTone: diarizationReady ? 'ready' : (diarizationBusy ? 'active' : 'muted'),
      downloadFacts: diarization?.storage?.downloadFacts || null,
      downloadNote: diarizationDownloadNote,
      requirementText: diarizationRequirement,
      progress: {
        visible: diarizationBusy,
        isStopping: diarizationCancelling,
        percent: diarizationProgress && Number.isFinite(diarizationProgress.percent) ? Math.round(diarizationProgress.percent) : null,
        text: (diarizationProgress && diarizationProgress.message) || 'Setting up Speaker Identification…',
      },
      ...errorFields(diarizationProgress && diarizationProgress.error ? { message: diarizationProgress.message, details: diarizationProgress.details } : ''),
    };
  }

  /** The Summaries & Chat card with its model choice. `device` as in buildSpeakerIdAddonView. */
  function buildSummaryAddonView({
    summary, summaryLibrary, summaryProgress, selectedSummaryModelId, suggestedSummaryModelId, diarizationBusy, summaryBusy, fmt,
  }, {
    normalizedPlatform, normalizedArch, store, hasNvidiaGpu, gpuInfo, cudaInfo, effectiveSystemCuda, driverVersion,
  }) {
    const summaryCancelling = Boolean(summaryProgress && summaryProgress.cancelling);

    let summaryEligible = historyDetailHelpers && typeof historyDetailHelpers.isSummaryHardwareEligible === 'function'
      ? historyDetailHelpers.isSummaryHardwareEligible({
        summary,
        platform: normalizedPlatform,
        arch: normalizedArch,
        isStoreBuild: store,
        hasNvidiaGpu: hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda: effectiveSystemCuda }),
        gpuInfo,
        cudaInfo,
        systemCuda: effectiveSystemCuda,
      })
      : Boolean(normalizedPlatform === 'darwin' ? normalizedArch === 'arm64' : hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda: effectiveSystemCuda }));

    if (normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER)) {
      summaryEligible = false;
    }

    const modelOptions = buildSummaryModelOptions(summaryLibrary);
    const readyModels = modelOptions.filter((m) => m.ready);
    // The models speak for themselves; the add-on status only counts without a library.
    const featureReady = Boolean(modelOptions.length === 0 && summary && summary.status === 'ready' && summary.setupComplete);
    const summaryReady = readyModels.length > 0 || (featureReady && summary.runtimeOutdated !== true);
    const needsRepair = Boolean(summaryEligible && !summaryReady && !summaryBusy
      && (modelOptions.some((m) => m.needsRepair) || (featureReady && summary.runtimeOutdated === true)));
    const installedModelName = readyModels.length > 0
      ? ((summaryLibrary && summaryLibrary.defaultModelId && readyModels.find((m) => m.modelId === summaryLibrary.defaultModelId)?.modelName) || readyModels[0].modelName)
      : ((summary && summary.modelName) || '');

    const selectedModel = selectOnboardingSummaryModel(modelOptions, {
      preferredModelId: selectedSummaryModelId,
      suggestedModelId: suggestedSummaryModelId,
      defaultModelId: summaryLibrary && summaryLibrary.defaultModelId ? summaryLibrary.defaultModelId : '',
    });

    // A running download may be for another model than the selected one, for example after the wizard was reopened.
    const downloadingModel = summaryBusy
      ? modelOptions.find((m) => m.modelId === String((summaryProgress && summaryProgress.modelId) || ''))
      : null;

    const memoryInsufficient = Boolean(
      summaryEligible
      && !summaryReady
      && modelOptions.length > 0
      && !selectedModel
      && modelOptions.every((m) => m.memoryBlocked),
    );
    const storageInsufficient = Boolean(
      summaryEligible
      && !summaryReady
      && modelOptions.length > 0
      && !selectedModel
      && !memoryInsufficient
      && modelOptions.every((m) => m.disabled),
    );

    const summaryNeeds = normalizedPlatform === 'darwin'
      ? 'Needs a Mac with Apple Silicon.'
      : `Needs a GTX 16, RTX 20 or newer NVIDIA card (Turing or newer)${store ? ' and CUDA 13 Toolkit' : ''}.`;
    let summaryRequirement = '';
    if (!summaryEligible) {
      if (summary && summary.availability && summary.availability.supported === false && summary.availability.reason) {
        summaryRequirement = describeAddonLimit('summary', summary.availability.reason, summaryNeeds, { isStoreBuild: store, platform: normalizedPlatform });
      } else if (normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER)) {
        summaryRequirement = `Needs a GTX 16, RTX 20 or newer NVIDIA card (Turing or newer) and driver ${LINUX_CUDA13_MIN_DRIVER} or newer.`;
      } else if (gpuStatusHelpers && typeof gpuStatusHelpers.buildBackendGpuGuidance === 'function') {
        const g = gpuStatusHelpers.buildBackendGpuGuidance({
          backend: 'summary',
          platform: normalizedPlatform,
          arch: normalizedArch,
          isStoreBuild: store,
          gpuInfo: gpuInfo || { hasGPU: Boolean(hasNvidiaGpu) },
          cudaInfo,
          systemCuda: effectiveSystemCuda,
          availability: summary && summary.availability ? summary.availability : null,
        });
        summaryRequirement = (g && g.message) || summaryNeeds;
      } else {
        summaryRequirement = summaryNeeds;
      }
    } else if (memoryInsufficient) {
      const firstReason = modelOptions.find((m) => m.disabledReason)?.disabledReason || '';
      summaryRequirement = firstReason || 'This computer doesn’t have enough graphics memory (or shared memory on Mac) for Summaries & Chat models.';
    } else if (storageInsufficient) {
      const firstReason = modelOptions.find((m) => m.disabledReason)?.disabledReason || '';
      summaryRequirement = firstReason || 'Not enough free disk space for a Summaries & Chat model. Free up space and try again.';
    }

    const showModelPicker = Boolean(summaryEligible && !memoryInsufficient && !storageInsufficient && modelOptions.length > 0);
    const selectedIsReady = Boolean(selectedModel && selectedModel.ready);
    const showSummarySetupButton = Boolean(
      summaryEligible
      && !memoryInsufficient
      && !storageInsufficient
      && !summaryBusy
      && (showModelPicker ? Boolean(selectedModel && !selectedIsReady) : !summaryReady),
    );

    const summaryFreeSpaceNote = selectedModel?.requiredFreeBytes
      ? `Needs about ${formatters.formatBytesRoundedUp(selectedModel.requiredFreeBytes)} of free disk space. ` : '';
    const summaryDownloadNote = `${summaryFreeSpaceNote}Runs on this computer.`;

    return {
      isEligible: summaryEligible,
      isReady: summaryReady,
      isBusy: summaryBusy,
      isCancelling: summaryCancelling,
      memoryInsufficient,
      storageInsufficient,
      installedModelName,
      showModelPicker,
      modelOptions,
      selectedModelId: selectedModel ? selectedModel.modelId : null,
      downloadingModelId: downloadingModel ? downloadingModel.modelId : null,
      selectedModelName: (summaryBusy ? downloadingModel : selectedModel)?.modelName || '',
      selectedModelReady: selectedIsReady,
      showSetupButton: showSummarySetupButton,
      setupDisabled: Boolean(diarizationBusy),
      showCancelButton: summaryBusy,
      cancelDisabled: summaryCancelling,
      needsRepair,
      buttonLabel: selectedModel
        ? `${selectedModel.needsRepair ? 'Repair' : 'Download'} Summaries & Chat` : 'Set up Summaries & Chat',
      cancelButtonLabel: summaryCancelling ? 'Cancelling…' : 'Cancel',
      statusBadge: summaryReady ? 'Ready' : (summaryBusy ? 'Setting up' : (needsRepair ? 'Needs repair'
        : (summaryEligible && !memoryInsufficient && !storageInsufficient ? 'Optional' : 'Unavailable'))),
      statusTone: summaryReady ? 'ready' : (summaryBusy ? 'active' : (needsRepair ? 'warning' : 'muted')),
      downloadFacts: selectedModel?.downloadFacts || null,
      downloadNote: summaryDownloadNote,
      requirementText: summaryRequirement,
      progress: {
        visible: summaryBusy,
        isStopping: summaryCancelling,
        percent: summaryProgress && Number.isFinite(summaryProgress.percent) ? Math.round(summaryProgress.percent) : null,
        text: (summaryProgress && summaryProgress.message) || 'Setting up Summaries & Chat…',
      },
      ...errorFields(summaryProgress && summaryProgress.error ? { message: summaryProgress.message, details: summaryProgress.details } : ''),
    };
  }

  function buildOnboardingAddonsStepView({
    aiStatus = null,
    platform = '',
    arch = '',
    isStoreBuild = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    diarizationProgress = null,
    summaryProgress = null,
    selectedSummaryModelId = '',
    suggestedSummaryModelId = '',
    formatBytes = null,
  } = {}) {
    const fmt = resolveFormatBytes(formatBytes);
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    const normalizedArch = String(arch || '').trim().toLowerCase();
    const store = Boolean(isStoreBuild);
    const effectiveSystemCuda = systemCuda || (gpuInfo && gpuInfo.systemCuda) || null;
    const driverVersion = resolveDriverVersion({ gpuInfo, cudaInfo, systemCuda: effectiveSystemCuda });

    const diarization = aiStatus && aiStatus.features ? aiStatus.features.diarization : null;
    const summary = aiStatus && aiStatus.features ? aiStatus.features.summary : null;
    const summaryLibrary = aiStatus && aiStatus.summaryLibrary ? aiStatus.summaryLibrary : null;

    const diarizationBusy = Boolean(
      (diarizationProgress && diarizationProgress.active && !diarizationProgress.terminal)
      || (diarization && (diarization.status === 'downloading' || diarization.status === 'validating')),
    );
    const summaryBusy = Boolean(
      (summaryProgress && summaryProgress.active && !summaryProgress.terminal)
      || (summary && (summary.status === 'downloading' || summary.status === 'validating')),
    );
    const anyAddonBusy = diarizationBusy || summaryBusy;
    const device = {
      normalizedPlatform, normalizedArch, store, hasNvidiaGpu, gpuInfo, cudaInfo, effectiveSystemCuda, driverVersion,
    };

    return {
      anyAddonBusy,
      diarization: buildSpeakerIdAddonView({ diarization, diarizationProgress, diarizationBusy, summaryBusy }, device),
      summary: buildSummaryAddonView({
        summary, summaryLibrary, summaryProgress, selectedSummaryModelId, suggestedSummaryModelId, diarizationBusy, summaryBusy, fmt,
      }, device),
    };
  }

  // ==========================================================================
  // Step 5: Ready to record
  // ==========================================================================

  const DOWNLOAD_RUNNING = Object.freeze(['waiting', 'downloading']);
  const DOWNLOAD_FAILED = Object.freeze(['failed', 'no-space']);

  /** What the last step says about the models: what still comes, what waits and, as `problems`, what failed. */
  function describeFinishDownloads(models, isPaused, shortage) {
    const names = (states) => models.filter((row) => states.includes(row.state)).map((row) => row.name).join(', ');
    const running = names(DOWNLOAD_RUNNING);
    const missing = names(['not-installed']);
    const damaged = names(['needs-repair']);
    // `shortage` says what all of them need together, so no model says its own part of it again.
    const saysSpace = (row) => row.state === 'no-space' || /not enough free space/i.test(row.text);
    // The line starts with the model, so "Parakeet v3 was not set up." would say its name twice.
    const problems = models.filter((row) => DOWNLOAD_FAILED.includes(row.state) && !(shortage && saysSpace(row)))
      .map((row) => `${row.name}: ${row.text.replace(/^[^.]*(?:\.\d[^.]*)* was not (?:set up|repaired)\.\s*/, '')}`);
    const notes = [
      missing && `${isPaused ? 'Download paused' : 'Not downloaded'}: ${missing}.`,
      damaged && `Needs repair: ${damaged}.`,
      ...models.filter((row) => ['unknown', 'unavailable'].includes(row.state)).map((row) => row.text),
    ].filter(Boolean);
    const blocked = models.filter((row) => !row.ready && !DOWNLOAD_RUNNING.includes(row.state) && row.state !== 'checking').length;
    if (blocked) notes.push('You can record audio now. Set up transcription on Record or in Settings to transcribe.');
    if (running) notes.push(`Still downloading: ${running}.`);
    return { notes, problems: shortage ? [...problems, shortage] : problems, isRunning: Boolean(running) };
  }

  /** The last step: what to know, the languages, what a new recording starts with and what it records. */
  function buildOnboardingFinishStepView({
    models = [], // The rows of the models that the set-up lists: what the languages need and what still downloads.
    isPaused = false,
    shortage = '',
    addonsView = null,
    selectedMicId = '',
    selectedMicName = '',
    defaultCaptureMode = 'mic-and-desktop',
    languageNames = [],
    startSentence = '',
  } = {}) {
    const addons = addonsView || buildOnboardingAddonsStepView();
    const { notes, problems, isRunning } = describeFinishDownloads(models, isPaused, shortage);
    if (isRunning || addons.anyAddonBusy) notes.push('Downloads continue in the background. Check progress in Downloads.');
    for (const [name, view] of [['Speaker Identification', addons.diarization], ['Summaries & Chat', addons.summary]]) {
      if (view.errorText && !view.isBusy && !view.isReady) notes.push(`${name} setup failed. Try again in Settings > AI Add-ons.`);
    }

    // Without a microphone the name is only the prompt of the list. Desktop audio alone needs none.
    const mic = selectedMicId ? String(selectedMicName || '').trim() : '';
    let audio = 'No microphone chosen. Choose one on the Record page.';
    if (defaultCaptureMode === 'desktop-only') audio = 'Desktop audio only';
    else if (mic) audio = defaultCaptureMode === 'mic-only' ? mic : `${mic} and desktop audio`;

    return { notes, problems, languages: languageNames.join(', '), start: startSentence, audio };
  }

  return {
    ACTIVE_PARAKEET_STATES,
    LINUX_CUDA13_MIN_DRIVER,
    detectLegacyCudaContext,
    getLinuxSummaryGpuBlocker,
    hasDetectedNvidiaGpu,
    isLinuxDriverBelow,
    isParakeetCudaEligible,
    isSummaryDeviceCheckPending,
    resolveComputeCapability,
    resolveDriverVersion,
    buildOnboardingCudaStepView,
    buildOnboardingAddonsStepView,
    buildOnboardingFinishStepView,
    selectOnboardingSummaryModel,
  };
}));
