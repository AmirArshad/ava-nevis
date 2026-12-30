// The onboarding wizard: its state and how each step is drawn.

// ============================================================================
// Guided First-Launch Onboarding Wizard (Explicit Downloads, Store-Safe)
// ============================================================================

let onboardingWizardOpen = false;
let onboardingWizardMode = 'first-launch';
let onboardingWizardSteps = [];
let onboardingWizardStepIndex = 0;
let onboardingWizardTriggerEl = null;
let unlockBehindOnboardingWizard = null;
let onboardingSelectedSummaryModelId = '';
let onboardingCudaRechecking = false;
let onboardingCudaRecheckError = '';
let onboardingWizardListenersBound = false;

function getOnboardingHardwareContext() {
  const hasPromptCtx = typeof homePromptContext !== 'undefined' && homePromptContext;
  const isStoreBuild = Boolean(
    typeof cachedDistributionMode !== 'undefined'
    && cachedDistributionMode
    && cachedDistributionMode.isStoreBuild,
  );
  return {
    platform: typeof getRendererPlatform === 'function' ? getRendererPlatform() : '',
    arch: hasPromptCtx && homePromptContext.arch ? homePromptContext.arch : '',
    isStoreBuild,
    hasNvidiaGpu: Boolean(hasPromptCtx && homePromptContext.hasNvidiaGpu),
    gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
    cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
    systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
    parakeetStatus: typeof parakeetEngineStatus !== 'undefined' ? parakeetEngineStatus : null,
    parakeetCudaStatus: typeof parakeetCudaMigrationStatus !== 'undefined' ? parakeetCudaMigrationStatus : null,
    qwenStatus: typeof qwenEngineStatus !== 'undefined' ? qwenEngineStatus : null,
    aiStatus: typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null,
  };
}

function getOnboardingModalFocusableElements(modal) {
  if (!modal || typeof modal.querySelectorAll !== 'function') return [];
  const root = modal.querySelector('.onboarding-wizard-content') || modal;
  const selector = 'button:not([disabled]), select:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
  return Array.from(root.querySelectorAll(selector)).filter((el) => {
    if (!el || el.hidden) return false;
    let node = el;
    while (node && node !== root) {
      if (node.hidden) return false;
      if (node.inert || (typeof node.hasAttribute === 'function' && node.hasAttribute('inert'))) return false;
      if (node.classList && node.classList.contains('hidden')) return false;
      node = node.parentElement;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) {
        return false;
      }
    }
    return true;
  });
}

function setOnboardingBadge(el, label, tone) {
  if (!el) return;
  el.textContent = label || '';
  el.classList.remove('enabled', 'disabled', 'installing');
  if (tone === 'ready') el.classList.add('enabled');
  else if (tone === 'active') el.classList.add('installing');
  // 'disabled' is the amber warning style. Optional and unavailable items keep the neutral badge.
  else if (tone === 'warning') el.classList.add('disabled');
}

function announceOnboardingStep(steps, index) {
  const liveEl = document.getElementById('onboarding-wizard-live');
  if (!liveEl) return;
  const text = typeof buildOnboardingStepAnnouncement === 'function'
    ? buildOnboardingStepAnnouncement(steps, index)
    : '';
  liveEl.textContent = '';
  if (text) {
    setTimeout(() => {
      if (onboardingWizardOpen && liveEl) {
        liveEl.textContent = text;
      }
    }, 20);
  }
}

function syncOnboardingAudioDevices() {
  const modalSelect = document.getElementById('onboarding-mic-select');
  const mainMic = typeof micSelect !== 'undefined' && micSelect ? micSelect : document.getElementById('mic-select');
  if (!modalSelect || !mainMic || !mainMic.options) return;

  // Each progress message of a download comes through here. New entries would close an open list.
  const options = Array.from(mainMic.options);
  const key = JSON.stringify(options.map((opt) => [String(opt.value), opt.textContent, opt.dataset]));
  if (modalSelect.dataset.devices !== key) {
    modalSelect.dataset.devices = key;
    modalSelect.replaceChildren(...options.map((opt) => {
      const clone = document.createElement('option');
      clone.value = String(opt.value);
      clone.textContent = opt.textContent;
      if (opt.dataset?.deviceName) clone.dataset.deviceName = opt.dataset.deviceName;
      if (opt.dataset?.hostApi) clone.dataset.hostApi = opt.dataset.hostApi;
      if (opt.dataset?.isDefault) clone.dataset.isDefault = opt.dataset.isDefault;
      return clone;
    }));
  }
  modalSelect.value = String(mainMic.value || '');
}

