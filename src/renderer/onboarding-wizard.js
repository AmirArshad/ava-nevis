// The onboarding wizard: opening, closing, moving between steps and set-up actions.

// Re-rendering replaces radio rows and swaps Set up for Cancel. Keep focus on the
// same radio. Otherwise use the step title, not the new button: a held Enter on
// Set up must not press Cancel.
function restoreOnboardingFocus(modal, focusedEl) {
  if (!focusedEl) return;
  const focusables = getOnboardingModalFocusableElements(modal);
  if (focusables.includes(focusedEl) || (focusedEl.isConnected && focusedEl.tabIndex < 0)) return;
  const target = (focusedEl.type === 'radio'
    && focusables.find((el) => el.type === 'radio' && el.name === focusedEl.name && el.value === focusedEl.value))
    || document.getElementById('onboarding-wizard-step-title');
  target?.focus({ preventScroll: true });
}

function renderOnboardingWizardIfOpen() {
  if (onboardingWizardOpen) {
    renderOnboardingWizard();
  }
}

function handleOnboardingWizardKeydown(event) {
  if (!onboardingWizardOpen) return;
  const modal = document.getElementById('onboarding-wizard-modal');
  const focusables = getOnboardingModalFocusableElements(modal);
  const activeIndex = focusables.indexOf(document.activeElement);
  const action = typeof resolveOnboardingFocusTrapAction === 'function'
    ? resolveOnboardingFocusTrapAction({
      key: event.key,
      shiftKey: Boolean(event.shiftKey),
      activeIndex,
      focusableCount: focusables.length,
    })
    : { action: event.key === 'Escape' ? 'skip' : 'none' };

  if (action.action === 'skip') {
    event.preventDefault();
    event.stopPropagation();
    closeOnboardingWizard({ markComplete: true, restoreFocus: true });
    return;
  }
  if (action.action === 'focus' && focusables[action.targetIndex]) {
    event.preventDefault();
    focusables[action.targetIndex].focus();
  }
}

function handleOnboardingWizardBackdropClick(event) {
  const modal = document.getElementById('onboarding-wizard-modal');
  if (modal && event.target === modal) {
    closeOnboardingWizard({ markComplete: true, restoreFocus: true });
  }
}

function goToOnboardingStep(nextIndex) {
  if (!onboardingWizardOpen) return;
  const prevStep = onboardingWizardSteps[onboardingWizardStepIndex];
  const clamped = Math.max(0, Math.min(onboardingWizardSteps.length - 1, nextIndex));
  if (clamped === onboardingWizardStepIndex) return;
  if (prevStep && prevStep.id === 'settings' && typeof stopMicPreflight === 'function') {
    void stopMicPreflight({ retainResult: false });
  }
  if (prevStep?.id === 'languages' && setupLanguageDraft) {
    saveRecordingLanguages(setupLanguageDraft.codes);
    onboardingSelectedSummaryModelId = '';
  }
  onboardingWizardStepIndex = clamped;
  saveOpenOnboardingStep();
  renderOnboardingWizard();
  announceOnboardingStep(onboardingWizardSteps, onboardingWizardStepIndex);
  const titleEl = document.getElementById('onboarding-wizard-step-title');
  if (titleEl && typeof titleEl.focus === 'function') {
    titleEl.focus();
  }
}

/** Keeps the step of a first setup, so that the next start can go on there. Closing setup removes it. */
function saveOpenOnboardingStep() {
  if (onboardingWizardMode !== 'first-launch') return;
  saveSettings({ onboardingOpenStep: onboardingWizardSteps[onboardingWizardStepIndex].id });
}

