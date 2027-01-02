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

  const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);

  /** What the texts say about the engine chosen in Settings. `language` is '' with Auto-detect. */
  function getEngineNames(engineStatus) {
    return {
      engine: (engineStatus && engineStatus.engine) || 'parakeet',
      readyLabel: (engineStatus && engineStatus.readyEngineLabel) || '',
      language: (engineStatus && engineStatus.languageLabel) || '',
    };
  }

  const FAILED_ROWS = new Set(['failed', 'no-space']);

  /** "English · 632 MB", or without the size while it is not known. */
  const withSize = (subject, offer) => [subject, offer?.sizeText].filter(Boolean).join(' · ');

  /** Settings is the only way on: the model cannot be set up on this computer, or it is not known why not. */
  const needsSettings = (offer) => offer?.state === 'unavailable';

  function describeDeviceTitle(parakeetStatus, platform) {
    if (parakeetStatus?.device === 'cpu') return 'Transcription on the processor isn’t available';
    return platform === 'darwin' ? 'Graphics isn’t available' : 'Graphics card (GPU) isn’t available';
  }

  function describeDeviceStep(platform) {
    return platform === 'darwin'
      ? 'Restart AvaNevis, or check Settings > Transcription.'
      : 'Check your graphics card or switch to the processor in Settings > Transcription.';
  }

  /**
   * `engine` is the Settings tab that the button opens. It is empty when the user still has to choose.
   * `saysNextStop`: the banner says that a recording can be made now and transcribed later.
   * `offers`: its button sets the model up from here, after a window that says what is fetched. `speech` is
   * what getSpeechSetupOffer knows about the model: `{ state, sizeText, text, operation, canResume, isPaused }`.
   */
  function buildParakeetSetupBanner(parakeetStatus, { speech = null, platform = '' } = {}) {
    const { engine, readyLabel, language } = getEngineNames(parakeetStatus);
    const subject = language || 'transcription';
    const status = String((parakeetStatus && parakeetStatus.status) || '').trim();
    // The banner has no Details. Its button opens the window or the card that has them.
    const reason = parakeetStatus?.message ? getTranscriptionErrorHelpers().describeEngineError(parakeetStatus, { engine, action: '' }) : null;
    const statusMessage = reason?.known ? reason.message : '';
    const base = {
      banner: 'parakeet', feature: 'parakeet', priority: 1, dismissible: false, isError: false, action: 'setup', focusRepair: false, engine,
      offers: false,
    };
    if (ACTIVE_PARAKEET_STATES.has(status)) {
      return {
        ...base,
        saysNextStop: true,
        title: `Setting up ${subject}…`,
        message: 'You can record audio now and transcribe it after setup finishes.',
        buttonLabel: 'View progress',
      };
    }
    const isRepair = status === 'repair-required' || status === 'corrupt';
    if (FAILED_ROWS.has(speech?.state)) {
      return {
        ...base,
        isError: true,
        offers: true,
        saysNextStop: true,
        title: `Couldn’t ${speech.operation === 'repair' ? 'repair' : 'set up'} ${subject}`,
        // The heading says what did not happen, so the sentence does not say it again with the name of the model.
        message: `${speech.text.replace(/^.*? was not (?:set up|repaired)\.\s*/, '')} You can still record audio now.`,
        buttonLabel: speech.canResume ? 'Resume' : 'Try again',
      };
    }
    if (status === 'device-unavailable') {
      return {
        ...base,
        isError: true,
        title: describeDeviceTitle(parakeetStatus, platform),
        message: statusMessage || describeDeviceStep(platform),
        buttonLabel: 'Open Transcription settings',
      };
    }
    if (status === 'error') {
      return {
        ...base,
        isError: true,
        title: 'Transcription needs attention',
        message: statusMessage || 'Check transcription or set it up again in Settings > Transcription.',
        buttonLabel: 'Open Transcription settings',
      };
    }
    if (needsSettings(speech)) {
      return {
        ...base,
        engine: readyLabel || !language ? '' : engine,
        saysNextStop: true,
        title: `${capitalize(subject)} isn’t set up`,
        message: 'Set it up in Settings > Transcription. You can still record audio now.',
        buttonLabel: 'Open Transcription settings',
      };
    }
    const offer = { ...base, offers: Boolean(speech), saysNextStop: true };
    const action = isRepair ? 'Repair' : 'Set up';
    const title = `${action} ${withSize(subject, speech)}`;
    if (speech?.isPaused) {
      return { ...offer, isError: isRepair, focusRepair: isRepair, action: isRepair ? 'repair' : 'setup', title, message: `${speech.text} You can still record audio now.`, buttonLabel: 'Resume' };
    }
    if (isRepair) {
      return {
        ...offer,
        isError: true,
        action: 'repair',
        focusRepair: true,
        title,
        message: 'Speech files are missing or damaged. You can still record audio now.',
        buttonLabel: 'Repair',
      };
    }
    let message = 'Download speech files to turn recordings into text. You can still record audio now.';
    if (readyLabel) message = 'Download speech files for this language, or choose another option in Settings. You can still record audio now.';
    else if (language) message = 'Download speech files for this language. You can still record audio now.';
    // With nothing chosen yet, or another model ready, Settings opens without a tab picked.
    const tab = readyLabel || !language ? '' : engine;
    return { ...offer, engine: tab, title, message, buttonLabel: 'Download' };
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
        const sizeLabel = historyDetailHelpers && typeof historyDetailHelpers.getDiarizationDownloadSizeLabel === 'function'
          ? historyDetailHelpers.getDiarizationDownloadSizeLabel(diarization, { platform })
          : '';
        message = `${['Adds speaker labels to new transcripts', sizeLabel].filter(Boolean).join(' · ')}.`;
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
    speech = null,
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
      return buildParakeetSetupBanner(parakeetStatus, { speech, platform });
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
          : 'Summarize recordings and ask questions about them on this computer.',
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
    return isStandIn && !isChosen ? 'Transcribes on the processor until you repair faster graphics (NVIDIA) transcription in Settings.' : '';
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

  /** `isUpdating`: "Update your models" works on this engine now. `speech` and `offers` as for the banner. */
  function buildPreRecordParakeetPrompt(parakeetStatus, { isUpdating = false, speech = null, platform = '' } = {}) {
    const { engine, readyLabel, language } = getEngineNames(parakeetStatus);
    const subject = language || 'transcription';
    const heading = capitalize(subject);
    const status = String((parakeetStatus && parakeetStatus.status) || 'not-installed').trim();
    const base = { recordAudioOnlyLabel: 'Record audio only', showSetupAction: true, focusRepair: false, offers: false, engine };
    const LATER = 'Record audio now and transcribe it later in Library';
    const SILENT = 'Nothing downloads automatically.';
    const inSettings = { setupLabel: 'Open Transcription settings' };
    if (status === 'unsupported') {
      return {
        ...base,
        title: 'Transcription is unavailable on this computer',
        description: 'Transcription isn’t available on this computer. You can still record audio, and it will be saved in Library.',
        setupLabel: '',
        showSetupAction: false,
      };
    }
    if (isUpdating && REPAIR_STATES.has(status)) {
      return {
        ...base,
        title: 'Speech files are updating',
        description: `${LATER} after the update.`,
        setupLabel: 'Show progress',
        showsUpdate: true,
      };
    }
    const offered = (action) => (needsSettings(speech) ? inSettings : { setupLabel: `${action} ${withSize(subject, speech)}`, offers: Boolean(speech) });
    if (REPAIR_STATES.has(status)) {
      return {
        ...base,
        title: `${heading} needs repair`,
        description: `${LATER}. ${SILENT}`,
        focusRepair: true,
        ...offered('Repair'),
      };
    }
    if (ACTIVE_PARAKEET_STATES.has(status)) {
      return {
        ...base,
        title: `${heading} is still setting up`,
        description: `${LATER} once setup finishes. ${SILENT}`,
        setupLabel: 'View progress',
      };
    }
    if (status === 'device-unavailable') {
      return {
        ...base,
        title: describeDeviceTitle(parakeetStatus, platform),
        description: `${LATER} after checking the device. ${SILENT}`,
        ...inSettings,
      };
    }
    if (status === 'error') {
      return {
        ...base,
        title: 'Transcription needs attention',
        description: `${LATER} after checking transcription in Settings. ${SILENT}`,
        ...inSettings,
      };
    }
    let title = 'Transcription isn’t set up';
    let description = `You can record audio now and transcribe it later in Library. ${SILENT}`;
    if (readyLabel) {
      title = `${heading} isn’t set up yet`;
      description = `Set it up to transcribe, or record audio now and transcribe it later in Library. ${SILENT}`;
    } else if (language) {
      title = `${language} isn’t set up yet`;
      description = `Set it up to transcribe ${language}, or record audio now and transcribe it later in Library. ${SILENT}`;
    }
    const tab = readyLabel || !language ? '' : engine;
    return { ...base, engine: tab, title, description, ...offered('Set up') };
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
