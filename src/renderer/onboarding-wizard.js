// The onboarding wizard: opening, closing, moving between steps and set-up actions.

// Re-rendering replaces rows and swaps Set up for Cancel. Keep focus on the same control. Otherwise use
// the step title, not the new button: a held Enter on Download all must not press Pause.
function restoreOnboardingFocus(modal, focusedEl, focusKey = '') {
  if (!focusedEl) return;
  const focusables = getOnboardingModalFocusableElements(modal);
  if (focusables.includes(focusedEl) || (focusedEl.isConnected && focusedEl.tabIndex < 0)) return;
  const target = (focusKey && focusables.find((el) => el.dataset?.focusKey === focusKey))
    || document.getElementById('onboarding-wizard-step-title');
  target?.focus({ preventScroll: true });
}

/** Something changed that the setup, or its "Resume setup" card, shows. */
function renderOnboardingWizardIfOpen() {
  if (onboardingWizardOpen) renderOnboardingWizard();
  else syncSetupResumeCard();
}

function handleOnboardingWizardKeydown(event) {
  // A button can turn into another one under a key that is held down, and "Check again" into "Download".
  if (onboardingWizardOpen && event.key === 'Enter' && event.repeat && event.target?.closest?.('button')) {
    event.preventDefault();
    return;
  }
  if (!onboardingWizardOpen || event.key !== 'Escape' || document.getElementById('onboarding-wizard-modal')?.inert) return;
  event.preventDefault();
  event.stopPropagation();
  closeOnboardingWizard({ restoreFocus: true });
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
  if (prevStep?.id === 'settings' && typeof stopMicPreflight === 'function') {
    void stopMicPreflight({ retainResult: false });
  }
  // Left forward, the languages are stored; going back changes nothing.
  if (prevStep?.id === 'languages' && clamped > onboardingWizardStepIndex) {
    const isChanged = storeSetupLanguages();
    onboardingSelectedSummaryModelId = '';
    if (isChanged) {
      resetSetupDownloads();
      // The paused download was for the languages before. What is saved of one still offers "Resume" by itself.
      if (onboardingWizardMode === 'first-launch' && modelSetupRunner.list().length === 0) saveSettings({ onboardingDownloadStarted: false });
    }
  }
  onboardingWizardStepIndex = clamped;
  saveOpenOnboardingStep();
  if (onboardingWizardSteps[clamped].id === 'downloads') refreshSetupModelStates();
  if (clamped > 0) void refreshSetupSpace();
  renderOnboardingWizard();
  announceOnboardingStep(onboardingWizardSteps, onboardingWizardStepIndex);
  document.getElementById('onboarding-wizard-step-title')?.focus?.();
}

/** Keeps the step of a first setup, so that the next start or "Resume setup" goes on there. Finish removes it. */
function saveOpenOnboardingStep() {
  if (onboardingWizardMode !== 'first-launch') return;
  saveSettings({ onboardingOpenStep: onboardingWizardSteps[onboardingWizardStepIndex].id });
}