function openOnboardingWizard({ mode = 'first-launch', triggerElement = null, openStep = '' } = {}) {
  const modal = document.getElementById('onboarding-wizard-modal');
  if (!modal) return false;
  if (typeof computeOnboardingSteps !== 'function') return false;

  const ctx = getOnboardingHardwareContext();
  onboardingWizardMode = mode === 'rerun' ? 'rerun' : 'first-launch';
  onboardingWizardSteps = computeOnboardingSteps({ ...ctx, mode: onboardingWizardMode, openStep });
  onboardingWizardStepIndex = openStep ? findOnboardingResumeIndex(onboardingWizardSteps, openStep) : 0;
  saveOpenOnboardingStep();
  beginSetupLanguages();
  onboardingSelectedParakeetAdapterId = '';
  onboardingSelectedEngineId = onboardingWizardMode === 'rerun'
    ? (transcriptionEnginePreferences?.activeEngine || 'parakeet')
    // Before setup was cut off, only a finished set-up of Qwen3-ASR can have made it the engine in use.
    : (openStep && transcriptionEnginePreferences?.activeEngine === 'qwen3-asr' ? 'qwen3-asr' : '');
  onboardingExpandedEngineId = null;
  onboardingSelectedQwenModelId = transcriptionEnginePreferences?.qwen3Asr?.modelId || '';
  onboardingSelectedSummaryModelId = '';
  onboardingCudaRecheckError = '';
  if (qwenEngineStatus === null && typeof refreshQwen3AsrEngineStatus === 'function') {
    void refreshQwen3AsrEngineStatus({ includeStorage: false });
  }

  if (!onboardingWizardOpen) {
    onboardingWizardTriggerEl = triggerElement || document.activeElement || null;
    onboardingWizardInertEls = Array.from(document.body.children).filter((el) => el !== modal && !el.inert);
    onboardingWizardInertEls.forEach((el) => { el.inert = true; });
    onboardingWizardOpen = true;
    modal.classList.remove('hidden');
    // On document: clicking plain text or removing a focused control moves focus
    // to <body>, where a listener on the modal would miss Escape and Tab.
    document.addEventListener('keydown', handleOnboardingWizardKeydown);
    modal.addEventListener('click', handleOnboardingWizardBackdropClick);
  }

  renderOnboardingWizard();
  announceOnboardingStep(onboardingWizardSteps, onboardingWizardStepIndex);
  const titleEl = document.getElementById('onboarding-wizard-step-title');
  if (titleEl && typeof titleEl.focus === 'function') {
    titleEl.focus();
  }
  return true;
}

function closeOnboardingWizard({ markComplete = true, restoreFocus = true } = {}) {
  const modal = document.getElementById('onboarding-wizard-modal');
  if (!onboardingWizardOpen) return;

  // Without a change on the first step the list stays as it was: for a new user that is "never filled",
  // so the next start fills in the language of the computer.
  if (markComplete && onboardingWizardStepIndex === 0 && setupLanguageDraft?.edited) saveRecordingLanguages(setupLanguageDraft.codes);
  setupLanguageDraft = null;
  onboardingWizardOpen = false;
  document.removeEventListener('keydown', handleOnboardingWizardKeydown);
  if (modal) {
    modal.classList.add('hidden');
    modal.removeEventListener('click', handleOnboardingWizardBackdropClick);
  }
  onboardingWizardInertEls.forEach((el) => { el.inert = false; });
  onboardingWizardInertEls = [];

  if (typeof stopMicPreflight === 'function') {
    void stopMicPreflight({ retainResult: false });
  }

  if (markComplete && typeof saveSettings === 'function') {
    const patch = typeof buildOnboardingCompletionPatch === 'function'
      ? buildOnboardingCompletionPatch(ONBOARDING_VERSION)
      : { onboardingCompleted: true, onboardingVersion: ONBOARDING_VERSION };
    saveSettings(patch);
  }

  const trigger = onboardingWizardTriggerEl;
  onboardingWizardTriggerEl = null;
  if (restoreFocus && trigger && trigger.isConnected && typeof trigger.focus === 'function' && !trigger.disabled) {
    trigger.focus();
  }
}

// The first status reply reports Summaries & Chat as unsupported while the CUDA
// probe is still running. The steps are fixed when the wizard opens, so wait for
// the probe (syncSummaryRuntimeCheckingPoll refreshes the snapshot) first.
async function openOnboardingWizardAfterDeviceCheck({ attempts = 60, delayMs = 200 } = {}) {
  const startupSettings = typeof loadSettings === 'function' ? loadSettings() : {};
  const recordingCount = typeof meetings !== 'undefined' && Array.isArray(meetings) ? meetings.length : 0;
  if (
    (startupSettings && startupSettings.onboardingCompleted === true)
    || recordingCount > 0
    || (
      typeof evaluateOnboardingStartup === 'function'
      && evaluateOnboardingStartup({
        settings: startupSettings,
        parakeetStatus: typeof parakeetEngineStatus !== 'undefined' ? parakeetEngineStatus : null,
        aiStatus: typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null,
        recordingCount,
        currentVersion: ONBOARDING_VERSION,
      }).action !== 'show-wizard'
    )
  ) {
    return maybeOpenOnboardingWizard();
  }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!isSummaryDeviceCheckPending(aiAddonStatusSnapshot)) break;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return maybeOpenOnboardingWizard();
}