function syncOnboardingMicPreflightState(snapshot) {
  const btn = document.getElementById('onboarding-mic-preflight-btn');
  const statusEl = document.getElementById('onboarding-mic-preflight-status');
  const meterFill = document.getElementById('onboarding-mic-preflight-meter-fill');
  const textEl = document.getElementById('onboarding-mic-preflight-text');
  if (!btn || !statusEl) return;

  const snap = snapshot || { state: 'idle', active: false, meterRatio: 0, message: '', detailMessage: '' };
  const active = typeof isMicPreflightActiveState === 'function'
    ? isMicPreflightActiveState(snap)
    : Boolean(snap.active);
  const state = snap.state || 'idle';
  const captureMode = typeof getDefaultCaptureMode === 'function' ? getDefaultCaptureMode() : 'mic-and-desktop';
  const isDesktopOnly = captureMode === 'desktop-only';
  const modalMic = document.getElementById('onboarding-mic-select');
  const hasMic = Boolean(modalMic && String(modalMic.value || '').trim() !== '');

  btn.textContent = active ? 'Stop test' : 'Test mic';
  btn.classList.toggle('is-active', active);
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  btn.disabled = isDesktopOnly || !hasMic || recordingState !== 'idle';

  const showStatus = !isDesktopOnly && state !== 'idle';
  statusEl.hidden = !showStatus;
  statusEl.dataset.state = state;
  if (meterFill && meterFill.style) {
    const ratio = active && typeof snap.meterRatio === 'number' && Number.isFinite(snap.meterRatio)
      ? Math.max(0, Math.min(1, snap.meterRatio))
      : 0;
    meterFill.style.transform = `scaleX(${ratio.toFixed(4)})`;
  }
  if (textEl) {
    textEl.textContent = state === 'idle' ? '' : (snap.message || '');
  }
}

function renderOnboardingCudaStep(ctx) {
  if (typeof buildOnboardingCudaStepView !== 'function') return;
  const view = buildOnboardingCudaStepView({
    ...ctx,
    isRechecking: onboardingCudaRechecking,
    recheckError: onboardingCudaRecheckError,
  });

  setOnboardingBadge(document.getElementById('onboarding-cuda-badge'), view.badgeText, view.badgeTone);
  const summaryEl = document.getElementById('onboarding-cuda-summary');
  if (summaryEl) summaryEl.textContent = view.summary || '';

  const compEl = document.getElementById('onboarding-cuda-components');
  if (compEl) {
    const frag = document.createDocumentFragment();
    for (const item of view.components || []) {
      const row = document.createElement('div');
      row.className = 'onboarding-kv-row';
      const label = document.createElement('span');
      label.className = 'onboarding-kv-label';
      label.textContent = item.label;
      const value = document.createElement('span');
      value.className = `onboarding-kv-value${item.tone === 'success' ? ' is-success' : (item.tone === 'warning' ? ' is-warning' : '')}`;
      // The GPU and its driver are values and are set in the typed face; the other rows are states.
      if (item.id === 'gpu' || item.id === 'driver') value.classList.add('is-typed');
      value.textContent = item.detail ? `${item.value} (${item.detail})` : item.value;
      row.appendChild(label);
      row.appendChild(value);
      frag.appendChild(row);
    }
    compEl.replaceChildren(frag);
  }

  const titleEl = document.getElementById('onboarding-cuda-guidance-title');
  const bodyEl = document.getElementById('onboarding-cuda-guidance-body');
  if (titleEl) titleEl.textContent = view.guidanceTitle || '';
  if (bodyEl) {
    bodyEl.textContent = view.guidanceBody || '';
    setErrorDetailsAfter(bodyEl, view.guidanceDetails);
  }

  const linksEl = document.getElementById('onboarding-cuda-links');
  if (linksEl) {
    renderOfficialGuidanceLinks(linksEl, view.links || []);
    linksEl.hidden = !view.links || view.links.length === 0;
  }

  const legacyEl = document.getElementById('onboarding-cuda-legacy-note');
  if (legacyEl) {
    legacyEl.textContent = view.legacyCudaNote || '';
    legacyEl.hidden = !view.legacyCudaNote;
  }

  const recheckBtn = document.getElementById('onboarding-cuda-recheck-btn');
  if (recheckBtn) {
    recheckBtn.hidden = !view.showRecheckButton;
    recheckBtn.disabled = Boolean(view.recheckDisabled);
    recheckBtn.textContent = view.recheckButtonLabel || 'Re-check system CUDA';
  }

  const openSettingsBtn = document.getElementById('onboarding-cuda-open-settings-btn');
  if (openSettingsBtn) {
    openSettingsBtn.hidden = !view.showOpenSettingsLink;
  }
}

