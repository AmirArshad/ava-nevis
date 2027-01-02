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
/** The add-ons that a person ticked, for this run of the set-up. */
let onboardingAddonPicks = { diarization: false, summary: false };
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
      clone.textContent = getSetupMicLabel(opt, options);
      if (opt.dataset?.deviceName) clone.dataset.deviceName = opt.dataset.deviceName;
      if (opt.dataset?.hostApi) clone.dataset.hostApi = opt.dataset.hostApi;
      if (opt.dataset?.isDefault) clone.dataset.isDefault = opt.dataset.isDefault;
      if (opt.dataset?.sampleRate) clone.dataset.sampleRate = opt.dataset.sampleRate;
      return clone;
    }));
  }
  modalSelect.value = String(mainMic.value || '');
  const shown = Array.from(modalSelect.options || []).find((opt) => opt.value === modalSelect.value);
  const rate = Number(shown?.dataset?.sampleRate) || 0;
  document.getElementById('onboarding-audio-details').hidden = !rate;
  document.getElementById('onboarding-audio-name').textContent = rate ? shown.textContent : '';
  document.getElementById('onboarding-audio-rate').textContent = rate ? `${rate.toLocaleString('en-US')} Hz` : '';
}

const SAMPLE_RATE_END = /\s*\(\d+ Hz\)/;

