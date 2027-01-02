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
      require('./onboarding-downloads-helpers'),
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
    root.onboardingDownloadsHelpers,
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
  onboardingDownloadsHelpers,
) {
  'use strict';

  const LINUX_SPEAKRS_MIN_DRIVER = '525.60.13';
  const LINUX_CUDA13_MIN_DRIVER = '580.65.06';
  const WINDOWS_CUDA13_MIN_DRIVER = '580.00';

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

  /** What to do about a Linux driver that is too old for an add-on, or '' where a newer one would not help. */
  function describeOldDriver({ normalizedPlatform, driverVersion, gpuInfo, effectiveSystemCuda }, minDriver, note = '') {
    const computeCap = resolveComputeCapability({ gpuInfo, systemCuda: effectiveSystemCuda });
    if (normalizedPlatform !== 'linux' || !isLinuxDriverBelow(driverVersion, minDriver) || (computeCap !== null && computeCap < 7.5)) return '';
    return `Update the NVIDIA driver to ${minDriver} or newer${note}, then restart AvaNevis.`;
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

  const CARD_LINKS = Object.freeze({ toolkit: 'Download CUDA 13 Toolkit', cudnn: 'Download cuDNN 9 for CUDA 13', driver: 'Download NVIDIA drivers' });

  const describeDriverUpdate = (minDriver) => 'For faster transcription and Summaries & Chat, update the NVIDIA driver to '
    + `${minDriver} or newer (CUDA 13). Then restart AvaNevis.`;

  /** The Store version uses what is installed on the computer: what is missing, where to get it, and a check of it. */
  function buildStoreCudaView({ systemCuda, isRechecking, recheckError, migration, card }) {
    const store = gpuStatusHelpers.buildStoreGpuStatusViewModel(systemCuda, { isRechecking, recheckError });
    const { guidance } = store;
    const isReady = systemCuda?.overallStatus === 'ready';
    const offers = (label) => guidance.links.some((link) => link.label === label);
    const missing = [offers(CARD_LINKS.toolkit) && 'CUDA 13 Toolkit', offers(CARD_LINKS.cudnn) && 'cuDNN 9 for CUDA 13'].filter(Boolean);
    const isCheckFailed = Boolean(recheckError || systemCuda?.driver?.probeError);
    const isDriverOld = systemCuda?.driver?.available === true && offers(CARD_LINKS.driver);
    let { badgeText } = store;
    let guidanceBody = guidance.body
      || 'The NVIDIA driver, CUDA 13 Toolkit and cuDNN 9 on this computer are ready for faster transcription and Summaries & Chat.';
    if (!isCheckFailed && isDriverOld) {
      badgeText = 'Driver update needed';
      guidanceBody = describeDriverUpdate(WINDOWS_CUDA13_MIN_DRIVER);
    } else if (!isCheckFailed && missing.length) {
      badgeText = 'Software needed';
      // With Summaries & Chat ready, the rest is for transcripts only.
      const uses = systemCuda?.backends?.llamaCpp?.ready ? 'faster transcription' : 'faster transcription and Summaries & Chat';
      guidanceBody = `For ${uses}, install NVIDIA’s software (${missing.join(' and ')}). In the Microsoft Store version, install this software separately.`;
    }
    return {
      ...card,
      isStoreBuild: true,
      badgeText: isRechecking ? 'Checking…' : badgeText,
      badgeTone: isReady ? 'ready' : 'warning',
      components: store.components,
      guidanceBody,
      guidanceDetails: guidance.details || '',
      speakerNote: '',
      links: guidance.links,
      showRecheckButton: true,
      recheckDisabled: Boolean(isRechecking),
      recheckButtonLabel: store.recheckButtonLabel,
      hasLegacyCuda12: Boolean(migration.storeSystemCuda12Only),
      legacyCudaNote: migration.storeSystemCuda12Only
        ? 'CUDA 12 Toolkit is installed, but faster transcription and Summaries & Chat need CUDA 13 Toolkit.' : '',
      showOpenSettingsLink: false,
    };
  }

  /** The check of the NVIDIA card. Each text starts with what a person can do; the processor is always offered beside it. */
  function buildOnboardingCudaStepView({
    platform = '',
    isStoreBuild = false,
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
    const isLinux = normalizedPlatform === 'linux';
    const gpuName = gpuInfo?.gpuName || effectiveSystemCuda?.driver?.gpuName || 'NVIDIA graphics card';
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
    }) || {};
    const card = { gpuName, driverVersion, cardLine: [gpuName, driverVersion && `Driver ${driverVersion}`].filter(Boolean).join(' · ') };
    if (normalizedPlatform === 'win32' && isStoreBuild === true) {
      return buildStoreCudaView({ systemCuda: effectiveSystemCuda, isRechecking, recheckError, migration, card });
    }

    const hasLegacyCuda12 = Boolean(migration.visible && migration.hasLegacyItems);
    const view = {
      ...card,
      isStoreBuild: false,
      badgeText: 'Check graphics card',
      badgeTone: 'warning',
      components: [],
      guidanceBody: '',
      guidanceDetails: '',
      speakerNote: '',
      links: [],
      showRecheckButton: false,
      recheckDisabled: false,
      recheckButtonLabel: '',
      hasLegacyCuda12,
      legacyCudaNote: hasLegacyCuda12
        ? 'Older CUDA 12 runtime files were found. Update or remove them in Settings > AI Add-ons.' : '',
      showOpenSettingsLink: hasLegacyCuda12,
    };
    if (computeCap !== null && computeCap < 7.5) {
      return {
        ...view,
        badgeText: 'CPU only',
        badgeTone: 'muted',
        guidanceBody: 'Faster transcription, Speaker Identification and Summaries & Chat need a GTX 16, RTX 20 or newer NVIDIA card (Turing or newer).',
      };
    }
    const backends = effectiveSystemCuda?.backends || {};
    const isDriverOld = isLinux ? isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER)
      : [backends.parakeetGpu, backends.llamaCpp].some((backend) => backend?.status === 'driver_too_old');
    const driverLink = { label: CARD_LINKS.driver, url: gpuStatusHelpers.STORE_NVIDIA_URLS.nvidiaDrivers };
    if (isDriverOld) {
      return {
        ...view,
        badgeText: 'Driver update needed',
        guidanceBody: describeDriverUpdate(isLinux ? LINUX_CUDA13_MIN_DRIVER : WINDOWS_CUDA13_MIN_DRIVER),
        speakerNote: isLinux && !isLinuxDriverBelow(driverVersion, LINUX_SPEAKRS_MIN_DRIVER) ? 'Speaker Identification can use this driver.' : '',
        links: [driverLink],
      };
    }
    const blocker = isLinux ? getLinuxSummaryGpuBlocker(aiStatus) : '';
    if (blocker) {
      return {
        ...view,
        guidanceBody: `${blocker} If the card is a GTX 16, RTX 20 or newer (Turing or newer), update the NVIDIA driver to ${LINUX_CUDA13_MIN_DRIVER} or newer and restart AvaNevis.`,
        links: [driverLink],
      };
    }
    if (hasLegacyCuda12) {
      return {
        ...view,
        badgeText: 'Older files (CUDA 12)',
        guidanceBody: 'Faster transcription and Summaries & Chat now use CUDA 13. You can finish setup and update them later.',
      };
    }
    return { ...view, guidanceBody: 'Speaker Identification uses the NVIDIA driver and does not need CUDA 13.' };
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
    const diarizationDriver = describeOldDriver({ normalizedPlatform, driverVersion, gpuInfo, effectiveSystemCuda }, LINUX_SPEAKRS_MIN_DRIVER);
    let diarizationRequirement = '';
    if (!speakrsEligible) {
      if (cliMissing) {
        diarizationRequirement = diarization.cliMissingMessage || `Speaker Identification components are missing. ${appRepairHelpers.getAppRepairAdvice()}`;
      } else if (diarizationDriver) {
        diarizationRequirement = diarizationDriver;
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

    const diarizationDownloadNote = `${store ? 'Model files only. ' : ''}Runs locally. No account required.`;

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
      cancelButtonLabel: diarizationCancelling ? 'Canceling…' : 'Cancel',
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
    const summaryDriver = describeOldDriver({ normalizedPlatform, driverVersion, gpuInfo, effectiveSystemCuda }, LINUX_CUDA13_MIN_DRIVER, ' (CUDA 13)');
    let summaryRequirement = '';
    if (!summaryEligible) {
      if (summaryDriver) {
        summaryRequirement = summaryDriver;
      } else if (summary && summary.availability && summary.availability.supported === false && summary.availability.reason) {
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
      cancelButtonLabel: summaryCancelling ? 'Canceling…' : 'Cancel',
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
  // Step 5: What would you like to do?
  // ==========================================================================

  const DOWNLOAD_RUNNING = Object.freeze(['waiting', 'downloading']);
  const DOWNLOAD_FAILED = Object.freeze(['failed', 'no-space']);
  const joinNames = (names) => new Intl.ListFormat('en', { type: 'conjunction' }).format(names);

  /**
   * What the last step says about the speech files, by their languages: `facts` of what still comes or is missing,
   * `isMissing`, `isRunning`, the line of a `paused` download and, as `problems`, what failed.
   */
  function describeFinishDownloads(models, isPaused, shortage) {
    const speech = (rows, rest) => (rows.length ? `Speech models for ${joinNames([...new Set(rows.flatMap((row) => row.names))])} ${rest}` : '');
    const inState = (...states) => models.filter((row) => states.includes(row.state));
    const open = inState('not-installed');
    const held = open.filter((row) => isPaused || row.isPaused);
    const missing = open.filter((row) => !held.includes(row));
    const damaged = inState('needs-repair');
    const unclear = inState('unknown', 'unavailable');
    const running = inState(...DOWNLOAD_RUNNING);
    const amounts = held.map((row) => row.amountText).filter(Boolean);
    // `shortage` says what all of them need together, so no model says its own part of it again.
    const saysSpace = (row) => row.state === 'no-space' || /not enough free space/i.test(row.text);
    const problems = inState(...DOWNLOAD_FAILED).filter((row) => !(shortage && saysSpace(row)))
      .map((row) => onboardingDownloadsHelpers.describeSetupFailure(joinNames(row.names), row));
    const runningLine = running.length ? `Downloading speech models for ${joinNames([...new Set(running.flatMap((row) => row.names))])}.` : '';
    const pausedNames = held.length ? joinNames([...new Set(held.flatMap((row) => row.names))]) : '';
    const pausedLine = held.length ? `Download for ${pausedNames} is paused.${held.length === 1 && amounts.length ? ` ${amounts[0]}` : ''}` : '';
    return {
      facts: [runningLine, speech(missing, 'haven’t been downloaded yet.'), speech(damaged, 'need repair.'),
        ...unclear.map((row) => row.text)].filter(Boolean),
      isRunning: running.length > 0,
      isMissing: missing.length + damaged.length + unclear.length > 0,
      paused: pausedLine,
      problems: shortage ? [...problems, shortage] : problems,
    };
  }

  /**
   * The last step: what to know before the first recording, and the choices under "Your setup". `action` names the
   * button beside a failure, a lack of space or a paused download, or is ''.
   */
  function buildOnboardingFinishStepView({
    models = [], // The rows of the models that the set-up lists, each with the `names` of its languages.
    isPaused = false,
    shortage = '',
    addonsView = null,
    selectedMicId = '',
    selectedMicName = '',
    defaultCaptureMode = 'mic-and-desktop',
    languageNames = [],
    modelNames = [],
    startSentence = '',
  } = {}) {
    const addons = addonsView || buildOnboardingAddonsStepView();
    const { facts, isMissing, isRunning, paused, problems } = describeFinishDownloads(models, isPaused, shortage);
    const notes = [...facts];
    if (addons.anyAddonBusy) notes.push('Your selected add-ons are downloading.');
    if (isMissing) notes.push('You can record now and set up transcription later from the Record tab or in Settings.');
    else if (isRunning) notes.push('You can record now, and import files once downloads finish.');
    else if (addons.anyAddonBusy) notes.push('You can record or import now.');
    for (const [name, view] of [['Speaker Identification', addons.diarization], ['Summaries & Chat', addons.summary]]) {
      if (view.errorText && !view.isBusy && !view.isReady) notes.push(`${name} setup failed. Try again in Settings > AI Add-ons.`);
    }

    // Without a microphone the name is only the prompt of the list. Desktop audio alone needs none.
    const mic = selectedMicId ? String(selectedMicName || '').trim() : '';
    let audio = 'No microphone selected. Choose one on the Record tab.';
    if (defaultCaptureMode === 'desktop-only') audio = 'Desktop audio only';
    else if (mic) audio = defaultCaptureMode === 'mic-only' ? mic : `${mic} and desktop audio`;
    else notes.push(audio);

    const { download } = onboardingDownloadsHelpers.describeButtons({ models: models.map((row) => ({ row })), shortage, isPaused });
    let action = '';
    // Beside a download that runs, the paused one is only a "Download" to the step before.
    if (problems.length || paused) action = ['Try again', 'Check again'].includes(download) ? download : ((paused && download) ? 'Resume' : '');
    return {
      note: notes.join(' '),
      problems,
      paused,
      action,
      languages: joinNames(languageNames),
      start: startSentence,
      audio,
      transcription: modelNames.length ? `Transcription · ${joinNames(modelNames)}` : '',
    };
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