function renderOnboardingSettingsStep() {
  syncOnboardingAudioDevices();
  const prefs = typeof normalizeSettingsPreferences === 'function'
    ? normalizeSettingsPreferences(loadSettings())
    : { defaultCaptureMode: 'mic-and-desktop' };
  const captureEl = document.getElementById('onboarding-capture-mode');
  if (captureEl) {
    captureEl.value = prefs.defaultCaptureMode || 'mic-and-desktop';
  }
  syncOnboardingMicPreflightState(typeof micPreflightSnapshot !== 'undefined' ? micPreflightSnapshot : null);
}

function getOnboardingAddonsView(ctx) {
  if (typeof buildOnboardingAddonsStepView !== 'function') return null;
  return buildOnboardingAddonsStepView({
    ...ctx,
    diarizationProgress: typeof aiAddonDownloadState !== 'undefined' ? aiAddonDownloadState.diarization : null,
    summaryProgress: typeof aiAddonDownloadState !== 'undefined' ? aiAddonDownloadState.summary : null,
    selectedSummaryModelId: onboardingSelectedSummaryModelId,
    suggestedSummaryModelId: window.recordingLanguageHelpers.suggestSummaryModel(ctx.aiStatus?.summaryLibrary, loadSettings()).modelId,
    formatBytes,
  });
}

function renderOnboardingAddonsStep(view) {
  if (!view) return;
  // ---- Speaker Identification ----
  const d = view.diarization;
  setOnboardingBadge(document.getElementById('onboarding-diarization-badge'), d.statusBadge, d.statusTone);
  const dNote = document.getElementById('onboarding-diarization-download-note');
  syncWizardDownloadFacts(dNote, 'onboarding-diarization-setup-btn', {
    key: 'onboarding-diarization', name: 'Speaker Identification', facts: d.downloadFacts, offered: Boolean(d.showSetupButton),
  });
  if (dNote) {
    dNote.textContent = d.downloadNote || '';
    dNote.hidden = !d.isEligible || d.isReady || !d.downloadNote;
  }
  const dReq = document.getElementById('onboarding-diarization-requirement');
  if (dReq) {
    dReq.textContent = d.requirementText || '';
    dReq.hidden = d.isEligible || !d.requirementText;
  }
  const dErr = document.getElementById('onboarding-diarization-error');
  if (dErr) {
    dErr.textContent = d.errorText || '';
    dErr.hidden = !d.errorText;
    setErrorDetailsAfter(dErr, d.errorDetails);
  }
  const dProg = document.getElementById('onboarding-diarization-progress');
  const dTrack = document.getElementById('onboarding-diarization-progress-track');
  const dBar = document.getElementById('onboarding-diarization-progress-bar');
  const dProgText = document.getElementById('onboarding-diarization-progress-text');
  if (dProg) dProg.hidden = !d.progress.visible;
  if (dBar) {
    dBar.classList.toggle('is-indeterminate', d.progress.percent == null);
    dBar.style.width = d.progress.percent == null ? '28%' : `${d.progress.percent}%`;
  }
  if (dTrack) {
    if (d.progress.percent == null) dTrack.removeAttribute('aria-valuenow');
    else dTrack.setAttribute('aria-valuenow', String(d.progress.percent));
  }
  if (dProgText) dProgText.textContent = d.progress.text || '';

  const dSetupBtn = document.getElementById('onboarding-diarization-setup-btn');
  if (dSetupBtn) {
    dSetupBtn.hidden = !d.showSetupButton;
    dSetupBtn.disabled = Boolean(d.setupDisabled);
    dSetupBtn.textContent = d.buttonLabel || 'Set up Speaker Identification';
  }
  const dCancelBtn = document.getElementById('onboarding-diarization-cancel-btn');
  if (dCancelBtn) {
    dCancelBtn.hidden = !d.showCancelButton;
    dCancelBtn.disabled = Boolean(d.cancelDisabled);
    dCancelBtn.textContent = d.cancelButtonLabel || 'Cancel';
  }

  // ---- Summaries & Chat + Inline Model Picker ----
  const s = view.summary;
  onboardingSelectedSummaryModelId = s.selectedModelId || '';
  setOnboardingBadge(document.getElementById('onboarding-summary-badge'), s.statusBadge, s.statusTone);

  const sInstalled = document.getElementById('onboarding-summary-installed-note');
  if (sInstalled) {
    sInstalled.textContent = s.isReady && s.installedModelName
      ? `Installed: ${s.installedModelName}. Manage models in Settings > AI Add-ons.`
      : '';
    sInstalled.hidden = !(s.isReady && s.installedModelName);
  }

  const sReq = document.getElementById('onboarding-summary-requirement');
  if (sReq) {
    sReq.textContent = s.requirementText || '';
    sReq.hidden = (s.isEligible && !s.memoryInsufficient && !s.storageInsufficient) || !s.requirementText;
  }

  renderSetupModelChoice(s);
  const sActionRow = document.getElementById('onboarding-summary-action-row');
  if (sActionRow) sActionRow.hidden = !s.showSetupButton && !s.isBusy && !s.errorText;

  const sErr = document.getElementById('onboarding-summary-error');
  if (sErr) {
    sErr.textContent = s.errorText || '';
    sErr.hidden = !s.errorText;
    setErrorDetailsAfter(sErr, s.errorDetails);
  }

  const sProg = document.getElementById('onboarding-summary-progress');
  const sTrack = document.getElementById('onboarding-summary-progress-track');
  const sBar = document.getElementById('onboarding-summary-progress-bar');
  const sProgText = document.getElementById('onboarding-summary-progress-text');
  if (sProg) sProg.hidden = !s.progress.visible;
  if (sBar) {
    sBar.classList.toggle('is-indeterminate', s.progress.percent == null);
    sBar.style.width = s.progress.percent == null ? '28%' : `${s.progress.percent}%`;
  }
  if (sTrack) {
    if (s.progress.percent == null) sTrack.removeAttribute('aria-valuenow');
    else sTrack.setAttribute('aria-valuenow', String(s.progress.percent));
  }
  if (sProgText) sProgText.textContent = s.progress.text || '';

  const sSetupBtn = document.getElementById('onboarding-summary-setup-btn');
  if (sSetupBtn) {
    sSetupBtn.hidden = !s.showSetupButton;
    sSetupBtn.disabled = Boolean(s.setupDisabled);
    sSetupBtn.textContent = s.buttonLabel || 'Set up Summaries & Chat';
  }
  const sCancelBtn = document.getElementById('onboarding-summary-cancel-btn');
  if (sCancelBtn) {
    sCancelBtn.hidden = !s.showCancelButton;
    sCancelBtn.disabled = Boolean(s.cancelDisabled);
    sCancelBtn.textContent = s.cancelButtonLabel || 'Cancel';
  }
}