/** The name of a microphone without its rate, which stands in "Audio details", unless the rate tells two apart. */
function getSetupMicLabel(option, options) {
  const label = option.textContent.replace(SAMPLE_RATE_END, '');
  return options.some((other) => other !== option && other.textContent.replace(SAMPLE_RATE_END, '') === label) ? option.textContent : label;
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

  const badge = document.getElementById('onboarding-cuda-badge');
  badge.textContent = view.badgeText;
  badge.classList.toggle('is-warning', view.badgeTone === 'warning');
  document.getElementById('onboarding-cuda-card').textContent = view.cardLine;
  document.getElementById('onboarding-cuda-details').hidden = view.components.length === 0;

  const compEl = document.getElementById('onboarding-cuda-components');
  if (compEl) {
    const frag = document.createDocumentFragment();
    for (const item of view.components || []) {
      const row = document.createElement('div');
      row.className = 'setup-detail-row';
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

  const bodyEl = document.getElementById('onboarding-cuda-guidance-body');
  if (bodyEl) {
    bodyEl.textContent = view.guidanceBody || '';
    setErrorDetailsAfter(bodyEl, view.guidanceDetails);
  }

  const linksEl = document.getElementById('onboarding-cuda-links');
  if (linksEl) {
    renderOfficialGuidanceLinks(linksEl, view.links || []);
    linksEl.hidden = !view.links || view.links.length === 0;
  }

  setSetupLine('onboarding-cuda-speaker-note', view.speakerNote);
  setSetupLine('onboarding-cuda-legacy-note', view.legacyCudaNote);

  const recheckBtn = document.getElementById('onboarding-cuda-recheck-btn');
  if (recheckBtn) {
    recheckBtn.hidden = !view.showRecheckButton;
    recheckBtn.disabled = Boolean(view.recheckDisabled);
    recheckBtn.textContent = view.recheckButtonLabel || 'Re-check graphics software (CUDA)';
  }

  const openSettingsBtn = document.getElementById('onboarding-cuda-open-settings-btn');
  if (openSettingsBtn) {
    openSettingsBtn.hidden = !view.showOpenSettingsLink;
  }
}

const SETUP_CAPTURE_MODES = Object.freeze(['mic-and-desktop', 'mic-only', 'desktop-only']);

function renderOnboardingSettingsStep() {
  syncOnboardingAudioDevices();
  const prefs = typeof normalizeSettingsPreferences === 'function'
    ? normalizeSettingsPreferences(loadSettings())
    : { defaultCaptureMode: 'mic-and-desktop' };
  for (const mode of SETUP_CAPTURE_MODES) {
    document.getElementById(`onboarding-capture-${mode}`).checked = mode === (prefs.defaultCaptureMode || 'mic-and-desktop');
  }
  document.getElementById('onboarding-mic-section').hidden = prefs.defaultCaptureMode === 'desktop-only';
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

/** The state beside an add-on's name. What can be downloaded needs no mark, and an add-on that cannot run says why below. */
function setSetupAddonMark(el, view) {
  if (!el) return;
  const tone = view.statusTone === 'ready' ? 'using' : view.statusTone === 'active' ? 'busy'
    : (view.statusTone === 'warning' ? 'warning' : '');
  el.hidden = !tone;
  if (!tone || el.dataset.mark === `${tone}:${view.statusBadge}`) return;
  el.dataset.mark = `${tone}:${view.statusBadge}`;
  el.className = `language-mark is-${tone}`;
  const icon = createMarkIcon(tone === 'using' ? 'using' : tone === 'warning' ? 'warning' : 'needed');
  const text = document.createElement('span');
  text.textContent = view.statusBadge;
  el.replaceChildren(icon, text);
}

/** The box of an add-on: ticked by the person, or ticked and fixed when it is there or on its way. */
function renderSetupAddonPick(feature, view, facts) {
  const box = document.getElementById(`onboarding-${feature}-pick`);
  if (!box) return 0;
  const isOffered = Boolean(view.showSetupButton);
  const isThere = !isOffered && Boolean(view.isBusy || view.isReady);
  box.disabled = !isOffered;
  box.checked = isThere || (isOffered && onboardingAddonPicks[feature] === true);
  const bytes = isOffered && Number.isFinite(facts?.totalBytes) ? facts.totalBytes : 0;
  const size = document.getElementById(`onboarding-${feature}-size`);
  if (size) size.textContent = (bytes && window.downloadFactsHelpers.formatDownloadSize(bytes)) || '';
  return box.checked && isOffered ? bytes : 0;
}

/** The source and licence of the download, inside the add-on's own disclosure. */
function renderSetupAddonFacts(feature, name, facts, offered, errorDetails = '') {
  const holder = document.getElementById(`onboarding-${feature}-download-facts`);
  if (!holder) return;
  const shown = offered ? facts : null;
  const signature = JSON.stringify([shown, name, errorDetails]);
  if (holder.dataset.signature === signature) return;
  holder.dataset.signature = signature;
  // As on the downloads step, the technical text of a failure comes first, so there is one "Details".
  holder.replaceChildren(...[createErrorDetails(errorDetails), ...buildDownloadDetailNodes(shown, { name })].filter(Boolean));
}

function renderSetupAddonLine(id, text, isHidden) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text || '';
  el.hidden = isHidden || !text;
}

/** Add-ons that download now, so that their end is said once to a screen reader. */
const busySetupAddons = new Set();

function announceSetupAddonEnd(feature, name, view) {
  if (view.progress.visible) {
    busySetupAddons.add(feature);
    return;
  }
  if (!busySetupAddons.delete(feature) || view.statusBadge !== 'Ready') return;
  const output = document.getElementById('onboarding-download-announcer');
  if (output) output.textContent = `${name}: Ready.`;
}

/** As on the downloads step: one still line for both add-ons, and the top bar shows how far they are. */
function renderSetupAddonsNote(views) {
  const running = views.map((view) => view.progress).filter((progress) => progress.visible);
  setSetupLine('onboarding-addons-note', running.length === 0 ? '' : (running.every((progress) => progress.isStopping) ? 'Stopping…' : SETUP_BACKGROUND_TEXT));
}

function renderSetupAddonCancel(feature, view) {
  const button = document.getElementById(`onboarding-${feature}-cancel-btn`);
  if (!button) return;
  button.hidden = !view.showCancelButton;
  button.disabled = Boolean(view.cancelDisabled);
  button.textContent = view.cancelButtonLabel || 'Cancel';
}

/** Draws the step and answers what the buttons below it offer. */
function renderOnboardingAddonsStep(view) {
  if (!view) return null;
  // ---- Speaker Identification ----
  const d = view.diarization;
  setSetupAddonMark(document.getElementById('onboarding-diarization-badge'), d);
  renderSetupAddonLine('onboarding-diarization-download-note', d.downloadNote, !d.isEligible || d.isReady);
  renderSetupAddonLine('onboarding-diarization-requirement', `Unavailable here. ${d.requirementText}`, d.isEligible);
  renderSetupAddonLine('onboarding-diarization-error', d.errorText, false);
  renderSetupAddonsNote([d, view.summary]);
  announceSetupAddonEnd('diarization', 'Speaker Identification', d);
  renderSetupAddonCancel('diarization', d);
  renderSetupAddonFacts('diarization', 'Speaker Identification', d.downloadFacts, d.showSetupButton, d.errorDetails);
  const dDetails = document.getElementById('onboarding-diarization-details');
  if (dDetails) dDetails.hidden = !d.isEligible || d.isReady;
  const dBytes = renderSetupAddonPick('diarization', d, d.downloadFacts);

  // ---- Summaries & Chat + Inline Model Picker ----
  const s = view.summary;
  onboardingSelectedSummaryModelId = s.selectedModelId || '';
  setSetupAddonMark(document.getElementById('onboarding-summary-badge'), s);
  renderSetupAddonLine('onboarding-summary-installed-note', s.isReady && s.installedModelName
    ? 'Ready on this computer. Manage models in Settings > AI Add-ons.' : '', false);
  renderSetupAddonLine('onboarding-summary-requirement', `Unavailable here. ${s.requirementText}`, s.isEligible && !s.memoryInsufficient && !s.storageInsufficient);
  renderSetupModelChoice(s);
  renderSetupAddonLine('onboarding-summary-error', s.errorText, false);
  setErrorDetailsAfter(document.getElementById('onboarding-summary-error'), s.errorDetails);
  announceSetupAddonEnd('summary', 'Summaries & Chat', s);
  renderSetupAddonCancel('summary', s);
  renderSetupAddonFacts('summary', s.selectedModelName || 'Summaries & Chat', s.downloadFacts, s.showSetupButton);
  const sDetails = document.getElementById('onboarding-summary-details');
  if (sDetails) sDetails.hidden = !s.isEligible || !s.modelOptions?.length;
  const sBytes = renderSetupAddonPick('summary', s, s.downloadFacts);

  const total = document.getElementById('onboarding-addons-total');
  if (total) total.hidden = dBytes + sBytes === 0;
  const totalSize = document.getElementById('onboarding-addons-total-size');
  if (totalSize) totalSize.textContent = window.downloadFactsHelpers.formatDownloadSize(dBytes + sBytes) || '';
  document.getElementById('onboarding-addons-free').textContent = describeSetupSpace();

  const isAnyPicked = listPickedSetupAddons(view).length > 0;
  return { download: isAnyPicked ? 'Download and continue' : '', onward: !isAnyPicked, pause: false, without: isAnyPicked };
}

/** The add-ons that the button below downloads. */
function listPickedSetupAddons(view) {
  return ['diarization', 'summary'].filter((feature) => onboardingAddonPicks[feature] === true && view[feature].showSetupButton);
}

/** What failed or waits on the last step. A screen reader hears each line once. */
function renderSetupProblems({ problems, paused, action }) {
  const lines = [...problems, paused].filter(Boolean);
  const box = document.getElementById('onboarding-finish-problems');
  box.hidden = lines.length === 0;
  box.classList.toggle('is-error', problems.length > 0);
  const again = document.getElementById('onboarding-finish-retry-btn');
  if (again.textContent !== action) again.textContent = action;
  again.hidden = !action;
  const list = document.getElementById('onboarding-finish-problem-list');
  const signature = JSON.stringify(lines);
  if (list.dataset.signature !== signature) {
    list.dataset.signature = signature;
    list.replaceChildren(...lines.map((text) => createLanguageElement('p', '', text)));
  }
  const news = lines.filter((text) => !setupDownloads.announced.has(text));
  setupDownloads.announced = new Set(lines);
  if (news.length) document.getElementById('onboarding-download-announcer').textContent = news.join(' ');
}

/** The models that transcribe the chosen languages, and what Parakeet v3 runs on. */
function listSetupModelNames(settings, context) {
  const device = describeSetupDevice();
  return window.languageChoiceHelpers.listUsedModels(settings, context).map(({ engine, modelId }) => {
    const name = window.languageModelHelpers.getModelName(modelId);
    return engine === ENGINE_PARAKEET && device ? `${name} (${device === 'Processor' ? 'processor' : device})` : name;
  });
}

function renderOnboardingFinishStep(ctx) {
  if (typeof buildOnboardingFinishStepView !== 'function') return;
  const mainMic = typeof micSelect !== 'undefined' && micSelect ? micSelect : document.getElementById('mic-select');
  const selectedOpt = mainMic && mainMic.options && mainMic.selectedIndex >= 0 ? mainMic.options[mainMic.selectedIndex] : null;
  const settings = getLanguagePreferences();
  const context = getLanguageContext();

  const { models } = describeSetupDownloads();
  // Else a screen reader finds what the downloads step said last, for example a download that has ended.
  announceSetupStates(models);
  const view = buildOnboardingFinishStepView({
    models: models.map((model) => ({ ...model.row, names: listSetupNames(model) })),
    isPaused: isSetupDownloadPaused(),
    shortage: describeMissingSpace(models.map((model) => ({ ...model, facts: getSetupModelFacts(model.row) }))),
    addonsView: getOnboardingAddonsView(ctx),
    selectedMicId: String(mainMic?.value || ''),
    selectedMicName: String(selectedOpt?.dataset?.deviceName || selectedOpt?.textContent || '').trim(),
    defaultCaptureMode: normalizeSettingsPreferences(loadSettings()).defaultCaptureMode,
    languageNames: window.languageChoiceHelpers.getChosenLanguages(settings, context)
      .map((code) => window.languageModelHelpers.getLanguageName(code)),
    modelNames: listSetupModelNames(settings, context),
    startSentence: window.languagePageHelpers.describeStart(settings, context),
  });

  setSetupLine('onboarding-finish-note', view.note);
  renderSetupProblems(view);
  document.getElementById('onboarding-finish-languages').textContent = view.languages;
  document.getElementById('onboarding-finish-start').textContent = view.start;
  document.getElementById('onboarding-finish-audio').textContent = view.audio;
  document.getElementById('onboarding-finish-transcription').textContent = view.transcription;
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
  else if (activeStep.id === 'addons') buttons = renderOnboardingAddonsStep(getOnboardingAddonsView(ctx));
  else if (activeStep.id === 'finish') renderOnboardingFinishStep(ctx);

  renderOnboardingFooter(activeStep.id, idx, buttons);
  restoreOnboardingFocus(modal, focusedEl, focusKey);
  syncSetupResumeCard();
}

/** The buttons below the step. `buttons` is what the downloads and add-ons steps offer, or null on the other steps. */
function renderOnboardingFooter(stepId, idx, buttons) {
  const isLast = idx === onboardingWizardSteps.length - 1;
  const show = (id, isShown, label) => {
    const button = document.getElementById(id);
    if (!button) return;
    button.hidden = !isShown;
    if (label) button.textContent = label;
  };
  show('onboarding-wizard-back-btn', idx > 0);
  // The last step ends with "Finish"; Escape and a click outside still put the set-up off.
  show('onboarding-wizard-skip-btn', !isLast, onboardingWizardMode === 'rerun' ? 'Close' : 'Set up later');
  show('onboarding-download-without-btn', Boolean(buttons?.without));
  const isStopping = buttons?.pause === 'stopping';
  show('onboarding-download-pause-btn', Boolean(buttons?.pause), isStopping ? 'Stopping…' : 'Pause');
  // It keeps the focus until the download has ended.
  document.getElementById('onboarding-download-pause-btn')?.setAttribute('aria-disabled', String(isStopping));
  show('onboarding-download-btn', Boolean(buttons?.download), buttons?.download);
  show('onboarding-wizard-next-btn', !isLast && (!buttons || buttons.onward));
  show('onboarding-wizard-finish-btn', isLast);
  // The line that says that it goes on is read with the button.
  const describe = (id, isDescribed) => {
    const button = document.getElementById(id);
    if (isDescribed) button?.setAttribute('aria-describedby', 'onboarding-download-paused');
    else button?.removeAttribute('aria-describedby');
  };
  describe('onboarding-download-btn', buttons?.download === 'Resume');
  const download = document.getElementById('onboarding-download-btn');
  if (download) {
    download.disabled = buttons?.download === 'Checking…';
    // While a download runs, "Continue" is the main button.
    download.classList.toggle('btn-primary', !buttons?.pause);
    download.classList.toggle('btn-secondary', Boolean(buttons?.pause));
  }
  const next = document.getElementById('onboarding-wizard-next-btn');
  if (next) next.disabled = stepId === 'languages' && !setupLanguageDraft?.codes.length;
}
