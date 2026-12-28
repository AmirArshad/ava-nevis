(function initOnboardingWizardHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./settings-preferences-helpers'),
      require('./onboarding-wizard-step-helpers'),
    );
    return;
  }

  root.onboardingWizardHelpers = factory(
    root.settingsPreferencesHelpers,
    root.onboardingWizardStepHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildOnboardingWizardHelpers(
  settingsPreferencesHelpers,
  onboardingWizardStepHelpers,
) {
  'use strict';

  const {
    ACTIVE_PARAKEET_STATES,
    LINUX_CUDA13_MIN_DRIVER,
    detectLegacyCudaContext,
    getLinuxSummaryGpuBlocker,
    hasDetectedNvidiaGpu,
    isLinuxDriverBelow,
    isSummaryDeviceCheckPending,
    resolveComputeCapability,
    resolveDriverVersion,
    buildOnboardingCudaStepView,
    buildOnboardingTranscriptionStepView,
    buildOnboardingQwenStepView,
    buildOnboardingEngineBadge,
    buildOnboardingAddonsStepView,
    buildOnboardingFinishStepView,
    selectOnboardingSummaryModel,
  } = onboardingWizardStepHelpers;

  const ONBOARDING_VERSION = (settingsPreferencesHelpers && settingsPreferencesHelpers.ONBOARDING_VERSION) || 1;

  const ONBOARDING_STEP_IDS = Object.freeze([
    'languages',
    'cuda',
    'transcription',
    'settings',
    'addons',
    'finish',
  ]);

  const STEP_CATALOG = Object.freeze({
    languages: Object.freeze({
      id: 'languages',
      shortLabel: 'Languages',
      title: 'Which languages do you record in?',
      description: 'Pick every language you expect to record. You can skip this or change it anytime in Settings.',
    }),
    cuda: Object.freeze({
      id: 'cuda',
      shortLabel: 'GPU & CUDA',
      title: 'Check NVIDIA GPU & CUDA setup',
      description: 'Check the NVIDIA GPU and driver for optional GPU features.',
    }),
    transcription: Object.freeze({
      id: 'transcription',
      shortLabel: 'Transcription',
      title: 'Set up transcription',
      description: 'Audio is turned into text on this device. Nothing downloads until you select Set up.',
    }),
    settings: Object.freeze({
      id: 'settings',
      shortLabel: 'Audio',
      title: 'Check your audio',
      description: 'Pick your microphone, test it, and choose what to record.',
    }),
    addons: Object.freeze({
      id: 'addons',
      shortLabel: 'Add-ons',
      title: 'Optional add-ons',
      description: 'Set up Speaker Identification (to tell speakers apart in transcripts) or Summaries & Chat on this device. Nothing downloads unless you start it.',
    }),
    finish: Object.freeze({
      id: 'finish',
      shortLabel: 'Finish',
      title: 'You’re ready to record',
      description: 'Recordings stay on this device. You can change these choices or run setup again in Settings.',
    }),
  });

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
      onboardingOpenStep: '',
    };
  }

  /** The step at which the first setup was left open when the app ended, or ''. */
  function getOpenOnboardingStep(settings) {
    const id = settings && settings.onboardingOpenStep;
    return ONBOARDING_STEP_IDS.includes(id) ? id : '';
  }

  /** Where setup goes on: at the open step, or at the next one when this computer no longer has it. */
  function findOnboardingResumeIndex(steps, openStep) {
    const position = ONBOARDING_STEP_IDS.indexOf(openStep);
    return Math.max(0, steps.findIndex((step) => ONBOARDING_STEP_IDS.indexOf(step.id) >= position));
  }

  // Parakeet status alone cannot tell a fresh profile from an upgrade: v0.4 used
  // Whisper, and Parakeet can be removed. Recordings or an installed add-on can.
  function hasExistingProfileData({ settings = null, aiStatus = null, recordingCount = 0 } = {}) {
    if (Number(recordingCount) > 0 || Boolean(settings && settings.hasRecordedBefore)) {
      return true;
    }
    // The first setup itself can have installed the add-ons.
    if (getOpenOnboardingStep(settings)) return false;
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
    // A first setup that was cut off can have installed the engine itself, so there it says nothing.
    const openStep = getOpenOnboardingStep(settings);
    if (!openStep && (parakeetAlreadyInstalled || qwenAlreadyInstalled)) {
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
      reason: openStep ? 'first-launch-cut-off' : 'first-launch',
      openStep,
    };
  }

  // ==========================================================================
  // Dynamic Step Computation & Conditional CUDA Check
  // ==========================================================================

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
    openStep = '',
  } = {}) {
    const ids = ['languages'];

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
    // A setup that goes on keeps the step, so it can be opened again and the numbers stay.
    if (openStep || !(mode === 'first-launch' && (parakeetReady || qwenReady))) {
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
    findOnboardingResumeIndex,
    shouldShowOnboardingCudaStep,
    computeOnboardingSteps,
    buildOnboardingStepAnnouncement,
    buildOnboardingStepperView,
    isOnboardingSetupPrimary,
    buildOnboardingCudaStepView,
    buildOnboardingTranscriptionStepView,
    buildOnboardingQwenStepView,
    buildOnboardingEngineBadge,
    buildOnboardingAddonsStepView,
    buildOnboardingFinishStepView,
    selectOnboardingSummaryModel,
    resolveOnboardingFocusTrapAction,
  };
}));
