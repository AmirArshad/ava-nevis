(function initOnboardingWizardHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./settings-preferences-helpers'),
      require('./record-banner-helpers'),
      require('./history-detail-helpers'),
      require('./gpu-status-helpers'),
      require('./transcription-engine-helpers'),
      require('./cuda-migration-helpers'),
    );
    return;
  }

  root.onboardingWizardHelpers = factory(
    root.settingsPreferencesHelpers,
    root.recordBannerHelpers,
    root.historyDetailHelpers,
    root.gpuStatusHelpers,
    root.transcriptionEngineHelpers,
    root.cudaMigrationHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildOnboardingWizardHelpers(
  settingsPreferencesHelpers,
  recordBannerHelpers,
  historyDetailHelpers,
  gpuStatusHelpers,
  transcriptionEngineHelpers,
  cudaMigrationHelpers,
) {
  'use strict';

  const ONBOARDING_VERSION = (settingsPreferencesHelpers && settingsPreferencesHelpers.ONBOARDING_VERSION) || 1;
  const LINUX_SPEAKRS_MIN_DRIVER = '525.60.13';
  const LINUX_CUDA13_MIN_DRIVER = '580.65.06';

  const ONBOARDING_STEP_IDS = Object.freeze([
    'cuda',
    'transcription',
    'settings',
    'addons',
    'finish',
  ]);

  const STEP_CATALOG = Object.freeze({
    cuda: Object.freeze({
      id: 'cuda',
      shortLabel: 'GPU & CUDA',
      title: 'Check NVIDIA GPU & CUDA setup',
      description: 'Check the NVIDIA GPU and driver for optional GPU features.',
    }),
    transcription: Object.freeze({
      id: 'transcription',
      shortLabel: 'Transcription',
      title: 'Choose a transcription engine',
      description: 'Transcribe audio on this device. Choose an engine to see download options.',
    }),
    settings: Object.freeze({
      id: 'settings',
      shortLabel: 'Audio & defaults',
      title: 'Audio & capture defaults',
      description: 'Choose a microphone, test its signal and set recording defaults.',
    }),
    addons: Object.freeze({
      id: 'addons',
      shortLabel: 'AI add-ons',
      title: 'Optional local AI add-ons',
      description: 'Add speaker labels or Summaries & Chat on this device. Each download is optional and starts only when you select it.',
    }),
    finish: Object.freeze({
      id: 'finish',
      shortLabel: 'Finish',
      title: 'You’re ready to record',
      description: 'Recordings are processed on this device. You can change these choices or run setup again in Settings.',
    }),
  });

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
    'high-capability': 'High-Capability',
  });

  const CAPTURE_MODE_OPTIONS = Object.freeze([
    { value: 'mic-and-desktop', label: 'Mic + Desktop audio' },
    { value: 'mic-only', label: 'Microphone only' },
    { value: 'desktop-only', label: 'Desktop audio only' },
  ]);

  function fallbackFormatBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return '0 B';
    const kb = 1024;
    const mb = kb * 1024;
    const gb = mb * 1024;
    if (value < kb) return `${Math.round(value)} B`;
    if (value < mb) return `${Math.round(value / kb)} KB`;
    if (value < gb) return `${Math.round(value / mb)} MB`;
    return `${(value / gb).toFixed(1)} GB`;
  }

  function resolveFormatBytes(fn) {
    return typeof fn === 'function' ? fn : fallbackFormatBytes;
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

  // ==========================================================================
  // Persistence & Upgrade Rule
  // ==========================================================================

  function buildOnboardingCompletionPatch(currentVersion = ONBOARDING_VERSION) {
    const version = Number.isInteger(currentVersion) && currentVersion > 0
      ? currentVersion
      : ONBOARDING_VERSION;
    return {
      onboardingCompleted: true,
      onboardingVersion: version,
    };
  }

  // Summaries & Chat reports itself unsupported until the CUDA probe answers.
  function isSummaryDeviceCheckPending(aiStatus) {
    const models = aiStatus && aiStatus.summaryLibrary && aiStatus.summaryLibrary.models;
    return Array.isArray(models)
      && models.some((model) => model && model.fit && model.fit.status === 'runtime_checking');
  }

  // Parakeet status alone cannot tell a fresh profile from an upgrade: v0.4 used
  // Whisper, and Parakeet can be removed. Recordings or an installed add-on can.
  function hasExistingProfileData({ settings = null, aiStatus = null, recordingCount = 0 } = {}) {
    if (Number(recordingCount) > 0 || Boolean(settings && settings.hasRecordedBefore)) {
      return true;
    }
    const diarization = aiStatus && aiStatus.features && aiStatus.features.diarization;
    if (diarization && (diarization.status === 'ready' || diarization.setupComplete === true)) {
      return true;
    }
    const models = aiStatus && aiStatus.summaryLibrary && aiStatus.summaryLibrary.models;
    return Array.isArray(models) && models.some((model) => model && model.installed === true);
  }

  function evaluateOnboardingStartup({
    settings = null,
    parakeetStatus = null,
    qwenStatus = null,
    aiStatus = null,
    recordingCount = 0,
    currentVersion = ONBOARDING_VERSION,
    hasActiveDownload = false,
    activeTab = 'record',
  } = {}) {
    const normalized = settingsPreferencesHelpers && typeof settingsPreferencesHelpers.normalizeSettingsPreferences === 'function'
      ? settingsPreferencesHelpers.normalizeSettingsPreferences(settings || {})
      : {
        onboardingCompleted: Boolean(settings && settings.onboardingCompleted === true),
        onboardingVersion: Number.isInteger(settings && settings.onboardingVersion) && settings.onboardingVersion >= 0
          ? settings.onboardingVersion
          : 0,
      };

    const targetVersion = Number.isInteger(currentVersion) && currentVersion > 0
      ? currentVersion
      : ONBOARDING_VERSION;

    if (normalized.onboardingCompleted === true && normalized.onboardingVersion >= targetVersion) {
      return {
        action: 'none',
        shouldShow: false,
        shouldMarkComplete: false,
        version: targetVersion,
        reason: 'already-completed',
      };
    }

    const status = String((parakeetStatus && parakeetStatus.status) || '').trim().toLowerCase();
    const parakeetAlreadyInstalled = Boolean(
      parakeetStatus
      && typeof parakeetStatus === 'object'
      && (status === 'ready' || parakeetStatus.installed === true),
    );
    const qwenAlreadyInstalled = Boolean(
      qwenStatus
      && typeof qwenStatus === 'object'
      && (
        qwenStatus.ready === true
        || qwenStatus.installed === true
        || (Array.isArray(qwenStatus.models) && qwenStatus.models.some((m) => m && (m.ready === true || m.installed === true)))
      ),
    );

    // Upgrade rule: existing installs that already have a transcription engine
    // set up are silently marked complete and never see the first-launch wizard.
    if (parakeetAlreadyInstalled || qwenAlreadyInstalled) {
      return {
        action: 'mark-complete-silently',
        shouldShow: false,
        shouldMarkComplete: true,
        version: targetVersion,
        reason: parakeetAlreadyInstalled ? 'parakeet-already-installed' : 'qwen3-asr-already-installed',
      };
    }

    // Same rule for any other profile that has already been used.
    if (hasExistingProfileData({ settings, aiStatus, recordingCount })) {
      return {
        action: 'mark-complete-silently',
        shouldShow: false,
        shouldMarkComplete: true,
        version: targetVersion,
        reason: 'existing-profile',
      };
    }

    // Transient / unknown status: never falsely complete or nag on probe error.
    if (!parakeetStatus || typeof parakeetStatus !== 'object' || !status || status === 'unknown' || status === 'checking') {
      return {
        action: 'none',
        shouldShow: false,
        shouldMarkComplete: false,
        version: targetVersion,
        reason: 'status-unknown',
      };
    }

    // Never auto-open the wizard while a Parakeet or AI add-on download is already running.
    if (Boolean(hasActiveDownload) || ACTIVE_PARAKEET_STATES.has(status)) {
      return {
        action: 'none',
        shouldShow: false,
        shouldMarkComplete: false,
        version: targetVersion,
        reason: 'download-active',
      };
    }

    // Never interrupt when the user has already navigated away from the Record tab.
    const normalizedTab = String(activeTab || 'record').trim().toLowerCase();
    if (normalizedTab !== 'record') {
      return {
        action: 'none',
        shouldShow: false,
        shouldMarkComplete: false,
        version: targetVersion,
        reason: 'not-on-record-tab',
      };
    }

    return {
      action: 'show-wizard',
      shouldShow: true,
      shouldMarkComplete: false,
      version: targetVersion,
      reason: 'first-launch',
    };
  }

  // ==========================================================================
  // Dynamic Step Computation & Conditional CUDA Check
  // ==========================================================================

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

  function shouldShowOnboardingCudaStep({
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
  } = {}) {
    void arch;
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    if (normalizedPlatform !== 'win32' && normalizedPlatform !== 'linux') {
      return false;
    }

    const migration = detectLegacyCudaContext({
      platform: normalizedPlatform,
      isStoreBuild,
      gpuInfo,
      cudaInfo,
      systemCuda,
      parakeetStatus,
      parakeetCudaStatus,
      aiStatus,
    });
    if (migration && migration.visible) {
      return true;
    }

    const hasGpu = hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda });
    if (!hasGpu) {
      return false;
    }

    const computeCap = resolveComputeCapability({ gpuInfo, systemCuda });
    if (computeCap !== null && computeCap < 7.5) {
      return true;
    }

    if (normalizedPlatform === 'win32' && isStoreBuild === true) {
      if (!systemCuda || typeof systemCuda !== 'object') {
        return false;
      }
      const overall = String(systemCuda.overallStatus || '').trim().toLowerCase();
      if (overall === 'ready') {
        return false;
      }
      const backends = systemCuda.backends && typeof systemCuda.backends === 'object' ? systemCuda.backends : {};
      const anyNotReady = Boolean(
        (backends.parakeetGpu && backends.parakeetGpu.ready !== true)
        || (backends.llamaCpp && backends.llamaCpp.ready !== true)
        || (backends.speakrs && backends.speakrs.ready !== true),
      );
      return anyNotReady || (overall !== '' && overall !== 'cpu_only' && overall !== 'not_checked');
    }

    if (normalizedPlatform === 'win32') {
      const effectiveSystemCuda = systemCuda || (gpuInfo && gpuInfo.systemCuda) || null;
      const backends = effectiveSystemCuda && effectiveSystemCuda.backends ? effectiveSystemCuda.backends : {};
      if (
        (backends.parakeetGpu && backends.parakeetGpu.status === 'driver_too_old')
        || (backends.llamaCpp && backends.llamaCpp.status === 'driver_too_old')
        || (backends.speakrs && backends.speakrs.status === 'driver_too_old')
      ) {
        return true;
      }
      return false;
    }

    // Linux Direct with NVIDIA GPU
    const driverVersion = resolveDriverVersion({ gpuInfo, cudaInfo, systemCuda });
    if (isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER)) {
      return true;
    }
    if ((gpuInfo && gpuInfo.cuda13Supported === false) || (cudaInfo && cudaInfo.cuda13Supported === false)) {
      return true;
    }
    return Boolean(getLinuxSummaryGpuBlocker(aiStatus));
  }

  // Linux GPU checks return only the GPU name, so the Summaries & Chat gate is
  // what reports a driver or GPU that cannot run CUDA 13.
  function getLinuxSummaryGpuBlocker(aiStatus) {
    const availability = aiStatus && aiStatus.features && aiStatus.features.summary && aiStatus.features.summary.availability;
    if (!availability || availability.supported !== false || isSummaryDeviceCheckPending(aiStatus)) {
      return '';
    }
    const reason = String(availability.reason || '').trim();
    return /driver|cuda\s*13|turing|580/i.test(reason) ? reason : '';
  }

  function computeOnboardingSteps({
    mode = 'first-launch',
    platform = '',
    arch = '',
    isStoreBuild = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    parakeetStatus = null,
    parakeetCudaStatus = null,
    qwenStatus = null,
    aiStatus = null,
  } = {}) {
    const ids = [];

    if (shouldShowOnboardingCudaStep({
      platform,
      arch,
      isStoreBuild,
      hasNvidiaGpu,
      gpuInfo,
      cudaInfo,
      systemCuda,
      parakeetStatus,
      parakeetCudaStatus,
      aiStatus,
    })) {
      ids.push('cuda');
    }

    const parakeetReady = Boolean(parakeetStatus && parakeetStatus.status === 'ready');
    const qwenReady = Boolean(
      qwenStatus
      && (qwenStatus.ready === true || (Array.isArray(qwenStatus.models) && qwenStatus.models.some((m) => m && m.ready === true))),
    );
    if (!(mode === 'first-launch' && (parakeetReady || qwenReady))) {
      ids.push('transcription');
    }

    ids.push('settings', 'addons', 'finish');

    const totalSteps = ids.length;
    return ids.map((id, index) => ({
      ...STEP_CATALOG[id],
      index,
      stepNumber: index + 1,
      totalSteps,
    }));
  }

  function buildOnboardingStepAnnouncement(steps, currentIndex) {
    if (!Array.isArray(steps) || steps.length === 0) {
      return '';
    }
    const idx = Math.max(0, Math.min(steps.length - 1, Number(currentIndex) || 0));
    const step = steps[idx];
    return `Step ${idx + 1} of ${steps.length}: ${step.title}`;
  }

  function buildOnboardingStepperView(steps, index) {
    const list = Array.isArray(steps) ? steps : [];
    return {
      countText: `Step ${index + 1} of ${list.length}`,
      items: list.map((step, stepIndex) => ({
        label: step.shortLabel,
        isCurrent: stepIndex === index,
        isDone: stepIndex < index,
      })),
    };
  }

  // One filled button per step: Set up while an expanded engine drawer can run setup, otherwise Next.
  // Add-ons are optional, so their setup buttons never outrank Next.
  function isOnboardingSetupPrimary(stepId, transcriptionView, extra = null) {
    if (stepId !== 'transcription' || !transcriptionView) return false;
    if (extra && Object.prototype.hasOwnProperty.call(extra, 'expandedEngineId')) {
      const expanded = extra.expandedEngineId;
      if (!expanded) return false;
      if (expanded === 'qwen3-asr') {
        const qwenView = extra.qwenView || null;
        return Boolean(qwenView && qwenView.canSetup && !qwenView.setupDisabled);
      }
      return Boolean(transcriptionView.canSetup && !transcriptionView.setupDisabled);
    }
    return Boolean(transcriptionView.canSetup && !transcriptionView.setupDisabled);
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
        summary: 'GPU features in the Microsoft Store version use the NVIDIA driver, CUDA 13 Toolkit and cuDNN 9 for CUDA 13 installed on this PC. You can record now and set up CPU transcription in the next step.',
        components: storeVm && Array.isArray(storeVm.components) ? storeVm.components : [],
        guidanceTitle: (storeVm && storeVm.guidance && storeVm.guidance.title) || (isReady ? 'NVIDIA GPU and CUDA 13 ready' : 'Optional GPU setup'),
        guidanceBody: (storeVm && storeVm.guidance && storeVm.guidance.body)
          || (isReady
            ? 'The NVIDIA driver, CUDA 13 Toolkit and cuDNN 9 on this PC are ready for GPU features.'
            : 'To use GPU transcription or Summaries & Chat, install the missing NVIDIA components, then select Re-check system CUDA.'),
        links: (storeVm && storeVm.guidance && Array.isArray(storeVm.guidance.links)) ? storeVm.guidance.links : [],
        showRecheckButton: true,
        recheckDisabled: Boolean(isRechecking),
        recheckButtonLabel: isRechecking ? 'Re-checking…' : 'Re-check system CUDA',
        hasLegacyCuda12: Boolean(migration && migration.storeSystemCuda12Only),
        legacyCudaNote: migration && migration.storeSystemCuda12Only
          ? 'CUDA 12 Toolkit was detected. GPU transcription and Summaries & Chat require CUDA 13 Toolkit.'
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
        badgeText: 'CPU only',
        badgeTone: 'muted',
        summary: `${gpuName} is older than Turing (compute capability below 7.5). You can record now and set up CPU transcription in the next step.`,
        components: [
          { id: 'gpu', label: 'Detected GPU', value: gpuName, tone: 'muted' },
          ...(driverVersion ? [{ id: 'driver', label: 'NVIDIA Driver', value: driverVersion, tone: 'muted' }] : []),
        ],
        guidanceTitle: 'GPU older than Turing',
        guidanceBody: 'GPU transcription, Speaker Identification and Summaries & Chat require a Turing or newer NVIDIA GPU.',
        links: [],
        showRecheckButton: false,
        recheckDisabled: false,
        recheckButtonLabel: '',
        hasLegacyCuda12,
        legacyCudaNote: hasLegacyCuda12
          ? 'CUDA 12 files were also detected. You can remove them in Settings > AI Add-ons.'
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
        label: 'CUDA 12 files',
        value: 'Detected',
        tone: 'warning',
      });
    }

    let guidanceTitle = 'NVIDIA GPU detected';
    let guidanceBody = 'Speaker Identification uses the NVIDIA driver and does not need CUDA 13.';
    const links = [];

    if (driverTooOld) {
      const minDriver = normalizedPlatform === 'linux' ? LINUX_CUDA13_MIN_DRIVER : '580.00';
      const speakrsStillOk = normalizedPlatform === 'linux'
        && !isLinuxDriverBelow(driverVersion, LINUX_SPEAKRS_MIN_DRIVER);
      guidanceTitle = 'CUDA 13 needs a newer NVIDIA driver';
      guidanceBody = speakrsStillOk
        ? `Driver ${driverVersion} supports Speaker Identification. GPU transcription and Summaries & Chat require NVIDIA driver ${minDriver} or newer. To use them, update the driver and restart AvaNevis.`
        : `GPU transcription and Summaries & Chat require NVIDIA driver ${minDriver} or newer. To use them, update the driver and restart AvaNevis.`;
      links.push({ label: 'Download NVIDIA drivers', url: nvidiaDriverUrl });
    } else if (hasLegacyCuda12) {
      guidanceTitle = 'CUDA 12 files detected';
      guidanceBody = 'GPU transcription and Summaries & Chat now use CUDA 13. You can finish setup first and upgrade later.';
    }

    if (linuxGpuBlocker) {
      const legacyGuidance = hasLegacyCuda12 ? ` ${guidanceBody}` : '';
      guidanceTitle = 'CUDA 13 isn’t available on this GPU or driver';
      guidanceBody = `${linuxGpuBlocker} If the GPU is Turing or newer, update the NVIDIA driver to ${LINUX_CUDA13_MIN_DRIVER} or newer and restart AvaNevis.${legacyGuidance}`;
      links.push({ label: 'Download NVIDIA drivers', url: nvidiaDriverUrl });
    }

    return {
      isStoreBuild: false,
      gpuName,
      driverVersion,
      badgeText: driverTooOld ? 'Driver update needed' : (hasLegacyCuda12 ? 'CUDA 12 detected' : 'Check GPU'),
      badgeTone: 'warning',
      summary: 'GPU transcription and Summaries & Chat require CUDA 13. You can record now and set up CPU transcription in the next step.',
      components,
      guidanceTitle,
      guidanceBody,
      links,
      showRecheckButton: false,
      recheckDisabled: false,
      recheckButtonLabel: '',
      hasLegacyCuda12,
      legacyCudaNote: hasLegacyCuda12
        ? 'Upgrade or remove the CUDA 12 runtimes in Settings > AI Add-ons.'
        : '',
      showOpenSettingsLink: hasLegacyCuda12,
    };
  }

  // ==========================================================================
  // Step 2: Transcription (Parakeet v3) View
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

  function buildOnboardingTranscriptionStepView({
    parakeetStatus = null,
    platform = '',
    arch = '',
    isStoreBuild = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    aiStatus = null,
    selectedAdapterId = '',
    savedAdapterId = '',
    setupBlocked = false,
    operation = null,
    progress = null,
    error = '',
    cancelRequested = false,
    formatBytes = null,
  } = {}) {
    const fmt = resolveFormatBytes(formatBytes);
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    const normalizedArch = String(arch || '').trim().toLowerCase();
    const store = Boolean(isStoreBuild);
    const sourceStatus = parakeetStatus && typeof parakeetStatus === 'object' ? parakeetStatus : {};
    const rawStatus = String(sourceStatus.status || 'unknown').trim().toLowerCase();
    const phase = String((progress && progress.phase) || '').trim().toLowerCase();

    const isBusy = Boolean(
      operation === 'install'
      || operation === 'repair'
      || operation === 'validate'
      || ACTIVE_PARAKEET_STATES.has(phase)
      || ACTIVE_PARAKEET_STATES.has(rawStatus),
    );
    const isUnsupported = Boolean(
      rawStatus === 'unsupported'
      || (normalizedPlatform === 'darwin' && normalizedArch && normalizedArch !== 'arm64'),
    );
    const isReady = rawStatus === 'ready' && !isBusy;
    const needsRepair = ['repair-required', 'corrupt', 'device-unavailable'].includes(rawStatus);
    const isRepair = needsRepair && !isBusy;
    // An existing install keeps its own adapter here. Changing the device belongs to Settings.
    const hasInstall = rawStatus === 'ready' || needsRepair;

    const settingsView = transcriptionEngineHelpers && typeof transcriptionEngineHelpers.buildParakeetSettingsView === 'function'
      ? transcriptionEngineHelpers.buildParakeetSettingsView({
        status: sourceStatus,
        operation,
        progress,
        error,
        formatBytes: fmt,
        isStoreBuild: store,
        platform: normalizedPlatform,
        arch: normalizedArch,
        gpuInfo,
        cudaInfo,
        systemCuda,
      })
      : null;

    if (isUnsupported) {
      const msg = normalizedPlatform === 'darwin'
        ? 'Parakeet v3 requires Apple Silicon (arm64). This Mac can record audio but cannot transcribe it.'
        : (sourceStatus.message || 'Parakeet v3 transcription is not supported on this device.');
      return {
        state: 'unsupported',
        isUnsupported: true,
        isReady: false,
        isBusy: false,
        canSetup: false,
        canCancel: false,
        showVariantPicker: false,
        variants: [],
        selectedAdapterId: '',
        selectedDevice: '',
        variantTitle: 'Unavailable on this hardware',
        variantDetail: '',
        downloadBytes: null,
        downloadSummary: '',
        consentNote: '',
        gpuNote: '',
        unsupportedMessage: msg,
        statusBadge: 'Unsupported',
        statusTone: 'muted',
        setupButtonLabel: '',
        setupOperation: 'install',
        cancelButtonLabel: 'Cancel',
        errorText: String(error || '').trim(),
        progress: { visible: false, percent: null, indeterminate: false, text: '' },
      };
    }

    const positiveBytes = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null);
    const withFreeSpace = (summary, adapter) => {
      const requiredBytes = positiveBytes(adapter && adapter.requiredFreeBytes)
        ?? (adapter && adapter.adapterId === sourceStatus.adapterId ? positiveBytes(sourceStatus.requiredFreeBytes) : null);
      return requiredBytes ? `${summary}. Requires about ${fmt(requiredBytes)} free disk space.` : summary;
    };
    const statusBadge = isReady
      ? 'Ready'
      : (isBusy
        ? (settingsView ? settingsView.statusLabel : 'Setting up')
        : (rawStatus === 'device-unavailable' && settingsView
          ? settingsView.statusLabel
          : (isRepair ? 'Repair required' : 'Not set up')));
    const setupFields = {
      canSetup: !isReady && !isBusy && rawStatus !== 'unknown' && rawStatus !== 'checking',
      setupDisabled: Boolean(setupBlocked),
      statusBadge,
    };
    const blockedNote = setupBlocked && !isBusy && !isReady ? 'Wait for the CUDA 13 upgrade to finish.' : '';

    // The download starts only from this button, so the note names it.
    const localNote = 'Transcription runs on this device. No audio is uploaded.';
    const buildConsentNote = (download) => (isBusy ? localNote : `Select ${isRepair ? 'Repair' : 'Set up'} Parakeet to download ${download}. ${localNote}`);
    const describeVariant = (device) => {
      if (device === 'cuda') {
        return store
          ? 'Model weights only. Uses the CUDA 13 Toolkit and cuDNN 9 installed on this PC.'
          : 'Includes the Parakeet model and a separate CUDA 13 runtime.';
      }
      return store
        ? 'Model weights only. The CPU runtime is included with AvaNevis.'
        : 'Model download only. The CPU runtime is included with AvaNevis.';
    };

    const availableAdapters = Array.isArray(sourceStatus.availableAdapters) ? sourceStatus.availableAdapters : [];
    const cpuAdapter = availableAdapters.find((a) => a && a.device === 'cpu') || null;
    const cudaAdapter = availableAdapters.find((a) => a && a.device === 'cuda') || null;
    const metalAdapter = availableAdapters.find((a) => a && (a.device === 'metal' || a.device === 'mps')) || null;

    // macOS Apple Silicon (MLX Metal)
    if (normalizedPlatform === 'darwin') {
      const dlBytes = positiveBytes(metalAdapter && metalAdapter.downloadBytes) ?? positiveBytes(sourceStatus.downloadBytes);
      const sizeText = dlBytes ? fmt(dlBytes) : '';
      return {
        state: isBusy ? (phase || 'downloading') : rawStatus,
        isUnsupported: false,
        isReady,
        isBusy,
        ...setupFields,
        canCancel: isBusy && !cancelRequested,
        showVariantPicker: false,
        variants: [],
        selectedAdapterId: (metalAdapter && metalAdapter.adapterId) || sourceStatus.adapterId || '',
        selectedDevice: 'metal',
        variantTitle: 'Apple Silicon (MLX Metal)',
        variantDetail: 'Model download only. The Apple Silicon runtime is included with AvaNevis.',
        downloadBytes: dlBytes,
        downloadSummary: withFreeSpace(
          sizeText ? `Download size: ${sizeText}` : 'Model download',
          metalAdapter || sourceStatus,
        ),
        consentNote: blockedNote || buildConsentNote('the model'),
        gpuNote: '',
        unsupportedMessage: '',
        statusTone: isReady ? 'ready' : (isBusy ? 'active' : (isRepair ? 'warning' : 'muted')),
        setupButtonLabel: isRepair ? 'Repair Parakeet' : 'Set up Parakeet',
        setupOperation: isRepair ? 'repair' : 'install',
        cancelButtonLabel: cancelRequested ? 'Cancelling…' : 'Cancel',
        errorText: String(error || '').trim(),
        progress: {
          visible: isBusy,
          percent: settingsView ? settingsView.progressPercent : null,
          indeterminate: isBusy && (settingsView ? settingsView.progressPercent == null : true),
          text: settingsView ? settingsView.progressText : 'Downloading Parakeet v3…',
        },
      };
    }

    // Windows / Linux: CPU int8 default; CUDA 13 only via explicit opt-in when GPU gate passes
    const cudaEligible = isParakeetCudaEligible({
      platform: normalizedPlatform,
      arch: normalizedArch,
      isStoreBuild: store,
      gpuInfo,
      cudaInfo,
      systemCuda,
      aiStatus,
    });

    const bytesFor = (adapter) => positiveBytes(adapter && adapter.downloadBytes)
      ?? (adapter && adapter.device === sourceStatus.device ? positiveBytes(sourceStatus.downloadBytes) : null);
    const cpuBytes = bytesFor(cpuAdapter || { device: 'cpu' });
    const cudaBytes = bytesFor(cudaAdapter || { device: 'cuda' });

    const canOfferCudaOptIn = Boolean(cudaEligible && cpuAdapter && cudaAdapter);
    const statusAdapter = sourceStatus.adapterId || sourceStatus.device
      ? (availableAdapters.find((a) => a && (sourceStatus.adapterId ? a.adapterId === sourceStatus.adapterId : a.device === sourceStatus.device))
        || { adapterId: sourceStatus.adapterId || '', device: sourceStatus.device || 'cpu' })
      : null;
    // New installs: what the user picked here, else the device saved earlier, else CPU.
    const requestedAdapterId = String(selectedAdapterId || savedAdapterId || '').trim();
    const requestedCuda = canOfferCudaOptIn && requestedAdapterId === cudaAdapter.adapterId;
    const effectiveAdapter = (hasInstall && statusAdapter)
      || (requestedCuda ? cudaAdapter : (cpuAdapter || statusAdapter));
    const effectiveDevice = (effectiveAdapter && effectiveAdapter.device) || 'cpu';
    const chosenCuda = effectiveDevice === 'cuda';
    const effectiveAdapterId = (effectiveAdapter && effectiveAdapter.adapterId) || '';
    const effectiveBytes = chosenCuda ? cudaBytes : cpuBytes;

    const variants = canOfferCudaOptIn
      ? [
        {
          adapterId: cpuAdapter.adapterId,
          device: 'cpu',
          label: 'CPU (int8), default',
          badge: 'Default',
          downloadBytes: cpuBytes,
          sizeLabel: cpuBytes ? fmt(cpuBytes) : 'Model weights',
          detail: describeVariant('cpu'),
          selected: !chosenCuda,
        },
        {
          adapterId: cudaAdapter.adapterId,
          device: 'cuda',
          label: 'NVIDIA GPU (CUDA 13)',
          badge: 'Optional GPU',
          downloadBytes: cudaBytes,
          sizeLabel: cudaBytes ? fmt(cudaBytes) : 'GPU download',
          detail: describeVariant('cuda'),
          selected: chosenCuda,
        },
      ]
      : [];

    let gpuNote = '';
    const hasGpu = hasDetectedNvidiaGpu({ gpuInfo, systemCuda });
    const cpuAvailability = hasInstall ? '' : ' CPU transcription is available after downloading the Parakeet model.';
    if (hasGpu && !cudaEligible) {
      if (store) {
        gpuNote = `GPU transcription requires the CUDA 13 Toolkit and cuDNN 9 for CUDA 13 on this PC.${cpuAvailability}`;
      } else {
        const computeCap = resolveComputeCapability({ gpuInfo, systemCuda });
        if (computeCap !== null && computeCap < 7.5) {
          gpuNote = `GPU transcription requires a Turing or newer NVIDIA GPU.${cpuAvailability}`;
        } else {
          const minDriver = normalizedPlatform === 'linux' ? LINUX_CUDA13_MIN_DRIVER : '580.00';
          gpuNote = `GPU transcription requires NVIDIA driver ${minDriver} or newer for CUDA 13.${cpuAvailability}`;
        }
      }
    }

    const variantTitle = effectiveDevice === 'cuda'
      ? 'NVIDIA GPU (CUDA 13)'
      : 'CPU (int8)';
    const variantDetail = describeVariant(effectiveDevice);

    const sizeText = effectiveBytes ? fmt(effectiveBytes) : '';
    const downloadSummary = withFreeSpace(store
      ? (sizeText ? `Model weights only: ${sizeText}` : 'Model weights only')
      : (sizeText ? `Download size: ${sizeText}` : (effectiveDevice === 'cuda' ? 'Model and CUDA 13 runtime' : 'Model download')),
    effectiveAdapter);

    const consentNote = blockedNote || buildConsentNote(store
      ? 'the model weights'
      : (effectiveDevice === 'cuda' ? 'the model and CUDA 13 runtime' : 'the model'));

    return {
      state: isBusy ? (phase || 'downloading') : rawStatus,
      isUnsupported: false,
      isReady,
      isBusy,
      ...setupFields,
      canCancel: isBusy && !cancelRequested,
      showVariantPicker: canOfferCudaOptIn && !hasInstall,
      variants,
      selectedAdapterId: effectiveAdapterId,
      selectedDevice: effectiveDevice,
      variantTitle,
      variantDetail,
      downloadBytes: effectiveBytes,
      downloadSummary,
      consentNote,
      gpuNote,
      unsupportedMessage: '',
      statusTone: isReady ? 'ready' : (isBusy ? 'active' : (isRepair ? 'warning' : 'muted')),
      setupButtonLabel: isRepair ? 'Repair Parakeet' : 'Set up Parakeet',
      setupOperation: isRepair ? 'repair' : 'install',
      cancelButtonLabel: cancelRequested ? 'Cancelling…' : 'Cancel',
      errorText: String(error || '').trim(),
      progress: {
        visible: isBusy,
        percent: settingsView ? settingsView.progressPercent : null,
        indeterminate: isBusy && (settingsView ? settingsView.progressPercent == null : true),
        text: settingsView ? settingsView.progressText : 'Downloading Parakeet v3…',
      },
    };
  }

  // ==========================================================================
  // Step 2b: Transcription (Qwen3-ASR) View
  // ==========================================================================

  function buildOnboardingQwenStepView({
    qwenStatus = null,
    selectedModelId = '',
    savedModelId = '',
    operation = null,
    operationModelId = '',
    progress = null,
    error = '',
    cancelRequested = false,
    setupBlocked = false,
    formatBytes = null,
  } = {}) {
    const fmt = resolveFormatBytes(formatBytes);
    const settingsView = transcriptionEngineHelpers && typeof transcriptionEngineHelpers.buildQwen3AsrSettingsView === 'function'
      ? transcriptionEngineHelpers.buildQwen3AsrSettingsView({
        status: qwenStatus,
        activeEngine: 'qwen3-asr',
        activeModelId: savedModelId || selectedModelId || '',
        operation,
        operationModelId,
        progress,
        error,
        cancelRequested,
        actionBlocked: setupBlocked,
        formatBytes: fmt,
      })
      : null;

    const models = settingsView ? settingsView.models : [];
    const isUnsupported = settingsView ? !settingsView.supported : false;
    const isChecking = settingsView ? settingsView.checking : true;
    const isBusy = Boolean(
      operation === 'install'
      || operation === 'repair'
      || operation === 'validate'
      || models.some((m) => m.isBusy),
    );
    const anyReady = models.some((m) => m.ready);

    const pickModel = () => {
      if (isBusy && operationModelId) {
        const activeOpModel = models.find((m) => m.id === operationModelId);
        if (activeOpModel) return activeOpModel;
      }
      if (selectedModelId) {
        const chosen = models.find((m) => m.id === selectedModelId);
        if (chosen && !chosen.hardBlocked) return chosen;
      }
      if (savedModelId) {
        const saved = models.find((m) => m.id === savedModelId);
        if (saved && !saved.hardBlocked) return saved;
      }
      const recommended = models.find((m) => m.isRecommended && !m.hardBlocked);
      if (recommended) return recommended;
      const readyModel = models.find((m) => m.ready);
      if (readyModel) return readyModel;
      const firstAllowed = models.find((m) => !m.hardBlocked);
      return firstAllowed || models[0] || null;
    };

    const chosenModel = pickModel();
    const effectiveModelId = chosenModel ? chosenModel.id : 'qwen3-asr-0.6b';
    const effectiveShortLabel = chosenModel ? chosenModel.shortLabel : '0.6B';
    const selectedReady = Boolean(chosenModel && chosenModel.ready && !isBusy);
    const selectedRepair = Boolean(chosenModel && chosenModel.needsRepair && !isBusy);
    const selectedBlocked = Boolean(chosenModel && chosenModel.hardBlocked);

    const variants = models.map((model) => ({
      modelId: model.id,
      shortLabel: model.shortLabel,
      title: model.title,
      description: model.description,
      sizeLabel: model.sizeLabel,
      detail: `${model.sizeLabel} · ${model.description}`,
      fitStatus: model.fitStatus,
      fitBadge: model.fitBadge,
      fitBadgeTone: model.fitBadgeTone,
      fitNote: model.fitNote,
      hardBlocked: model.hardBlocked,
      ready: model.ready,
      installed: model.installed,
      selected: model.id === effectiveModelId,
      disabled: Boolean(isUnsupported || model.hardBlocked || isBusy || setupBlocked),
    }));

    const deviceLabel = settingsView ? settingsView.deviceLabel : 'CPU';
    const downloadSizeText = chosenModel ? chosenModel.sizeLabel : '~670 MB';
    const requiredFreeNote = chosenModel && chosenModel.requiredFreeBytes
      ? ` · ${fmt(chosenModel.requiredFreeBytes)} free required`
      : '';
    const downloadSummary = isUnsupported
      ? ''
      : (selectedReady
        ? 'Ready to transcribe on this device.'
        : `Download ${downloadSizeText} · Runs on ${deviceLabel}${requiredFreeNote}`);

    const fitNote = isUnsupported
      ? (settingsView.unsupportedMessage || 'Qwen3-ASR is not supported on this device.')
      : (chosenModel && chosenModel.fitNote ? chosenModel.fitNote : '');

    const canSetup = Boolean(!isUnsupported && !isChecking && !selectedReady && !isBusy && !selectedBlocked);
    const activeProgress = chosenModel && chosenModel.progress && chosenModel.progress.visible
      ? chosenModel.progress
      : (models.find((m) => m.progress && m.progress.visible)?.progress || {
        visible: isBusy,
        percent: null,
        indeterminate: isBusy,
        text: `Downloading Qwen3-ASR ${effectiveShortLabel}…`,
      });

    const statusBadge = anyReady && !isBusy
      ? 'Ready'
      : (isBusy ? 'Setting up' : (isUnsupported ? 'Unavailable' : (selectedRepair ? 'Repair required' : 'Not set up')));

    return {
      engine: 'qwen3-asr',
      isUnsupported,
      unsupportedMessage: isUnsupported ? (settingsView.unsupportedMessage || 'Qwen3-ASR is not supported on this device.') : '',
      isChecking,
      isReady: selectedReady,
      anyReady,
      isBusy,
      canSetup,
      setupDisabled: Boolean(setupBlocked || isChecking || selectedBlocked),
      canCancel: isBusy && !cancelRequested,
      selectedModelId: effectiveModelId,
      selectedShortLabel: effectiveShortLabel,
      variants,
      fitNote,
      downloadSummary,
      statusBadge,
      statusTone: anyReady && !isBusy ? 'ready' : (isBusy ? 'active' : (selectedRepair ? 'warning' : 'muted')),
      setupButtonLabel: selectedRepair ? 'Repair Qwen3-ASR' : 'Set up Qwen3-ASR',
      setupOperation: selectedRepair ? 'repair' : 'install',
      cancelButtonLabel: cancelRequested ? 'Cancelling…' : 'Cancel',
      errorText: String(error || '').trim(),
      progress: activeProgress,
    };
  }

  // ==========================================================================
  // Step 3: Preferred Settings (Audio & Capture) View
  // ==========================================================================

  function buildOnboardingSettingsStepView({
    devices = [],
    selectedMicId = '',
    defaultCaptureMode = 'mic-and-desktop',
    language = 'auto',
    activeEngine = 'parakeet',
  } = {}) {
    // Preserve opaque string device IDs (e.g. Linux pulse-source:...) — NEVER parseInt.
    const micOptions = Array.isArray(devices)
      ? devices
        .filter((d) => d && d.id != null && String(d.id) !== '')
        .map((d) => ({
          id: String(d.id),
          name: String(d.name || d.label || d.id),
          isDefault: Boolean(d.isDefault),
        }))
      : [];

    const normalizedMicId = selectedMicId != null ? String(selectedMicId) : '';
    const normalizedMode = settingsPreferencesHelpers && typeof settingsPreferencesHelpers.normalizeSettingsPreferences === 'function'
      ? settingsPreferencesHelpers.normalizeSettingsPreferences({ defaultCaptureMode }).defaultCaptureMode
      : (CAPTURE_MODE_OPTIONS.some((opt) => opt.value === defaultCaptureMode) ? defaultCaptureMode : 'mic-and-desktop');

    const normalizedEngine = transcriptionEngineHelpers && typeof transcriptionEngineHelpers.normalizeActiveEngine === 'function'
      ? transcriptionEngineHelpers.normalizeActiveEngine(activeEngine)
      : (activeEngine === 'qwen3-asr' ? 'qwen3-asr' : 'parakeet');

    const normalizedLanguage = transcriptionEngineHelpers && typeof transcriptionEngineHelpers.isSupportedTranscriptionLanguage === 'function'
      ? (transcriptionEngineHelpers.isSupportedTranscriptionLanguage(language, normalizedEngine) && String(language || '').trim()
        ? String(language).trim().toLowerCase()
        : 'auto')
      : (String(language || '').trim().toLowerCase() || 'auto');

    const languageNote = normalizedEngine === 'qwen3-asr'
      ? 'Choose the main spoken language or use Auto-detect for mixed-language audio.'
      : 'Parakeet detects the language automatically. This setting only labels new recordings.';

    return {
      micOptions,
      selectedMicId: normalizedMicId,
      captureModes: CAPTURE_MODE_OPTIONS,
      defaultCaptureMode: normalizedMode,
      language: normalizedLanguage,
      languageNote,
      canTestMic: normalizedMode !== 'desktop-only' && Boolean(normalizedMicId),
    };
  }

  // ==========================================================================
  // Step 4: Optional AI Add-ons & Inline Summaries Model Picker
  // ==========================================================================

  function selectOnboardingSummaryModel(modelOptions, { preferredModelId = '', defaultModelId = '' } = {}) {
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

  function buildSummaryModelOptions(summaryLibrary, { isStoreBuild = false, formatBytes = fallbackFormatBytes } = {}) {
    const models = summaryLibrary && Array.isArray(summaryLibrary.models) ? summaryLibrary.models : [];
    const store = Boolean(isStoreBuild);
    return models
      .filter((model) => model && typeof model === 'object' && model.modelId)
      .map((model) => {
        const ready = Boolean(model.installed && model.setupComplete && model.status === 'ready');
        const fit = model.fit && typeof model.fit === 'object' ? model.fit : null;
        const memoryBlocked = Boolean(fit && (fit.status === 'needs_more_memory' || fit.blocked === true));
        const storageBlocked = Boolean(model.storageFit && (model.storageFit.blocked === true || model.storageFit.ok === false));
        const disabled = !ready && (memoryBlocked || storageBlocked);

        const modelOnlyBytes = Number.isFinite(Number(model.modelDownloadBytes)) && Number(model.modelDownloadBytes) > 0
          ? Number(model.modelDownloadBytes)
          : (Number.isFinite(Number(model.downloadBytes)) && Number(model.downloadBytes) > 0
            ? Number(model.downloadBytes)
            : null);

        let downloadBytes = null;
        if (store) {
          downloadBytes = modelOnlyBytes
            ?? (Number.isFinite(Number(model.additionalDownloadBytes)) && Number(model.additionalDownloadBytes) > 0
              ? Number(model.additionalDownloadBytes)
              : null);
        } else if (Number.isFinite(Number(model.additionalDownloadBytes)) && Number(model.additionalDownloadBytes) > 0) {
          downloadBytes = Number(model.additionalDownloadBytes);
        } else {
          const sum = (Number(model.modelDownloadBytes) || 0) + (Number(model.runtimeDownloadBytes) || 0);
          downloadBytes = sum > 0 ? sum : modelOnlyBytes;
        }

        let fitLabel = (fit && fit.label) || '';
        if (!fitLabel && fit && fit.status) {
          if (fit.status === 'fits') fitLabel = 'Fits on this device';
          else if (fit.status === 'likely_fits') fitLabel = 'Likely fits';
          else if (fit.status === 'tight') fitLabel = 'Tight memory';
          else if (fit.status === 'needs_more_memory') fitLabel = 'Needs more memory';
        }

        let disabledReason = '';
        if (disabled) {
          if (memoryBlocked) {
            disabledReason = (fit && fit.reason) || 'This model needs more GPU or unified memory than this device has.';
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
          downloadBytes,
          requiredFreeBytes: Number((model.storageFit && model.storageFit.requiredBytes) ?? model.peakFreeBytes) || null,
          sizeLabel: ready ? 'Installed' : (downloadBytes ? formatBytes(downloadBytes) : ''),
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

    // ---- Speaker ID (Speakrs) ----
    const diarizationReady = Boolean(diarization && (diarization.status === 'ready' || diarization.setupComplete));
    const diarizationBusy = Boolean(
      (diarizationProgress && diarizationProgress.active && !diarizationProgress.terminal)
      || (diarization && (diarization.status === 'downloading' || diarization.status === 'validating')),
    );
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

    let diarizationRequirement = '';
    if (!speakrsEligible) {
      if (cliMissing) {
        diarizationRequirement = diarization.cliMissingMessage || diarization.error || 'Speaker Identification components are missing. Reinstall AvaNevis to restore them.';
      } else if (diarization && diarization.availability && diarization.availability.supported === false && diarization.availability.reason) {
        diarizationRequirement = String(diarization.availability.reason).trim();
      } else if (normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_SPEAKRS_MIN_DRIVER)) {
        diarizationRequirement = `Speaker Identification on Linux requires an NVIDIA GPU (Turing or newer) and driver ${LINUX_SPEAKRS_MIN_DRIVER} or newer. No CUDA Toolkit install is required.`;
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
        diarizationRequirement = (g && g.message) || 'Requires Apple Silicon or a supported NVIDIA GPU (Turing or newer).';
      } else {
        diarizationRequirement = 'Requires Apple Silicon or a supported NVIDIA GPU (Turing or newer).';
      }
    }

    const diarizationSizeLabel = historyDetailHelpers && typeof historyDetailHelpers.getDiarizationDownloadSizeLabel === 'function'
      ? historyDetailHelpers.getDiarizationDownloadSizeLabel(diarization, { platform: normalizedPlatform })
      : '';
    const diarizationDownloadNote = store
      ? `Model weights only${diarizationSizeLabel ? `: ${diarizationSizeLabel}` : ''}. Runs on this device. No account or token is required.`
      : `${diarizationSizeLabel ? `Download size: ${diarizationSizeLabel}. ` : ''}Runs on this device. No account or token is required.`;

    // ---- Summaries & Chat ----
    const summaryBusy = Boolean(
      (summaryProgress && summaryProgress.active && !summaryProgress.terminal)
      || (summary && (summary.status === 'downloading' || summary.status === 'validating')),
    );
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

    const modelOptions = buildSummaryModelOptions(summaryLibrary, { isStoreBuild: store, formatBytes: fmt });
    const readyModels = modelOptions.filter((m) => m.ready);
    const summaryReady = Boolean(
      readyModels.length > 0
      || (summary && summary.status === 'ready' && summary.setupComplete),
    );
    const installedModelName = readyModels.length > 0
      ? ((summaryLibrary && summaryLibrary.defaultModelId && readyModels.find((m) => m.modelId === summaryLibrary.defaultModelId)?.modelName) || readyModels[0].modelName)
      : ((summary && summary.modelName) || '');

    const selectedModel = selectOnboardingSummaryModel(modelOptions, {
      preferredModelId: selectedSummaryModelId,
      defaultModelId: summaryLibrary && summaryLibrary.defaultModelId ? summaryLibrary.defaultModelId : '',
    });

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

    let summaryRequirement = '';
    if (!summaryEligible) {
      if (summary && summary.availability && summary.availability.supported === false && summary.availability.reason) {
        summaryRequirement = String(summary.availability.reason).trim();
      } else if (normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER)) {
        summaryRequirement = `Summaries & Chat on Linux requires an NVIDIA GPU (Turing or newer) and driver ${LINUX_CUDA13_MIN_DRIVER} or newer for CUDA 13.`;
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
        summaryRequirement = (g && g.message) || 'Requires Apple Silicon or a supported NVIDIA GPU with CUDA 13.';
      } else {
        summaryRequirement = 'Requires Apple Silicon or a supported NVIDIA GPU with CUDA 13.';
      }
    } else if (memoryInsufficient) {
      const firstReason = modelOptions.find((m) => m.disabledReason)?.disabledReason || '';
      summaryRequirement = firstReason || 'This device does not have enough GPU or unified memory for local Summaries & Chat models.';
    } else if (storageInsufficient) {
      const firstReason = modelOptions.find((m) => m.disabledReason)?.disabledReason || '';
      summaryRequirement = firstReason || 'Not enough free disk space for local Summaries & Chat models.';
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

    const summarySizeLabel = selectedModel && selectedModel.downloadBytes
      ? fmt(selectedModel.downloadBytes)
      : (summary && summary.storage && Number(summary.storage.estimatedDownloadBytes) > 0
        ? fmt(summary.storage.estimatedDownloadBytes)
        : '');

    const summaryFreeSpaceNote = selectedModel && selectedModel.requiredFreeBytes
      ? ` Requires about ${fmt(selectedModel.requiredFreeBytes)} free disk space.`
      : '';
    const summaryDownloadNote = `${store ? 'Model weights only' : 'Download size'}${summarySizeLabel ? `: ${summarySizeLabel}` : (store ? '' : ' is not known yet')}.${summaryFreeSpaceNote} Runs on this device.`;

    const anyAddonBusy = diarizationBusy || summaryBusy;

    return {
      anyAddonBusy,
      diarization: {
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
        downloadSizeLabel: diarizationSizeLabel,
        downloadNote: diarizationDownloadNote,
        requirementText: diarizationRequirement,
        progress: {
          visible: diarizationBusy,
          percent: diarizationProgress && Number.isFinite(diarizationProgress.percent) ? Math.round(diarizationProgress.percent) : null,
          text: (diarizationProgress && diarizationProgress.message) || 'Setting up Speaker Identification…',
        },
        errorText: Boolean(diarizationProgress && diarizationProgress.error && diarizationProgress.message)
          ? String(diarizationProgress.message)
          : '',
      },
      summary: {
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
        // A running download may be for another model, for example after the wizard was reopened.
        selectedModelName: (summaryBusy
          ? modelOptions.find((m) => m.modelId === String((summaryProgress && summaryProgress.modelId) || ''))
          : selectedModel)?.modelName || '',
        selectedModelReady: selectedIsReady,
        showSetupButton: showSummarySetupButton,
        setupDisabled: Boolean(diarizationBusy),
        showCancelButton: summaryBusy,
        cancelDisabled: summaryCancelling,
        buttonLabel: selectedModel ? `Download ${selectedModel.modelName}` : 'Set up Summaries & Chat',
        cancelButtonLabel: summaryCancelling ? 'Cancelling…' : 'Cancel',
        statusBadge: summaryReady ? 'Ready' : (summaryBusy ? 'Setting up' : (summaryEligible && !memoryInsufficient && !storageInsufficient ? 'Optional' : 'Unavailable')),
        statusTone: summaryReady ? 'ready' : (summaryBusy ? 'active' : 'muted'),
        downloadSizeLabel: summarySizeLabel,
        downloadNote: summaryDownloadNote,
        requirementText: summaryRequirement,
        progress: {
          visible: summaryBusy,
          percent: summaryProgress && Number.isFinite(summaryProgress.percent) ? Math.round(summaryProgress.percent) : null,
          text: (summaryProgress && summaryProgress.message) || 'Setting up Summaries & Chat…',
        },
        errorText: Boolean(summaryProgress && summaryProgress.error && summaryProgress.message)
          ? String(summaryProgress.message)
          : '',
      },
    };
  }

  // ==========================================================================
  // Step 5: Finish Summary View
  // ==========================================================================

  const FINISH_ACTIVE_STATUS = Object.freeze({
    status: 'Setting up',
    detail: 'Available after setup finishes.',
    tone: 'active',
  });

  function buildFinishTranscriptionStatus(view, engineName = 'Parakeet') {
    if (view.isBusy) return FINISH_ACTIVE_STATUS;
    if (view.isReady) {
      return { status: view.statusBadge, detail: 'New recordings are transcribed on this device.', tone: 'ready' };
    }
    if (view.isUnsupported) {
      return { status: view.statusBadge, detail: view.unsupportedMessage, tone: 'muted' };
    }
    if (view.setupOperation === 'repair') {
      return {
        status: view.statusBadge,
        detail: view.state === 'device-unavailable'
          ? `Open Settings > Transcription to check the device or repair ${engineName}. You can still record audio.`
          : `Repair ${engineName} in Settings > Transcription. You can still record audio.`,
        tone: 'warning',
      };
    }
    if (view.errorText) {
      return { status: 'Setup failed', detail: `Set up ${engineName} again in Settings > Transcription. You can still record audio.`, tone: 'warning' };
    }
    if (!view.canSetup) {
      return { status: 'Not checked', detail: `Check ${engineName} in Settings > Transcription. You can still record audio.`, tone: 'muted' };
    }
    return { status: view.statusBadge, detail: `You can record now and set up ${engineName} later in Settings > Transcription.`, tone: 'muted' };
  }

  function buildFinishAddonStatus(view, readyDetail) {
    if (view.isBusy) return FINISH_ACTIVE_STATUS;
    if (view.isReady) return { status: view.statusBadge, detail: readyDetail, tone: 'ready' };
    if (view.errorText) return { status: 'Setup failed', detail: 'Try again in Settings > AI Add-ons.', tone: 'warning' };
    if (view.requirementText) return { status: view.statusBadge, detail: view.requirementText, tone: 'muted' };
    return { status: view.statusBadge, detail: 'You can set this up later in Settings > AI Add-ons.', tone: 'muted' };
  }

  // Takes the views of the earlier steps, so a setup state cannot read differently here.
  function buildOnboardingFinishStepView({
    transcriptionView = null,
    qwenView = null,
    selectedEngine = 'parakeet',
    addonsView = null,
    selectedMicName = '',
    defaultCaptureMode = 'mic-and-desktop',
    language = 'auto',
  } = {}) {
    const transcription = transcriptionView || buildOnboardingTranscriptionStepView();
    const addons = addonsView || buildOnboardingAddonsStepView();
    const isQwenSelected = selectedEngine === 'qwen3-asr' && Boolean(qwenView);
    const transcriptionItem = isQwenSelected
      ? {
        id: 'transcription',
        label: `Transcription (Qwen3-ASR ${qwenView.selectedShortLabel || '0.6B'})`,
        ...buildFinishTranscriptionStatus(qwenView, 'Qwen3-ASR'),
      }
      : {
        id: 'transcription',
        label: 'Transcription (Parakeet v3)',
        ...buildFinishTranscriptionStatus(transcription, 'Parakeet'),
      };
    const diarizationItem = {
      id: 'diarization',
      label: 'Speaker Identification',
      ...buildFinishAddonStatus(addons.diarization, 'New transcripts include speaker labels.'),
    };
    const summaryItem = {
      id: 'summary',
      label: 'Summaries & Chat',
      ...buildFinishAddonStatus(addons.summary, addons.summary.installedModelName
        ? `Uses ${addons.summary.installedModelName} on this device.`
        : 'Summaries and Chat run on this device.'),
    };

    const modeOption = CAPTURE_MODE_OPTIONS.find((opt) => opt.value === defaultCaptureMode) || CAPTURE_MODE_OPTIONS[0];
    const langLabel = transcriptionEngineHelpers && typeof transcriptionEngineHelpers.getTranscriptionLanguageLabel === 'function'
      ? transcriptionEngineHelpers.getTranscriptionLanguageLabel(language)
      : (language === 'auto' || !language ? 'Auto-detect' : String(language));
    const micText = String(selectedMicName || '').trim() || 'System default microphone';

    const audioItem = {
      id: 'audio',
      label: 'Audio & capture',
      status: 'Configured',
      detail: `${micText} · ${modeOption.label} · ${langLabel}`,
      tone: 'ready',
    };

    const hasBackgroundDownloads = Boolean(transcription.isBusy || (qwenView && qwenView.isBusy) || addons.anyAddonBusy);
    return {
      items: [transcriptionItem, diarizationItem, summaryItem, audioItem],
      hasBackgroundDownloads,
      backgroundDownloadsNote: hasBackgroundDownloads
        ? 'Downloads continue in the background. View progress in Downloads.'
        : '',
      finishButtonLabel: 'Start using AvaNevis',
    };
  }

  // ==========================================================================
  // Accessibility: Focus Trap Helper
  // ==========================================================================

  function resolveOnboardingFocusTrapAction({
    key = '',
    shiftKey = false,
    activeIndex = -1,
    focusableCount = 0,
  } = {}) {
    if (key === 'Escape') {
      return { action: 'skip' };
    }
    if (key !== 'Tab' || focusableCount <= 0) {
      return { action: 'none' };
    }
    if (activeIndex < 0 || activeIndex >= focusableCount) {
      return { action: 'focus', targetIndex: shiftKey ? focusableCount - 1 : 0 };
    }
    if (!shiftKey && activeIndex === focusableCount - 1) {
      return { action: 'focus', targetIndex: 0 };
    }
    if (shiftKey && activeIndex === 0) {
      return { action: 'focus', targetIndex: focusableCount - 1 };
    }
    return { action: 'none' };
  }

  return {
    ONBOARDING_VERSION,
    ONBOARDING_STEP_IDS,
    evaluateOnboardingStartup,
    isSummaryDeviceCheckPending,
    buildOnboardingCompletionPatch,
    shouldShowOnboardingCudaStep,
    computeOnboardingSteps,
    buildOnboardingStepAnnouncement,
    buildOnboardingStepperView,
    isOnboardingSetupPrimary,
    buildOnboardingCudaStepView,
    buildOnboardingTranscriptionStepView,
    buildOnboardingQwenStepView,
    buildOnboardingSettingsStepView,
    buildOnboardingAddonsStepView,
    buildOnboardingFinishStepView,
    selectOnboardingSummaryModel,
    resolveOnboardingFocusTrapAction,
  };
}));