function openOnboardingWizard({ mode = 'first-launch', triggerElement = null, openStep = '' } = {}) {
  const modal = document.getElementById('onboarding-wizard-modal');
  if (!modal) return false;
  if (typeof computeOnboardingSteps !== 'function') return false;

  onboardingWizardMode = mode === 'rerun' ? 'rerun' : 'first-launch';
  onboardingWizardSteps = computeOnboardingSteps({ isRerun: onboardingWizardMode === 'rerun' });
  // A download that runs was left there: open where it is.
  const startStep = openStep || (modelSetupRunner.list().length ? 'downloads' : '');
  onboardingWizardStepIndex = startStep ? findOnboardingResumeIndex(onboardingWizardSteps, startStep) : 0;
  saveOpenOnboardingStep();
  beginSetupLanguages();
  resetSetupDownloads();
  onboardingSelectedSummaryModelId = '';
  onboardingAddonPicks = { diarization: false, summary: false };
  onboardingCudaRecheckError = '';
  refreshSetupModelStates();
  void refreshSetupSpace();

  if (!onboardingWizardOpen) {
    onboardingWizardTriggerEl = triggerElement || document.activeElement || null;
    unlockBehindOnboardingWizard = lockBehindWindow(modal);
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

/** Closes the setup. `finished` is Finish; else it was put off, and a first setup keeps its step. */
function closeOnboardingWizard({ finished = false, restoreFocus = true } = {}) {
  const modal = document.getElementById('onboarding-wizard-modal');
  if (!onboardingWizardOpen) return;

  // Without a change on the first step the list stays as it was: for a new user that is "never filled",
  // so the next start fills in the language of the computer.
  const step = onboardingWizardSteps[onboardingWizardStepIndex]?.id;
  if (step === 'languages' && setupLanguageDraft?.isEdited) storeSetupLanguages();
  setupLanguageDraft = null;
  onboardingWizardOpen = false;
  document.removeEventListener('keydown', handleOnboardingWizardKeydown);
  if (modal) {
    modal.classList.add('hidden');
    modal.removeEventListener('click', handleOnboardingWizardBackdropClick);
  }
  unlockBehindOnboardingWizard?.();
  unlockBehindOnboardingWizard = null;

  if (typeof stopMicPreflight === 'function') {
    void stopMicPreflight({ retainResult: false });
  }

  // "Run setup again" that is left in between changes nothing about a first setup that was put off.
  const putOff = finished ? '' : window.onboardingWizardHelpers.getOpenOnboardingStep(loadSettings());
  const openStep = !finished && onboardingWizardMode === 'first-launch' ? step : putOff;
  saveSettings({
    ...buildOnboardingCompletionPatch(ONBOARDING_VERSION),
    ...(openStep ? { onboardingOpenStep: openStep } : { onboardingDownloadStarted: false }),
  });
  syncSetupResumeCard();

  const trigger = onboardingWizardTriggerEl;
  onboardingWizardTriggerEl = null;
  if (restoreFocus && trigger && trigger.isConnected && typeof trigger.focus === 'function' && !trigger.disabled) {
    trigger.focus();
  }
}

/** The two ways on from the last step: both finish the set-up. Neither records, and the import is the one of the app. */
function startFromOnboarding(action) {
  closeOnboardingWizard({ finished: true, restoreFocus: false });
  activateTab('record');
  // The heading and not "Start recording": a key that is still down would press it.
  focusTabHeading('record');
  // A cancelled choice of a file gives the focus back to that place.
  if (action === 'import') triggerAudioImportFromUi?.(document.activeElement);
}

/** "Resume setup" on Record: for a first setup that was put off, while a chosen language misses its model. */
function syncSetupResumeCard() {
  const card = document.getElementById('setup-resume-card');
  if (!card || !transcriptionEnginePreferences || !window.languageChoiceHelpers) return;
  const settings = loadSettings();
  const openStep = settings.onboardingCompleted === true ? window.onboardingWizardHelpers.getOpenOnboardingStep(settings) : '';
  const isMissing = () => window.languageChoiceHelpers.listUsedModels(getLanguagePreferences(), getLanguageContext())
    .some(({ modelId }) => !getModelRow(modelId).ready);
  card.hidden = !(openStep && !onboardingWizardOpen && (openStep === 'languages' || isMissing()));
}

function resumeOnboardingSetup(triggerElement) {
  const openStep = window.onboardingWizardHelpers.getOpenOnboardingStep(loadSettings());
  openOnboardingWizard({ mode: 'first-launch', openStep: openStep || 'downloads', triggerElement });
}

// The first status reply reports Summaries & Chat as unsupported while the CUDA
// probe is still running. The steps are fixed when the wizard opens, so wait for
// the probe (syncSummaryRuntimeCheckingPoll refreshes the snapshot) first.
async function openOnboardingWizardAfterDeviceCheck({ attempts = 60, delayMs = 200 } = {}) {
  const startupSettings = typeof loadSettings === 'function' ? loadSettings() : {};
  // A setup that was put off: its card needs to know whether a model is still missing.
  if (startupSettings.onboardingCompleted && startupSettings.onboardingOpenStep) void refreshTinyAsrEngineStatus().then(syncSetupResumeCard);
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

/** Starts the ticked add-ons and goes on. Main runs one after the other; neither waits for this window. */
function startSetupAddons() {
  const view = getOnboardingAddonsView(getOnboardingHardwareContext());
  if (!view) return;
  const picked = listPickedSetupAddons(view);
  onboardingAddonPicks = { diarization: false, summary: false };
  if (picked.includes('diarization')) void startOnboardingDiarizationSetup();
  if (picked.includes('summary')) void startOnboardingSummarySetup();
  goToOnboardingStep(onboardingWizardStepIndex + 1);
}

async function startOnboardingDiarizationSetup() {
  if (typeof withAiAddonSetupAction !== 'function') return;
  await withAiAddonSetupAction('diarization', null, 'Setting up…', 'Speaker Identification setup', async () => {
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
    const message = getIpcErrorMessage(error, wasCancelled ? 'Summaries & Chat setup was canceled.' : 'Summaries & Chat setup failed. Try again here or in Settings > AI Add-ons.');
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
    onboardingCudaRecheckError = window.errorMessageHelpers.rawErrorText(error) || 'Couldn’t check GPU status.';
  } finally {
    onboardingCudaRechecking = false;
    renderOnboardingWizardIfOpen();
  }
}

async function triggerOnboardingMicPreflight() {
  await toggleMicPreflight(document.getElementById('onboarding-mic-select'));
}

function setupOnboardingWizardControls() {
  if (onboardingWizardListenersBound) return;
  onboardingWizardListenersBound = true;

  setupOnboardingLanguageControls();
  document.getElementById('onboarding-wizard-skip-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ restoreFocus: true });
  });
  document.getElementById('onboarding-wizard-back-btn')?.addEventListener('click', () => {
    goToOnboardingStep(onboardingWizardStepIndex - 1);
  });
  document.getElementById('onboarding-wizard-next-btn')?.addEventListener('click', () => {
    goToOnboardingStep(onboardingWizardStepIndex + 1);
  });
  document.getElementById('onboarding-wizard-finish-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ finished: true, restoreFocus: true });
  });
  document.getElementById('onboarding-download-btn')?.addEventListener('click', (event) => {
    if (onboardingWizardSteps[onboardingWizardStepIndex]?.id === 'addons') startSetupAddons();
    else void pressSetupDownload(event);
  });
  for (const action of ['record', 'import']) {
    document.getElementById(`onboarding-start-${action}-btn`)?.addEventListener('click', () => startFromOnboarding(action));
  }
  document.getElementById('onboarding-finish-retry-btn')?.addEventListener('click', (event) => {
    void pressSetupDownload(event);
  });
  document.getElementById('onboarding-download-pause-btn')?.addEventListener('click', () => {
    void pauseSetupDownloads();
  });
  document.getElementById('onboarding-download-without-btn')?.addEventListener('click', () => {
    goToOnboardingStep(onboardingWizardStepIndex + 1);
  });
  document.getElementById('setup-resume-btn')?.addEventListener('click', (event) => {
    resumeOnboardingSetup(event.currentTarget);
  });

  document.getElementById('onboarding-cuda-recheck-btn')?.addEventListener('click', () => {
    void recheckOnboardingSystemCuda();
  });
  document.getElementById('onboarding-cuda-open-settings-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ restoreFocus: false });
    if (typeof openSettingsAtAiAddons === 'function') {
      openSettingsAtAiAddons();
    } else if (typeof activateTab === 'function') {
      activateTab('settings');
    }
  });

  for (const feature of ['diarization', 'summary']) {
    const box = document.getElementById(`onboarding-${feature}-pick`);
    box?.addEventListener('change', () => {
      onboardingAddonPicks[feature] = box.checked;
      renderOnboardingWizard();
    });
  }
  for (const id of ['cuda-details', 'audio-details', 'diarization-details', 'summary-details', 'finish-setup']) {
    const summary = document.getElementById(`onboarding-${id}`)?.querySelector?.('summary');
    const chevron = summary && typeof createDisclosureChevron === 'function' ? createDisclosureChevron() : null;
    if (chevron) summary.prepend(chevron);
  }
  document.getElementById('onboarding-diarization-cancel-btn')?.addEventListener('click', () => {
    void cancelOnboardingDiarizationSetup();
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

  for (const mode of SETUP_CAPTURE_MODES) {
    document.getElementById(`onboarding-capture-${mode}`)?.addEventListener('change', () => {
      saveSettings({ defaultCaptureMode: mode });
      if (mode === 'desktop-only' && typeof stopMicPreflight === 'function') {
        void stopMicPreflight({ retainResult: false });
      }
      if (typeof syncRecordingAndExportSettingsControls === 'function') {
        syncRecordingAndExportSettingsControls();
      }
      renderOnboardingSettingsStep();
    });
  }

  document.getElementById('settings-rerun-onboarding-btn')?.addEventListener('click', (event) => {
    const btn = event.currentTarget;
    if (typeof refreshHomeAiAddonPrompt === 'function') {
      void refreshHomeAiAddonPrompt();
    }
    openOnboardingWizard({ mode: 'rerun', triggerElement: btn });
  });
}