function maybeOpenOnboardingWizard() {
  if (onboardingWizardOpen) return false;
  if (typeof recoveryPromptOpen !== 'undefined' && recoveryPromptOpen) return false;
  // Never cover a capture that started during startup (its Stop button would be
  // inert) or stack on another dialog. The next launch evaluates again.
  if (typeof recordingState !== 'undefined' && recordingState !== 'idle') return false;
  if (typeof isKeyboardShortcutDialogOpen === 'function' && isKeyboardShortcutDialogOpen()) return false;
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return false;
  if (!document.getElementById('onboarding-wizard-modal')) return false;
  if (typeof evaluateOnboardingStartup !== 'function') return false;

  const hasActiveDownload = Boolean(
    (typeof parakeetEngineOperation !== 'undefined' && parakeetEngineOperation)
    || (typeof getParakeetOperation === 'function' && getParakeetOperation())
    || (
      typeof aiAddonDownloadState !== 'undefined'
      && aiAddonDownloadState
      && (
        (aiAddonDownloadState.diarization && aiAddonDownloadState.diarization.active && !aiAddonDownloadState.diarization.terminal)
        || (aiAddonDownloadState.summary && aiAddonDownloadState.summary.active && !aiAddonDownloadState.summary.terminal)
      )
    )
    || (
      typeof downloadsIndicatorState !== 'undefined'
      && downloadsIndicatorState
      && downloadsIndicatorState.entries
      && Object.values(downloadsIndicatorState.entries).some(
        (entry) => entry && (entry.status === 'active' || entry.status === 'cancelling'),
      )
    )
    || (typeof cudaMigrationUiState !== 'undefined' && cudaMigrationUiState && cudaMigrationUiState.busy),
  );

  let activeTab = 'record';
  const activePane = typeof document.querySelector === 'function'
    ? document.querySelector('.tab-pane.active')
    : null;
  if (activePane && typeof activePane.id === 'string' && activePane.id.endsWith('-tab')) {
    activeTab = activePane.id.slice(0, -4);
  } else {
    const recordPane = document.getElementById('record-tab');
    if (recordPane && recordPane.classList && typeof recordPane.classList.contains === 'function') {
      activeTab = recordPane.classList.contains('active') ? 'record' : 'other';
    }
  }

  const decision = evaluateOnboardingStartup({
    settings: typeof loadSettings === 'function' ? loadSettings() : {},
    parakeetStatus: typeof parakeetEngineStatus !== 'undefined' ? parakeetEngineStatus : null,
    qwenStatus: typeof qwenEngineStatus !== 'undefined' ? qwenEngineStatus : null,
    aiStatus: typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null,
    recordingCount: typeof meetings !== 'undefined' && Array.isArray(meetings) ? meetings.length : 0,
    currentVersion: ONBOARDING_VERSION,
    hasActiveDownload,
    activeTab,
  });

  if (decision.action === 'mark-complete-silently') {
    if (typeof saveSettings === 'function') {
      const patch = typeof buildOnboardingCompletionPatch === 'function'
        ? buildOnboardingCompletionPatch(decision.version)
        : { onboardingCompleted: true, onboardingVersion: decision.version };
      saveSettings(patch);
    }
    return false;
  }

  if (decision.action === 'show-wizard') {
    return openOnboardingWizard({ mode: 'first-launch', openStep: decision.openStep });
  }
  return false;
}

/** Makes Parakeet the engine in use when it is ready. Otherwise its card opens, and nothing is stored or downloaded. */
function switchOnboardingToParakeet() {
  if (isParakeetActionBlocked()) return;
  onboardingSelectedEngineId = 'parakeet';
  if (parakeetEngineStatus?.status !== 'ready') {
    onboardingExpandedEngineId = 'parakeet';
    goToOnboardingStep(onboardingWizardSteps.findIndex((step) => step.id === 'transcription'));
    return;
  }
  persistTranscriptionEnginePreferences({ activeEngine: 'parakeet' });
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
  renderOnboardingWizard();
  // The button is gone, so the changed row takes the focus and is read out.
  const row = document.querySelector('#onboarding-finish-summary-list [data-finish-item="transcription"]');
  if (row) {
    row.tabIndex = -1;
    row.focus();
  }
}

