(function initRecordBannerHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./history-detail-helpers'),
      () => require('./gpu-status-helpers'),
    );
    return;
  }

  root.recordBannerHelpers = factory(
    root.historyDetailHelpers,
    () => root.gpuStatusHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRecordBannerHelpers(historyDetailHelpers, gpuStatusHelpersOrGetter) {
  'use strict';

  const DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY = 'avanevis-diarization-setup-prompt-dismissed';
  const SUPPORTED_HOST_PLATFORMS = new Set(['win32', 'linux', 'darwin']);
  const ACTIVE_PARAKEET_STATES = new Set([
    'checking-device',
    'downloading',
    'verifying',
    'waiting-for-validation',
    'validating',
  ]);

  function resolveGpuStatusHelpers() {
    return typeof gpuStatusHelpersOrGetter === 'function'
      ? gpuStatusHelpersOrGetter()
      : gpuStatusHelpersOrGetter;
  }

  function readDiarizationSetupPromptDismissed(storage) {
    if (!storage || typeof storage.getItem !== 'function') {
      return false;
    }
    try {
      return storage.getItem(DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY) === '1';
    } catch (_error) {
      return false;
    }
  }

  function writeDiarizationSetupPromptDismissed(dismissed, storage) {
    if (!storage) {
      return false;
    }
    try {
      if (dismissed) {
        if (typeof storage.setItem === 'function') {
          storage.setItem(DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY, '1');
        }
      } else if (typeof storage.removeItem === 'function') {
        storage.removeItem(DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY);
      } else if (typeof storage.setItem === 'function') {
        storage.setItem(DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY, '0');
      }
      return true;
    } catch (_error) {
      return false;
    }
  }

  function isParakeetStatusKnown(parakeetStatus) {
    return Boolean(
      parakeetStatus
      && typeof parakeetStatus === 'object'
      && typeof parakeetStatus.status === 'string'
      && parakeetStatus.status.trim() !== ''
      && parakeetStatus.status !== 'unknown',
    );
  }

  function isParakeetReady(parakeetStatus) {
    return Boolean(parakeetStatus && parakeetStatus.status === 'ready');
  }

  function isParakeetHardwareEligible({
    parakeetStatus = null,
    platform = '',
    arch = '',
  } = {}) {
    if (parakeetStatus && parakeetStatus.status === 'unsupported') {
      return false;
    }
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    const normalizedArch = String(arch || '').trim().toLowerCase();
    if (normalizedPlatform && !SUPPORTED_HOST_PLATFORMS.has(normalizedPlatform)) {
      return false;
    }
    if (normalizedPlatform === 'darwin' && normalizedArch && normalizedArch !== 'arm64') {
      return false;
    }
    return true;
  }

  function isSpeakerIdHardwareEligible({
    diarization = null,
    platform = '',
    arch = '',
    isStoreBuild = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
  } = {}) {
    if (diarization && diarization.status === 'unsupported') {
      return false;
    }
    if (diarization && diarization.availability && diarization.availability.supported === false) {
      return false;
    }
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    const normalizedArch = String(arch || '').trim().toLowerCase();
    if (!normalizedPlatform) {
      return Boolean(diarization && diarization.availability && diarization.availability.supported === true);
    }
    if (normalizedPlatform === 'darwin') {
      if (normalizedArch) {
        return normalizedArch === 'arm64';
      }
      const accel = diarization && diarization.availability && diarization.availability.acceleration;
      if (accel === 'mps' || accel === 'coreml' || accel === 'metal') {
        return true;
      }
      if (accel === 'unsupported') {
        return false;
      }
      return Boolean(diarization && diarization.availability && diarization.availability.supported === true);
    }
    const gpuStatus = resolveGpuStatusHelpers();
    if (!gpuStatus || typeof gpuStatus.buildBackendGpuGuidance !== 'function') {
      return Boolean(hasNvidiaGpu);
    }
    const effectiveGpuInfo = gpuInfo || { hasGPU: Boolean(hasNvidiaGpu) };
    const guidance = gpuStatus.buildBackendGpuGuidance({
      backend: 'speakrs',
      platform: normalizedPlatform,
      arch: normalizedArch,
      isStoreBuild: Boolean(isStoreBuild),
      gpuInfo: effectiveGpuInfo,
      cudaInfo,
      systemCuda,
      availability: diarization && diarization.availability ? diarization.availability : null,
    });
    if (!guidance) {
      return Boolean(hasNvidiaGpu);
    }
    return !guidance.missingComponent;
  }

  function buildParakeetSetupBanner(parakeetStatus, { parakeetSetupBusy = false } = {}) {
    const status = String((parakeetStatus && parakeetStatus.status) || '').trim();
    if (parakeetSetupBusy || ACTIVE_PARAKEET_STATES.has(status)) {
      return {
        banner: 'parakeet',
        feature: 'parakeet',
        priority: 1,
        dismissible: false,
        isError: false,
        action: 'setup',
        focusRepair: false,
        title: 'Setting up Parakeet v3…',
        message: 'Parakeet v3 setup is in progress. New recordings can be transcribed once setup finishes.',
        buttonLabel: 'View progress',
      };
    }
    if (status === 'repair-required' || status === 'corrupt') {
      return {
        banner: 'parakeet',
        feature: 'parakeet',
        priority: 1,
        dismissible: false,
        isError: true,
        action: 'repair',
        focusRepair: true,
        title: 'Repair Parakeet v3 transcription',
        message: 'Parakeet v3 files need repair before new recordings can be transcribed. Open Settings > Transcription to run Repair.',
        buttonLabel: 'Repair Parakeet',
      };
    }
    if (status === 'device-unavailable') {
      const detail = typeof parakeetStatus.message === 'string' && parakeetStatus.message.trim()
        ? parakeetStatus.message.trim()
        : 'The selected Parakeet v3 acceleration device is unavailable. Open Settings > Transcription to review your setup or switch to CPU.';
      return {
        banner: 'parakeet',
        feature: 'parakeet',
        priority: 1,
        dismissible: false,
        isError: true,
        action: 'setup',
        focusRepair: false,
        title: 'Parakeet v3 device unavailable',
        message: detail,
        buttonLabel: 'Open Transcription settings',
      };
    }
    if (status === 'error') {
      const detail = typeof parakeetStatus.message === 'string' && parakeetStatus.message.trim()
        ? parakeetStatus.message.trim()
        : 'Parakeet v3 is not ready yet. Open Settings > Transcription to review or retry setup.';
      return {
        banner: 'parakeet',
        feature: 'parakeet',
        priority: 1,
        dismissible: false,
        isError: true,
        action: 'setup',
        focusRepair: false,
        title: 'Parakeet v3 setup needs attention',
        message: detail,
        buttonLabel: 'Open Transcription settings',
      };
    }
    return {
      banner: 'parakeet',
      feature: 'parakeet',
      priority: 1,
      dismissible: false,
      isError: false,
      action: 'setup',
      focusRepair: false,
      title: 'Set up Parakeet v3 to transcribe recordings',
      message: 'Download the local Parakeet v3 model in Settings > Transcription to transcribe recordings on this device. You can still record audio only right now.',
      buttonLabel: 'Set up Parakeet',
    };
  }

  function buildSpeakerIdBanner({
    diarization,
    platform,
    isStoreBuild,
    diarizationProgressActive,
    diarizationProgressError,
    diarizationDismissed,
  }) {
    if (!diarization || diarization.status === 'ready' || diarization.setupComplete) {
      return null;
    }
    const isDownloadingOrValidating = Boolean(
      diarizationProgressActive && (diarization.status === 'downloading' || diarization.status === 'validating'),
    );
    const isEligibleStatus = isDownloadingOrValidating
      || diarization.status === 'notConfigured'
      || diarization.status === 'error';
    if (!isEligibleStatus) {
      return null;
    }

    const hasLocalState = Boolean(
      historyDetailHelpers
      && typeof historyDetailHelpers.hasDiarizationLocalState === 'function'
      && historyDetailHelpers.hasDiarizationLocalState(diarization),
    );
    const isBrokenInstall = Boolean(
      (diarization.status === 'error' && hasLocalState)
      || diarizationProgressError,
    );
    if (diarizationDismissed && !isDownloadingOrValidating && !isBrokenInstall) {
      return null;
    }

    const missingCliMessage = diarization.cliPresent === false
      && (diarization.cliMissingMessage || diarization.error);
    let message = missingCliMessage || '';
    if (!message) {
      if (diarization.status === 'error' && historyDetailHelpers && typeof historyDetailHelpers.getDiarizationSetupMessage === 'function') {
        message = historyDetailHelpers.getDiarizationSetupMessage(diarization, { platform, isStoreBuild });
      } else {
        const acceleration = diarization.availability && diarization.availability.acceleration;
        const sizeLabel = historyDetailHelpers && typeof historyDetailHelpers.getDiarizationDownloadSizeLabel === 'function'
          ? historyDetailHelpers.getDiarizationDownloadSizeLabel(diarization, { platform })
          : '';
        const hasHardwareHint = Boolean(platform || acceleration);
        const requirement = hasHardwareHint && historyDetailHelpers && typeof historyDetailHelpers.getDiarizationHardwareRequirement === 'function'
          ? historyDetailHelpers.getDiarizationHardwareRequirement({ platform, acceleration, isStoreBuild })
          : '';
        const details = [sizeLabel, requirement].filter(Boolean);
        const detailSummary = details.join(' · ');
        const detailSentence = detailSummary
          ? ` ${detailSummary[0].toUpperCase()}${detailSummary.slice(1)}.`
          : '';
        message = `Download Speakrs once to label speakers in new transcripts.${detailSentence}`;
      }
    }

    return {
      banner: 'diarization',
      feature: 'diarization',
      engine: 'speakrs',
      priority: 2,
      title: 'Label speakers automatically',
      message,
      dismissible: !isDownloadingOrValidating && !isBrokenInstall,
      isError: Boolean(diarization.status === 'error' || diarizationProgressError),
    };
  }

  function selectRecordSetupBanner({
    parakeetStatus = null,
    aiStatus = null,
    platform = '',
    arch = '',
    isStoreBuild = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    diarizationProgressActive = false,
    diarizationProgressError = false,
    diarizationDismissed = false,
    summaryDismissed = false,
    parakeetSetupBusy = false,
  } = {}) {
    // Wait until Parakeet status is known before showing any setup banner so
    // Speaker ID / Summaries never flash ahead of Priority 1 on cold start.
    if (!isParakeetStatusKnown(parakeetStatus)) {
      return null;
    }

    // Priority 1: Parakeet setup (non-dismissible until installed).
    if (!isParakeetReady(parakeetStatus)) {
      if (!isParakeetHardwareEligible({ parakeetStatus, platform, arch })) {
        return null;
      }
      return buildParakeetSetupBanner(parakeetStatus, { parakeetSetupBusy });
    }

    const diarization = aiStatus && aiStatus.features ? aiStatus.features.diarization : null;
    const summary = aiStatus && aiStatus.features ? aiStatus.features.summary : null;
    const summaryLibrary = aiStatus && aiStatus.summaryLibrary ? aiStatus.summaryLibrary : null;

    // Priority 2: Speaker ID (Speakrs) — only once Parakeet is ready & hardware-eligible; dismissible.
    if (
      diarization
      && isSpeakerIdHardwareEligible({
        diarization,
        platform,
        arch,
        isStoreBuild,
        hasNvidiaGpu,
        gpuInfo,
        cudaInfo,
        systemCuda,
      })
    ) {
      const speakerBanner = buildSpeakerIdBanner({
        diarization,
        platform,
        isStoreBuild,
        diarizationProgressActive,
        diarizationProgressError,
        diarizationDismissed,
      });
      if (speakerBanner) {
        return speakerBanner;
      }
    }

    // Priority 3: Summaries & Chat — only once Parakeet is ready & hardware-eligible; dismissible.
    if (
      summary
      && historyDetailHelpers
      && typeof historyDetailHelpers.shouldShowSummarySetupPrompt === 'function'
      && historyDetailHelpers.shouldShowSummarySetupPrompt({
        summary,
        summaryLibrary,
        platform,
        arch,
        isStoreBuild,
        hasNvidiaGpu,
        gpuInfo,
        cudaInfo,
        systemCuda,
        dismissed: Boolean(summaryDismissed),
      })
    ) {
      const isBrokenInstall = typeof historyDetailHelpers.hasSummaryBrokenInstall === 'function'
        && historyDetailHelpers.hasSummaryBrokenInstall({ summary, summaryLibrary });
      return {
        banner: 'summary',
        feature: 'summary',
        priority: 3,
        title: isBrokenInstall ? 'Repair Summaries & Chat' : 'Summarize recordings & use Chat',
        message: isBrokenInstall && typeof historyDetailHelpers.getSummarySetupMessage === 'function'
          ? historyDetailHelpers.getSummarySetupMessage(summary, { platform, isStoreBuild })
          : 'Set up the local summary model to generate summaries on demand and ask questions in Chat.',
        dismissible: !isBrokenInstall,
        isError: Boolean(isBrokenInstall),
      };
    }

    return null;
  }

  function shouldShowPreRecordParakeetPrompt(parakeetStatus) {
    if (!isParakeetStatusKnown(parakeetStatus)) {
      return false;
    }
    return !isParakeetReady(parakeetStatus);
  }

  // Start waits this long for an unknown Parakeet status, then records without it.
  const PRE_RECORD_STATUS_TIMEOUT_MS = 3000;

  /** The status, or null when it did not arrive in time. A slow check never blocks recording. */
  async function readPreRecordParakeetStatus(readStatus, timeoutMs = PRE_RECORD_STATUS_TIMEOUT_MS) {
    let timer = null;
    try {
      const status = await Promise.race([
        readStatus(),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
      ]);
      return status && typeof status.status === 'string' ? status : null;
    } catch (_error) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function buildPreRecordParakeetPrompt(parakeetStatus, { isStoreBuild = false } = {}) {
    void isStoreBuild;
    const status = String((parakeetStatus && parakeetStatus.status) || 'not-installed').trim();
    if (status === 'unsupported') {
      return {
        title: 'Transcription is unavailable on this device',
        description: 'Parakeet v3 transcription is not supported on this hardware. Your audio will still be saved locally in History.',
        setupLabel: 'Set up Parakeet',
        recordAudioOnlyLabel: 'Record audio only',
        showSetupAction: false,
        focusRepair: false,
      };
    }
    if (status === 'repair-required' || status === 'corrupt') {
      return {
        title: 'Parakeet v3 needs repair',
        description: 'Audio will be saved locally and can be transcribed from History once Parakeet v3 is repaired in Settings. Nothing will download automatically.',
        setupLabel: 'Set up Parakeet',
        recordAudioOnlyLabel: 'Record audio only',
        showSetupAction: true,
        focusRepair: true,
      };
    }
    if (ACTIVE_PARAKEET_STATES.has(status)) {
      return {
        title: 'Parakeet v3 is still setting up',
        description: 'Audio will be saved locally and can be transcribed from History once Parakeet v3 finishes setting up.',
        setupLabel: 'Set up Parakeet',
        recordAudioOnlyLabel: 'Record audio only',
        showSetupAction: true,
        focusRepair: false,
      };
    }
    if (status === 'device-unavailable') {
      return {
        title: 'Parakeet v3 device is unavailable',
        description: 'Audio will be saved locally and can be transcribed from History after you review your Parakeet v3 device setting in Settings. Nothing will download automatically.',
        setupLabel: 'Set up Parakeet',
        recordAudioOnlyLabel: 'Record audio only',
        showSetupAction: true,
        focusRepair: false,
      };
    }
    return {
      title: 'Parakeet v3 isn’t set up yet',
      description: 'Your audio will be saved locally and can be transcribed from History once Parakeet v3 is set up in Settings. Nothing will download automatically.',
      setupLabel: 'Set up Parakeet',
      recordAudioOnlyLabel: 'Record audio only',
      showSetupAction: true,
      focusRepair: false,
    };
  }

  return {
    DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY,
    isParakeetStatusKnown,
    isParakeetReady,
    isParakeetHardwareEligible,
    isSpeakerIdHardwareEligible,
    readDiarizationSetupPromptDismissed,
    writeDiarizationSetupPromptDismissed,
    selectRecordSetupBanner,
    PRE_RECORD_STATUS_TIMEOUT_MS,
    readPreRecordParakeetStatus,
    shouldShowPreRecordParakeetPrompt,
    buildPreRecordParakeetPrompt,
  };
}));