function renderOnboardingFinishStep(ctx) {
  if (typeof buildOnboardingFinishStepView !== 'function') return;
  const mainMic = typeof micSelect !== 'undefined' && micSelect ? micSelect : document.getElementById('mic-select');
  const selectedOpt = mainMic && mainMic.options && mainMic.selectedIndex >= 0 ? mainMic.options[mainMic.selectedIndex] : null;
  const selectedMicName = selectedOpt ? String(selectedOpt.textContent || '').trim() : '';
  const prefs = typeof normalizeSettingsPreferences === 'function'
    ? normalizeSettingsPreferences(loadSettings())
    : { defaultCaptureMode: 'mic-and-desktop' };

  const used = window.languageChoiceHelpers.listUsedModels(getLanguagePreferences(), getLanguageContext());
  const view = buildOnboardingFinishStepView({
    models: used.map(({ modelId }) => getModelRow(modelId)),
    addonsView: getOnboardingAddonsView(ctx),
    selectedMicId: String(mainMic?.value || ''),
    selectedMicName,
    defaultCaptureMode: prefs.defaultCaptureMode,
    recordingLanguages: loadSettings().recordingLanguages,
  });

  const bgNote = document.getElementById('onboarding-finish-downloads-note');
  if (bgNote) {
    bgNote.textContent = view.backgroundDownloadsNote || '';
    bgNote.hidden = !view.hasBackgroundDownloads;
  }

  // Rows that say the same stay as they are, so the focus on a button in them stays too.
  const listEl = document.getElementById('onboarding-finish-summary-list');
  const itemsKey = JSON.stringify(view.items);
  if (listEl && listEl.dataset.items !== itemsKey) {
    listEl.dataset.items = itemsKey;
    const frag = document.createDocumentFragment();
    for (const item of view.items || []) {
      const row = document.createElement('div');
      row.className = 'onboarding-finish-item';
      row.setAttribute('role', 'listitem');
      row.dataset.finishItem = item.id;
      const copy = document.createElement('div');
      copy.className = 'onboarding-finish-copy';
      const label = document.createElement('span');
      label.className = 'onboarding-finish-label';
      label.textContent = item.label;
      const detail = document.createElement('span');
      detail.className = 'onboarding-finish-detail';
      detail.textContent = item.detail;
      copy.appendChild(label);
      copy.appendChild(detail);
      row.appendChild(copy);
      if (item.status) {
        const badge = document.createElement('span');
        badge.className = 'setting-badge';
        setOnboardingBadge(badge, item.status, item.tone);
        row.appendChild(badge);
      }
      frag.appendChild(row);
    }
    listEl.replaceChildren(frag);
  }

  const finishBtn = document.getElementById('onboarding-wizard-finish-btn');
  if (finishBtn) {
    finishBtn.textContent = view.finishButtonLabel || 'Start using AvaNevis';
  }
}