async function startOnboardingParakeetSetup() {
  if (isParakeetActionBlocked()) return;
  const setupBtn = document.getElementById('onboarding-parakeet-setup-btn');
  const operation = setupBtn?.dataset?.operation === 'repair' ? 'repair' : 'install';

  const shownFacts = onboardingParakeetShownFacts;

  const adapterId = setupBtn?.dataset?.adapterId || '';
  const device = setupBtn?.dataset?.device || '';
  if (adapterId && typeof persistTranscriptionEnginePreferences === 'function') {
    persistTranscriptionEnginePreferences({
      parakeet: { adapterId, ...(device ? { device } : {}) },
    });
  }

  if (typeof ensureParakeetSetupProgressListener === 'function') {
    ensureParakeetSetupProgressListener();
  }
  await setupParakeetEngine(operation, { skipConfirm: true, shownFacts });
}

async function startOnboardingQwenSetup() {
  if (isQwenActionBlocked()) return;
  const setupBtn = document.getElementById('onboarding-qwen-setup-btn');
  if (setupBtn?.dataset?.operation === 'recheck') {
    await refreshQwen3AsrEngineStatus();
    return;
  }
  const repair = setupBtn?.dataset?.operation === 'repair';
  const modelId = setupBtn?.dataset?.modelId || onboardingSelectedQwenModelId || 'qwen3-asr-0.6b';
  onboardingSelectedEngineId = 'qwen3-asr';
  onboardingExpandedEngineId = 'qwen3-asr';
  await setupQwen3AsrModel(modelId, { repair, activateOnSuccess: true });
}

async function startOnboardingDiarizationSetup() {
  const btn = document.getElementById('onboarding-diarization-setup-btn');
  if (typeof withAiAddonSetupAction !== 'function') return;
  await withAiAddonSetupAction('diarization', btn, 'Setting up…', 'Speaker Identification setup', async () => {
    setAiAddonProgressState('diarization', {
      active: true,
      terminal: false,
      error: false,
      cancelling: false,
      percent: 0,
      message: 'Starting Speaker Identification setup…',
    });
    const status = requireAiAddonSetupSuccess(
      'diarization',
      await window.electronAPI.setupDiarization({ engine: 'speakrs' }),
    );
    addLog('Speaker Identification setup checked.');
    return status;
  });
}

async function cancelOnboardingDiarizationSetup() {
  await cancelAiAddonSetup('diarization', () => window.electronAPI.cancelDiarizationSetup());
}

async function startOnboardingSummarySetup() {
  const modelId = onboardingSelectedSummaryModelId || null;
  const profile = loadSettings().summaryProfile || DEFAULT_SUMMARY_PROFILE;
  if (typeof beginDownloadsIndicatorAttempt === 'function') {
    beginDownloadsIndicatorAttempt('summary', modelId);
  }
  setAiAddonProgressState('summary', {
    active: true,
    terminal: false,
    error: false,
    cancelling: false,
    modelId,
    percent: 0,
    message: 'Preparing Summaries & Chat setup…',
  });
  try {
    const installed = typeof summaryLibrary === 'function' ? summaryLibrary()?.models?.find((model) => model.modelId === modelId) : null;
    requireAiAddonSetupSuccess('summary', await window.electronAPI.setupSummaryModel({
      ...(modelId ? { modelId } : { profile }),
      // The same request as the Repair of the model library: the model files stay.
      ...(installed && isSummaryRuntimeOnlyRepair(installed) ? { runtimeOnlyRepair: true } : {}),
    }), modelId);
    if (aiAddonDownloadState.summary.active && !aiAddonDownloadState.summary.terminal) {
      setAiAddonProgressState('summary', { terminal: true, cancelling: false });
      hideAiAddonProgressSoon('summary', 2500);
    }
    // A status read that started before the set-up may still report the old state.
    aiAddonStatusRefreshPromise = null;
    if (typeof refreshAiAddonSettings === 'function') await refreshAiAddonSettings();
    if (typeof refreshChatEligibility === 'function') await refreshChatEligibility();
  } catch (error) {
    const wasCancelled = isSetupCancelError(error);
    const message = getIpcErrorMessage(error, wasCancelled ? 'Summaries & Chat setup was cancelled.' : 'Summaries & Chat setup failed. Try again here or in Settings > AI Add-ons.');
    if (wasCancelled) {
      if (typeof clearDownloadsIndicatorEntry === 'function') clearDownloadsIndicatorEntry('summary');
    } else if (typeof ensureDownloadsIndicatorError === 'function') {
      ensureDownloadsIndicatorError('summary', message, modelId);
    }
    setAiAddonProgressState('summary', {
      active: true,
      terminal: true,
      error: !wasCancelled,
      cancelling: false,
      modelId,
      percent: wasCancelled ? 0 : 100,
      ...(wasCancelled ? { message } : describeAiAddonFailure('summary', 'setup', error, resolveDownloadsIndicatorModelLabel(modelId))),
    });
    // A failure stays until the next try; its timer could otherwise end that try's progress.
    if (wasCancelled) hideAiAddonProgressSoon('summary', 5000);
    aiAddonStatusRefreshPromise = null;
    if (typeof refreshAiAddonSettings === 'function') await refreshAiAddonSettings();
  }
}

