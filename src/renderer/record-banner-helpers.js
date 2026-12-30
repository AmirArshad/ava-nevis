(function initRecordBannerHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./history-detail-helpers'),
      () => require('./gpu-status-helpers'),
      () => require('./transcription-error-helpers'),
    );
    return;
  }

  root.recordBannerHelpers = factory(
    root.historyDetailHelpers,
    () => root.gpuStatusHelpers,
    () => root.transcriptionErrorHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRecordBannerHelpers(historyDetailHelpers, gpuStatusHelpersOrGetter, getTranscriptionErrorHelpers) {
  'use strict';

  const DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY = 'avanevis-diarization-setup-prompt-dismissed';
  const SUPPORTED_HOST_PLATFORMS = new Set(['win32', 'linux', 'darwin']);
  const REPAIR_STATES = new Set(['repair-required', 'corrupt']);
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

  /**
   * The Parakeet state that the Record banner and the Start prompt both show. A running install or
   * repair counts as being set up, unless the current install works: it keeps transcribing meanwhile.
   */
  function resolveParakeetRecordStatus(parakeetStatus, operation = null) {
    if (isParakeetReady(parakeetStatus) || (parakeetStatus && parakeetStatus.status === 'unsupported')) {
      return parakeetStatus;
    }
    // A repair can run on a working install, so it says nothing until the status is known.
    const settingUp = operation === 'install'
      || (operation === 'repair' && isParakeetStatusKnown(parakeetStatus));
    return settingUp ? { ...parakeetStatus, status: 'downloading' } : parakeetStatus;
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

  /** The names in the texts about the engine chosen in Settings. A plain Parakeet status has none of its own. */
  function getEngineNames(engineStatus) {
    const label = (engineStatus && engineStatus.engineLabel) || 'Parakeet v3';
    return {
      label,
      name: label.startsWith('Parakeet') ? 'Parakeet v3' : label.split(' ')[0],
      engine: (engineStatus && engineStatus.engine) || 'parakeet',
      readyLabel: (engineStatus && engineStatus.readyEngineLabel) || '',
      language: (engineStatus && engineStatus.languageLabel) || '',
    };
  }

  /**
   * `engine` is the Settings tab that the button opens. It is empty when the user still has to choose.
   * `saysNextStop`: the banner says that a recording can be made now and transcribed later.
   */
  function buildParakeetSetupBanner(parakeetStatus) {
    const { label, name, engine, readyLabel, language } = getEngineNames(parakeetStatus);
    const status = String((parakeetStatus && parakeetStatus.status) || '').trim();
    const isTinyAsr = engine === 'tinyasr';
    // The banner has no Details. Its button opens the card of the engine, which has them.
    const reason = parakeetStatus?.message ? getTranscriptionErrorHelpers().describeEngineError(parakeetStatus, { engine, action: '' }) : null;
    const statusMessage = reason?.known ? reason.message : '';
    const base = {
      banner: 'parakeet', feature: 'parakeet', priority: 1, dismissible: false, isError: false, action: 'setup', focusRepair: false, engine,
    };
    if (ACTIVE_PARAKEET_STATES.has(status)) {
      return {
        ...base,
        saysNextStop: true,
        title: `Setting up ${label}…`,
        message: 'You can record audio now and transcribe it after setup finishes.',
        buttonLabel: 'View progress',
      };
    }
    if (status === 'repair-required' || status === 'corrupt') {
      return {
        ...base,
        isError: true,
        action: 'repair',
        focusRepair: true,
        saysNextStop: true,
        title: `${label} needs repair`,
        message: isTinyAsr
          ? `Repair it to transcribe ${language}. You can still record audio now.`
          : `Repair ${label} in Settings > Transcription. You can still record audio now.`,
        buttonLabel: `Repair ${name}`,
      };
    }
    if (status === 'device-unavailable') {
      return {
        ...base,
        isError: true,
        title: `${label} device isn’t available`,
        message: statusMessage || `The device chosen for ${label} isn’t available. Check it or switch to your processor (CPU) in Settings > Transcription.`,
        buttonLabel: 'Open Transcription settings',
      };
    }
    if (status === 'error') {
      return {
        ...base,
        isError: true,
        title: `${label} setup needs attention`,
        message: statusMessage || `Check ${label} or set it up again in Settings > Transcription.`,
        buttonLabel: 'Open Transcription settings',
      };
    }
    // Its button starts the download here, after a question. The others open their card in Settings.
    if (isTinyAsr) {
      return {
        ...base,
        saysNextStop: true,
        title: `${label} isn’t set up`,
        message: `Download it to transcribe ${language}. You can still record audio now.`,
        buttonLabel: 'Download',
      };
    }
    if (!readyLabel && language) {
      return {
        ...base,
        saysNextStop: true,
        title: `${label} isn’t set up`,
        message: `Set it up in Settings > Transcription to transcribe ${language}. You can still record audio now.`,
        buttonLabel: 'Open Transcription settings',
      };
    }
    if (readyLabel) {
      return {
        ...base,
        engine: '',
        saysNextStop: true,
        title: `${label} isn’t set up`,
        message: `Set it up or switch to ${readyLabel} in Settings > Transcription. You can still record audio now.`,
        buttonLabel: 'Open Transcription settings',
      };
    }
    return {
      ...base,
      engine: '',
      saysNextStop: true,
      title: 'Transcription isn’t set up',
      message: 'Set up transcription in Settings > Transcription to turn recordings into text. You can still record audio now.',
      buttonLabel: 'Set up transcription',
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
      && diarization.cliMissingMessage;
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
        message = `Adds speaker labels to new transcripts.${detailSentence}`;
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
    isUpdating = false,
  } = {}) {
    // Wait until the status of the chosen engine is known before showing any setup banner so
    // Speaker ID / Summaries never flash ahead of Priority 1 on cold start.
    if (!isParakeetStatusKnown(parakeetStatus)) {
      return null;
    }

    // Priority 1: setup of the engine chosen in Settings (non-dismissible until it is ready).
    if (!isParakeetReady(parakeetStatus)) {
      if (!isParakeetHardwareEligible({ parakeetStatus, platform, arch })) {
        return null;
      }
      // "Update your models" has its own line, and may be about to remove this model.
      if (isUpdating && REPAIR_STATES.has(parakeetStatus.status)) return null;
      return buildParakeetSetupBanner(parakeetStatus);
    }

    const diarization = aiStatus && aiStatus.features ? aiStatus.features.diarization : null;
    const summary = aiStatus && aiStatus.features ? aiStatus.features.summary : null;
    const summaryLibrary = aiStatus && aiStatus.summaryLibrary ? aiStatus.summaryLibrary : null;

    // Priority 2: Speaker ID (Speakrs) — only once that engine is ready & hardware-eligible; dismissible.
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

    // Priority 3: Summaries & Chat — only once that engine is ready & hardware-eligible; dismissible.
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
        title: isBrokenInstall ? 'Repair Summaries & Chat' : 'Set up Summaries & Chat',
        message: isBrokenInstall && typeof historyDetailHelpers.getSummarySetupMessage === 'function'
          ? historyDetailHelpers.getSummarySetupMessage(summary, { platform, isStoreBuild })
          : 'Download a Summaries & Chat model to summarize recordings and ask questions about them on this device.',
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

  /**
   * Said while nothing is chosen in Settings and Parakeet runs on the processor in place of an NVIDIA version
   * that needs repair. Main says `nvidiaNeedsRepair` only when it is sure.
   */
  function describeProcessorStandIn(engineStatus, preferences) {
    const isStandIn = isParakeetReady(engineStatus) && engineStatus.engine === 'parakeet'
      && engineStatus.device === 'cpu' && engineStatus.nvidiaNeedsRepair === true;
    const isChosen = !preferences || preferences.parakeet?.adapterId || preferences.parakeet?.device;
    return isStandIn && !isChosen ? 'Runs on the processor until you repair Parakeet for NVIDIA in Settings > Transcription.' : '';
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

  /** `isUpdating`: "Update your models" works on this engine now. */
  function buildPreRecordParakeetPrompt(parakeetStatus, { isUpdating = false } = {}) {
    const { label, name, engine, readyLabel, language } = getEngineNames(parakeetStatus);
    const status = String((parakeetStatus && parakeetStatus.status) || 'not-installed').trim();
    const base = { recordAudioOnlyLabel: 'Record audio only', showSetupAction: true, focusRepair: false, engine };
    if (status === 'unsupported') {
      return {
        ...base,
        title: 'Transcription is unavailable on this device',
        description: `${label} can’t run on this device. You can still record audio, and it will be saved in Library.`,
        setupLabel: '',
        showSetupAction: false,
      };
    }
    if (isUpdating && REPAIR_STATES.has(status)) {
      return {
        ...base,
        title: 'Your models are being updated',
        description: 'Record audio now and transcribe it later in Library after the update.',
        setupLabel: 'Show progress',
        showsUpdate: true,
      };
    }
    if (status === 'repair-required' || status === 'corrupt') {
      return {
        ...base,
        title: `${label} needs repair`,
        description: `Record audio now and transcribe it later in Library after repairing ${label}. Nothing downloads automatically.`,
        setupLabel: `Repair ${name}`,
        focusRepair: true,
      };
    }
    if (ACTIVE_PARAKEET_STATES.has(status)) {
      return {
        ...base,
        title: `${label} is still setting up`,
        description: `Record audio now and transcribe it later in Library after finishing ${label} setup. Nothing downloads automatically.`,
        setupLabel: 'View progress',
      };
    }
    if (status === 'device-unavailable') {
      return {
        ...base,
        title: `${label} device isn’t available`,
        description: 'Record audio now and transcribe it later in Library after checking the device. Nothing downloads automatically.',
        setupLabel: 'Open Transcription settings',
      };
    }
    if (status === 'error') {
      return {
        ...base,
        title: `${label} setup needs attention`,
        description: `Record audio now and transcribe it later in Library after finishing ${label} setup. Nothing downloads automatically.`,
        setupLabel: 'Open Transcription settings',
      };
    }
    if (engine === 'tinyasr' || (!readyLabel && language)) {
      const isTinyAsr = engine === 'tinyasr';
      return {
        ...base,
        title: `${label} isn’t set up`,
        description: `${isTinyAsr ? 'Download it' : 'Set it up in Settings > Transcription'} to transcribe ${language}. You can also record audio now and transcribe it later in Library. Nothing downloads automatically.`,
        setupLabel: isTinyAsr ? 'Download' : 'Open Transcription settings',
      };
    }
    if (readyLabel) {
      return {
        ...base,
        engine: '',
        title: `${label} isn’t set up`,
        description: `Set it up or switch to ${readyLabel} in Settings > Transcription. You can also record audio now and transcribe it later in Library. Nothing downloads automatically.`,
        setupLabel: 'Open Transcription settings',
      };
    }
    return {
      ...base,
      engine: '',
      title: 'Transcription isn’t set up',
      description: 'You can record audio now and transcribe it later in Library. Nothing downloads automatically.',
      setupLabel: 'Set up transcription',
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
    resolveParakeetRecordStatus,
    shouldShowPreRecordParakeetPrompt,
    describeProcessorStandIn,
    buildPreRecordParakeetPrompt,
  };
}));