function renderOnboardingStepper(view) {
  const countEl = document.getElementById('onboarding-wizard-count');
  if (countEl) countEl.textContent = view.countText;
  const stepperEl = document.getElementById('onboarding-wizard-stepper');
  if (!stepperEl) return;
  stepperEl.replaceChildren(...view.items.map((step) => {
    const li = document.createElement('li');
    if (step.isCurrent) li.setAttribute('aria-current', 'step');
    if (step.isDone) li.className = 'is-done';
    const label = document.createElement('span');
    label.className = 'sr-only';
    label.textContent = step.label;
    li.appendChild(label);
    return li;
  }));
}

function renderOnboardingWizard() {
  const modal = document.getElementById('onboarding-wizard-modal');
  if (!modal || !onboardingWizardOpen) return;
  if (!Array.isArray(onboardingWizardSteps) || onboardingWizardSteps.length === 0) return;

  const idx = Math.max(0, Math.min(onboardingWizardSteps.length - 1, onboardingWizardStepIndex));
  onboardingWizardStepIndex = idx;
  const activeStep = onboardingWizardSteps[idx];
  const ctx = getOnboardingHardwareContext();
  const focusedEl = modal.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focusedEl?.dataset?.focusKey || '';

  renderOnboardingStepper(buildOnboardingStepperView(onboardingWizardSteps, idx));

  // Header title & description
  const titleEl = document.getElementById('onboarding-wizard-step-title');
  const descEl = document.getElementById('onboarding-wizard-step-desc');
  if (titleEl) titleEl.textContent = activeStep.title;
  if (descEl) {
    descEl.textContent = activeStep.description;
    descEl.hidden = !activeStep.description;
  }

  // Show only the active panel
  for (const panel of modal.querySelectorAll('.onboarding-step-panel')) {
    panel.hidden = panel.dataset.onboardingStep !== activeStep.id;
  }

  // Render active step content
  let buttons = null;
  if (activeStep.id === 'languages') renderSetupLanguages();
  else if (activeStep.id === 'downloads') buttons = renderSetupDownloads(ctx);
  else if (activeStep.id === 'settings') renderOnboardingSettingsStep();
  else if (activeStep.id === 'addons') renderOnboardingAddonsStep(getOnboardingAddonsView(ctx));
  else if (activeStep.id === 'finish') renderOnboardingFinishStep(ctx);

  renderOnboardingFooter(activeStep.id, idx, buttons);
  restoreOnboardingFocus(modal, focusedEl, focusKey);
  syncSetupResumeCard();
}

/** The buttons below the step. `buttons` is what the downloads step offers, or null on the other steps. */
function renderOnboardingFooter(stepId, idx, buttons) {
  const isLast = idx === onboardingWizardSteps.length - 1;
  const show = (id, isShown, label) => {
    const button = document.getElementById(id);
    if (!button) return;
    button.hidden = !isShown;
    if (label) button.textContent = label;
  };
  // A running download is stopped with Pause, or left alone with "Set up later".
  show('onboarding-wizard-back-btn', idx > 0 && !buttons?.pause);
  show('onboarding-download-without-btn', Boolean(buttons?.without));
  show('onboarding-download-pause-btn', Boolean(buttons?.pause));
  show('onboarding-download-btn', Boolean(buttons?.download), buttons?.download);
  show('onboarding-wizard-next-btn', !isLast && (!buttons || buttons.onward));
  show('onboarding-wizard-finish-btn', isLast);
  const download = document.getElementById('onboarding-download-btn');
  if (download) download.disabled = buttons?.download === 'Checking…';
  const next = document.getElementById('onboarding-wizard-next-btn');
  if (next) next.disabled = stepId === 'languages' && !setupLanguageDraft?.codes.length;
}