async function cancelOnboardingSummarySetup() {
  await cancelAiAddonSetup('summary', () => window.electronAPI.cancelSummaryModelSetup());
}

async function recheckOnboardingSystemCuda() {
  if (onboardingCudaRechecking) return;
  if (typeof window.electronAPI?.recheckSystemCuda !== 'function') return;
  onboardingCudaRechecking = true;
  onboardingCudaRecheckError = '';
  renderOnboardingWizardIfOpen();
  try {
    const result = await window.electronAPI.recheckSystemCuda();
    if (result && typeof result === 'object') {
      lastStoreSystemCudaStatus = result;
    }
    if (typeof checkGPUStatus === 'function') {
      await checkGPUStatus(result).catch(() => {});
    }
    if (typeof refreshHomeAiAddonPrompt === 'function') {
      await refreshHomeAiAddonPrompt().catch(() => {});
    }
  } catch (error) {
    onboardingCudaRecheckError = window.errorMessageHelpers.rawErrorText(error) || 'The check did not work.';
  } finally {
    onboardingCudaRechecking = false;
    renderOnboardingWizardIfOpen();
  }
}

async function triggerOnboardingMicPreflight() {
  const mainBtn = document.getElementById('mic-preflight-btn');
  if (mainBtn && !mainBtn.disabled && typeof mainBtn.click === 'function') {
    mainBtn.click();
    return;
  }
  if (typeof isMicPreflightActiveState === 'function' && isMicPreflightActiveState(micPreflightSnapshot)) {
    await stopMicPreflight({ retainResult: true });
    return;
  }
  if (typeof createMicPreflightController !== 'function') return;
  const modalMic = document.getElementById('onboarding-mic-select');
  const selectedId = modalMic ? String(modalMic.value || '').trim() : '';
  if (!selectedId) return;
  if (!micPreflightController) {
    micPreflightController = createMicPreflightController({
      getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
      enumerateDevices: () => (
        navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function'
          ? navigator.mediaDevices.enumerateDevices()
          : Promise.resolve([])
      ),
      createAudioContext: () => {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        return new AudioCtx();
      },
      onStateChange: renderMicPreflightState,
    });
  }
  const selectedOption = modalMic.options && modalMic.selectedIndex >= 0 ? modalMic.options[modalMic.selectedIndex] : null;
  const rawDeviceName = selectedOption?.dataset?.deviceName
    || (selectedOption ? String(selectedOption.textContent || '').replace(/\s*\(\d+\s*Hz\)\s*$/i, '').trim() : '');
  const isDefault = Boolean(
    selectedOption?.dataset?.isDefault === 'true'
    || (lastDefaultInputId !== null && selectedId === lastDefaultInputId),
  );
  await micPreflightController.start({
    captureMode: getDefaultCaptureMode(),
    isRecording: recordingState !== 'idle',
    isRecordingStopping: recordingState === 'stopping',
    isRecordingCancelling: recordingState === 'cancelling',
    selectedMicId: selectedId,
    selectedMicLabel: rawDeviceName,
    isSystemDefault: isDefault,
  });
}

function setupOnboardingWizardControls() {
  if (onboardingWizardListenersBound) return;
  onboardingWizardListenersBound = true;

  document.getElementById('onboarding-wizard-close-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ markComplete: true, restoreFocus: true });
  });
  document.getElementById('onboarding-wizard-skip-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ markComplete: true, restoreFocus: true });
  });
  document.getElementById('onboarding-wizard-back-btn')?.addEventListener('click', () => {
    goToOnboardingStep(onboardingWizardStepIndex - 1);
  });
  document.getElementById('onboarding-wizard-next-btn')?.addEventListener('click', () => {
    goToOnboardingStep(onboardingWizardStepIndex + 1);
  });
  document.getElementById('onboarding-wizard-finish-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ markComplete: true, restoreFocus: true });
  });

  document.getElementById('onboarding-cuda-recheck-btn')?.addEventListener('click', () => {
    void recheckOnboardingSystemCuda();
  });
  document.getElementById('onboarding-cuda-open-settings-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ markComplete: true, restoreFocus: false });
    if (typeof openSettingsAtAiAddons === 'function') {
      openSettingsAtAiAddons();
    } else if (typeof activateTab === 'function') {
      activateTab('settings');
    }
  });

  const onboardingParakeetTrigger = document.getElementById('onboarding-parakeet-trigger');
  const onboardingQwenTrigger = document.getElementById('onboarding-qwen-trigger');
  onboardingParakeetTrigger?.addEventListener('click', () => {
    toggleOnboardingEngineCard('parakeet');
  });
  onboardingQwenTrigger?.addEventListener('click', () => {
    toggleOnboardingEngineCard('qwen3-asr');
  });
  const handleEngineTriggerKeydown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const target = event.currentTarget === onboardingParakeetTrigger ? onboardingQwenTrigger : onboardingParakeetTrigger;
      target?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      onboardingParakeetTrigger?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      onboardingQwenTrigger?.focus();
    }
  };
  onboardingParakeetTrigger?.addEventListener('keydown', handleEngineTriggerKeydown);
  onboardingQwenTrigger?.addEventListener('keydown', handleEngineTriggerKeydown);

  document.getElementById('onboarding-parakeet-setup-btn')?.addEventListener('click', () => {
    void startOnboardingParakeetSetup();
  });
  document.getElementById('onboarding-parakeet-cancel-btn')?.addEventListener('click', () => {
    void cancelParakeetSetup();
  });
  document.getElementById('onboarding-qwen-setup-btn')?.addEventListener('click', () => {
    void startOnboardingQwenSetup();
  });
  document.getElementById('onboarding-qwen-cancel-btn')?.addEventListener('click', () => {
    void cancelQwen3AsrSetup();
  });

  document.getElementById('onboarding-diarization-setup-btn')?.addEventListener('click', () => {
    void startOnboardingDiarizationSetup();
  });
  document.getElementById('onboarding-diarization-cancel-btn')?.addEventListener('click', () => {
    void cancelOnboardingDiarizationSetup();
  });

  document.getElementById('onboarding-summary-setup-btn')?.addEventListener('click', () => {
    void startOnboardingSummarySetup();
  });
  document.getElementById('onboarding-summary-cancel-btn')?.addEventListener('click', () => {
    void cancelOnboardingSummarySetup();
  });

  document.getElementById('onboarding-mic-select')?.addEventListener('change', (event) => {
    if (typeof micSelect !== 'undefined' && micSelect?.disabled) {
      // A start or a recording uses the microphone that is shown.
      syncOnboardingAudioDevices();
      return;
    }
    const nextMicId = String(event.target?.value || '');
    if (typeof micSelect !== 'undefined' && micSelect) {
      micSelect.value = nextMicId;
      syncDeviceSelectTitle(micSelect);
    }
    saveDeviceChoice('mic');
    if (typeof stopMicPreflight === 'function') {
      void stopMicPreflight({ retainResult: false });
    }
    if (typeof updateMicPreflightControlsVisibility === 'function') {
      updateMicPreflightControlsVisibility();
    }
    syncOnboardingMicPreflightState(micPreflightSnapshot);
  });

  document.getElementById('onboarding-mic-preflight-btn')?.addEventListener('click', () => {
    void triggerOnboardingMicPreflight();
  });

  document.getElementById('onboarding-capture-mode')?.addEventListener('change', (event) => {
    const nextMode = String(event.target?.value || 'mic-and-desktop');
    saveSettings({ defaultCaptureMode: nextMode });
    if (nextMode === 'desktop-only' && typeof stopMicPreflight === 'function') {
      void stopMicPreflight({ retainResult: false });
    }
    if (typeof syncRecordingAndExportSettingsControls === 'function') {
      syncRecordingAndExportSettingsControls();
    }
    syncOnboardingMicPreflightState(micPreflightSnapshot);
  });

  document.getElementById('settings-rerun-onboarding-btn')?.addEventListener('click', (event) => {
    const btn = event.currentTarget;
    if (typeof refreshHomeAiAddonPrompt === 'function') {
      void refreshHomeAiAddonPrompt();
    }
    openOnboardingWizard({ mode: 'rerun', triggerElement: btn });
  });
}
