// The onboarding wizard: its state and how each step is drawn.

// ============================================================================
// Guided First-Launch Onboarding Wizard (Explicit Downloads, Store-Safe)
// ============================================================================

let onboardingWizardOpen = false;
let onboardingWizardMode = 'first-launch';
let onboardingWizardSteps = [];
let onboardingWizardStepIndex = 0;
let onboardingWizardTriggerEl = null;
let onboardingWizardInertEls = [];
let onboardingSelectedParakeetAdapterId = '';
let onboardingSelectedEngineId = '';
let onboardingExpandedEngineId = null;
let onboardingSelectedQwenModelId = '';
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

  const fragment = document.createDocumentFragment();
  for (const opt of Array.from(mainMic.options)) {
    const clone = document.createElement('option');
    clone.value = String(opt.value);
    clone.textContent = opt.textContent;
    if (opt.dataset?.deviceName) clone.dataset.deviceName = opt.dataset.deviceName;
    if (opt.dataset?.isDefault) clone.dataset.isDefault = opt.dataset.isDefault;
    fragment.appendChild(clone);
  }
  modalSelect.replaceChildren(fragment);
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
  if (bodyEl) bodyEl.textContent = view.guidanceBody || '';

  const linksEl = document.getElementById('onboarding-cuda-links');
  if (linksEl) {
    if (typeof renderOfficialGuidanceLinks === 'function') {
      renderOfficialGuidanceLinks(linksEl, view.links || []);
    } else {
      linksEl.replaceChildren();
    }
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

function getOnboardingTranscriptionView(ctx) {
  if (typeof buildOnboardingTranscriptionStepView !== 'function') return null;
  return buildOnboardingTranscriptionStepView({
    ...ctx,
    selectedAdapterId: onboardingSelectedParakeetAdapterId,
    savedAdapterId: transcriptionEnginePreferences?.parakeet?.adapterId || '',
    setupBlocked: cudaMigrationUiState.busy,
    ...getParakeetSetupActivity(),
    error: typeof parakeetEngineOperationError !== 'undefined' ? parakeetEngineOperationError : '',
    formatBytes,
  });
}

function getOnboardingQwenView(ctx) {
  if (typeof buildOnboardingQwenStepView !== 'function') return null;
  return buildOnboardingQwenStepView({
    qwenStatus: ctx?.qwenStatus ?? (typeof qwenEngineStatus !== 'undefined' ? qwenEngineStatus : null),
    selectedModelId: onboardingSelectedQwenModelId,
    savedModelId: transcriptionEnginePreferences?.qwen3Asr?.modelId || '',
    operation: typeof qwenEngineOperation !== 'undefined' ? qwenEngineOperation : null,
    operationModelId: typeof qwenEngineOperationModelId !== 'undefined' ? qwenEngineOperationModelId : '',
    progress: typeof qwenSetupProgress !== 'undefined' ? qwenSetupProgress : null,
    error: typeof qwenEngineOperationError !== 'undefined' ? qwenEngineOperationError : '',
    cancelRequested: Boolean(typeof qwenSetupCancelRequested !== 'undefined' && qwenSetupCancelRequested),
    setupBlocked: Boolean(typeof cudaMigrationUiState !== 'undefined' && cudaMigrationUiState && cudaMigrationUiState.busy),
    formatBytes,
  });
}

function setOnboardingEngineDrawerState(card, trigger, drawer, { selected, expanded, disabled }) {
  if (!card || !trigger || !drawer) return;
  if (!expanded && typeof document !== 'undefined' && drawer.contains && drawer.contains(document.activeElement)) {
    trigger.focus?.({ preventScroll: true });
  }
  card.classList.toggle('is-selected', Boolean(selected));
  card.classList.toggle('is-expanded', Boolean(expanded));
  trigger.setAttribute('aria-pressed', selected ? 'true' : 'false');
  trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  trigger.disabled = Boolean(disabled);
  drawer.inert = !expanded;
  if (expanded) {
    drawer.removeAttribute?.('inert');
  } else {
    drawer.setAttribute?.('inert', '');
  }
}

function toggleOnboardingEngineCard(engineId) {
  const normalized = engineId === 'qwen3-asr' ? 'qwen3-asr' : 'parakeet';
  const parakeetBusy = Boolean(getParakeetSetupActivity()?.operation);
  const qwenBusy = Boolean(typeof qwenEngineOperation !== 'undefined' && qwenEngineOperation);
  if (parakeetBusy || qwenBusy) return;

  if (onboardingExpandedEngineId === normalized) {
    onboardingExpandedEngineId = null;
  } else {
    onboardingSelectedEngineId = normalized;
    onboardingExpandedEngineId = normalized;
    if (normalized === 'qwen3-asr' && qwenEngineStatus === null && typeof refreshQwen3AsrEngineStatus === 'function') {
      void refreshQwen3AsrEngineStatus();
    }
  }
  renderOnboardingWizard();
}

/** Which engine card is selected and open, and the Ready badges. A running setup selects its own engine. */
function renderOnboardingEngineCards(view, effectiveQwen) {
  const anyEngineBusy = Boolean(view.isBusy || (effectiveQwen && effectiveQwen.isBusy));
  if (typeof onboardingSelectedEngineId !== 'undefined' && typeof onboardingExpandedEngineId !== 'undefined') {
    if (view.isBusy) {
      onboardingSelectedEngineId = 'parakeet';
      onboardingExpandedEngineId = 'parakeet';
    } else if (effectiveQwen && effectiveQwen.isBusy) {
      onboardingSelectedEngineId = 'qwen3-asr';
      onboardingExpandedEngineId = 'qwen3-asr';
    }
  }

  const hasQuerySelector = typeof document !== 'undefined' && typeof document.querySelector === 'function';
  if (hasQuerySelector && typeof setOnboardingEngineDrawerState === 'function') {
    const parakeetCard = document.querySelector('#onboarding-step-transcription .onboarding-engine-card[data-engine="parakeet-v3"]');
    const parakeetTrigger = document.getElementById('onboarding-parakeet-trigger');
    const parakeetDrawer = document.getElementById('onboarding-parakeet-drawer');
    const qwenCard = document.querySelector('#onboarding-step-transcription .onboarding-engine-card[data-engine="qwen3-asr"]');
    const qwenTrigger = document.getElementById('onboarding-qwen-trigger');
    const qwenDrawer = document.getElementById('onboarding-qwen-drawer');
    const selectedEngine = typeof onboardingSelectedEngineId !== 'undefined' ? onboardingSelectedEngineId : '';
    const expandedEngine = typeof onboardingExpandedEngineId !== 'undefined' ? onboardingExpandedEngineId : null;

    setOnboardingEngineDrawerState(parakeetCard, parakeetTrigger, parakeetDrawer, {
      selected: selectedEngine === 'parakeet',
      expanded: expandedEngine === 'parakeet',
      disabled: anyEngineBusy,
    });
    setOnboardingEngineDrawerState(qwenCard, qwenTrigger, qwenDrawer, {
      selected: selectedEngine === 'qwen3-asr',
      expanded: expandedEngine === 'qwen3-asr',
      disabled: anyEngineBusy,
    });
  }

  const parakeetBadge = document.getElementById('onboarding-parakeet-badge');
  if (parakeetBadge) {
    parakeetBadge.hidden = !view.isReady;
    if (view.isReady) setOnboardingBadge(parakeetBadge, 'Ready', 'ready');
  }
  const qwenBadge = document.getElementById('onboarding-qwen-badge');
  if (qwenBadge) {
    const qwenReady = Boolean(effectiveQwen && effectiveQwen.anyReady);
    qwenBadge.hidden = !qwenReady;
    if (qwenReady) setOnboardingBadge(qwenBadge, 'Ready', 'ready');
  }
}

/** The CPU and GPU choice of Parakeet. */
function renderOnboardingParakeetVariants(variantsEl, view) {
  if (view.showVariantPicker && view.variants.length > 0) {
    const frag = document.createDocumentFragment();
    for (const variant of view.variants) {
      const label = document.createElement('label');
      label.className = `onboarding-radio-option${variant.selected ? ' is-selected' : ''}${view.isBusy ? ' is-disabled' : ''}`;
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'onboarding-parakeet-variant';
      radio.value = variant.adapterId;
      radio.checked = Boolean(variant.selected);
      radio.disabled = Boolean(view.isBusy || view.setupDisabled);
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        onboardingSelectedParakeetAdapterId = variant.adapterId;
        renderOnboardingWizard();
      });

      const copy = document.createElement('div');
      copy.className = 'onboarding-radio-copy';
      const head = document.createElement('div');
      head.className = 'onboarding-radio-head';
      const title = document.createElement('span');
      title.className = 'onboarding-radio-title';
      title.textContent = variant.label;
      const meta = document.createElement('span');
      meta.className = 'onboarding-radio-meta';
      const sizeSpan = document.createElement('span');
      sizeSpan.className = 'onboarding-pill';
      sizeSpan.textContent = variant.sizeLabel;
      meta.appendChild(sizeSpan);
      head.appendChild(title);
      head.appendChild(meta);

      const detail = document.createElement('span');
      detail.className = 'onboarding-radio-detail';
      detail.textContent = variant.detail;

      copy.appendChild(head);
      copy.appendChild(detail);
      label.appendChild(radio);
      label.appendChild(copy);
      frag.appendChild(label);
    }
    variantsEl.replaceChildren(frag);
    variantsEl.hidden = false;
  } else {
    variantsEl.replaceChildren();
    variantsEl.hidden = true;
  }
}

function renderOnboardingParakeetDrawer(view) {
  const parakeetReadyNote = document.getElementById('onboarding-parakeet-ready-note');
  if (parakeetReadyNote) {
    parakeetReadyNote.hidden = !view.isReady;
  }

  const variantTitleEl = document.getElementById('onboarding-parakeet-variant-title');
  if (variantTitleEl) {
    variantTitleEl.textContent = view.variantTitle || '';
    variantTitleEl.hidden = view.isReady || !view.variantTitle;
  }

  const variantDetailEl = document.getElementById('onboarding-parakeet-variant-detail');
  if (variantDetailEl) {
    variantDetailEl.textContent = view.variantDetail || '';
    variantDetailEl.hidden = !view.variantDetail || view.showVariantPicker;
  }

  const variantsEl = document.getElementById('onboarding-parakeet-variants');
  if (variantsEl) {
    renderOnboardingParakeetVariants(variantsEl, view);
  }

  const unsupportedEl = document.getElementById('onboarding-parakeet-unsupported');
  if (unsupportedEl) {
    unsupportedEl.textContent = view.unsupportedMessage || '';
    unsupportedEl.hidden = !view.isUnsupported;
  }

  const downloadSummaryEl = document.getElementById('onboarding-parakeet-download-summary');
  if (downloadSummaryEl) {
    downloadSummaryEl.textContent = view.downloadSummary || '';
    downloadSummaryEl.hidden = view.isUnsupported || view.isReady || !view.downloadSummary;
  }

  const gpuNoteEl = document.getElementById('onboarding-parakeet-gpu-note');
  if (gpuNoteEl) {
    gpuNoteEl.textContent = view.gpuNote || '';
    gpuNoteEl.hidden = !view.gpuNote;
  }

  const consentEl = document.getElementById('onboarding-parakeet-consent-note');
  if (consentEl) {
    consentEl.textContent = view.consentNote || '';
    consentEl.hidden = view.isUnsupported || view.isReady || !view.consentNote;
  }

  const errorEl = document.getElementById('onboarding-parakeet-error');
  if (errorEl) {
    errorEl.textContent = view.errorText || '';
    errorEl.hidden = !view.errorText;
  }

  const progressWrap = document.getElementById('onboarding-parakeet-progress');
  const progressTrack = document.getElementById('onboarding-parakeet-progress-track');
  const progressBar = document.getElementById('onboarding-parakeet-progress-bar');
  const progressText = document.getElementById('onboarding-parakeet-progress-text');
  if (progressWrap) progressWrap.hidden = !view.progress.visible;
  if (progressBar) {
    progressBar.classList.toggle('is-indeterminate', Boolean(view.progress.indeterminate));
    progressBar.style.width = view.progress.percent == null ? '28%' : `${view.progress.percent}%`;
  }
  if (progressTrack) {
    if (view.progress.percent == null) progressTrack.removeAttribute('aria-valuenow');
    else progressTrack.setAttribute('aria-valuenow', String(view.progress.percent));
  }
  if (progressText) progressText.textContent = view.progress.text || '';

  const setupBtn = document.getElementById('onboarding-parakeet-setup-btn');
  if (setupBtn) {
    setupBtn.hidden = !view.canSetup;
    setupBtn.disabled = Boolean(view.isBusy || view.setupDisabled);
    setupBtn.textContent = view.setupButtonLabel || 'Set up Parakeet';
    setupBtn.dataset.operation = view.setupOperation || 'install';
    // Setup runs on exactly the adapter whose size and device are shown next to this button.
    setupBtn.dataset.adapterId = view.selectedAdapterId || '';
    setupBtn.dataset.device = view.selectedDevice || '';
  }

  const cancelBtn = document.getElementById('onboarding-parakeet-cancel-btn');
  if (cancelBtn) {
    cancelBtn.hidden = !view.isBusy;
    cancelBtn.disabled = !view.canCancel;
    cancelBtn.textContent = view.cancelButtonLabel || 'Cancel';
  }
}

/** The Qwen model choice. Kept as it is while no model changed, so a focused radio keeps the focus. */
function renderOnboardingQwenVariants(qwenVariantsEl, effectiveQwen) {
  const signature = effectiveQwen.variants
    .map((v) => `${v.modelId}:${v.selected ? 1 : 0}:${v.disabled ? 1 : 0}:${v.fitBadge}:${v.detail}`)
    .join('|');
  if (qwenVariantsEl.dataset.variantsSignature !== signature) {
    const frag = document.createDocumentFragment();
    for (const variant of effectiveQwen.variants) {
      const label = document.createElement('label');
      label.className = `onboarding-radio-option${variant.selected ? ' is-selected' : ''}${variant.disabled ? ' is-disabled' : ''}`;
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'onboarding-qwen-variant';
      radio.value = variant.modelId;
      radio.checked = Boolean(variant.selected);
      radio.disabled = Boolean(variant.disabled);
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        onboardingSelectedQwenModelId = variant.modelId;
        renderOnboardingWizard();
      });

      const copy = document.createElement('span');
      copy.className = 'onboarding-radio-copy';
      const head = document.createElement('span');
      head.className = 'onboarding-radio-head';
      const title = document.createElement('span');
      title.className = 'onboarding-radio-title';
      title.textContent = variant.title;
      head.appendChild(title);
      if (variant.fitBadge) {
        const pill = document.createElement('span');
        pill.className = `onboarding-pill${variant.fitBadgeTone === 'accent' ? ' is-accent' : (variant.fitBadgeTone === 'warn' ? ' is-warn' : '')}`;
        pill.textContent = variant.fitBadge;
        head.appendChild(pill);
      }
      const detail = document.createElement('span');
      detail.className = 'onboarding-radio-detail';
      detail.textContent = variant.detail;
      copy.append(head, detail);
      label.append(radio, copy);
      frag.appendChild(label);
    }
    qwenVariantsEl.replaceChildren(frag);
    qwenVariantsEl.dataset.variantsSignature = signature;
  }
}

function renderOnboardingQwenDrawer(effectiveQwen) {
  const qwenVariantsEl = document.getElementById('onboarding-qwen-variants');
  if (qwenVariantsEl) {
    renderOnboardingQwenVariants(qwenVariantsEl, effectiveQwen);
  }

  const qwenFitNoteEl = document.getElementById('onboarding-qwen-fit-note');
  if (qwenFitNoteEl) {
    qwenFitNoteEl.textContent = effectiveQwen.fitNote || '';
    qwenFitNoteEl.hidden = !effectiveQwen.fitNote;
  }

  const qwenDownloadEl = document.getElementById('onboarding-qwen-download-summary');
  if (qwenDownloadEl) {
    qwenDownloadEl.textContent = effectiveQwen.downloadSummary || '';
    qwenDownloadEl.hidden = !effectiveQwen.downloadSummary;
  }

  const qwenErrorEl = document.getElementById('onboarding-qwen-error');
  if (qwenErrorEl) {
    qwenErrorEl.textContent = effectiveQwen.errorText || '';
    qwenErrorEl.hidden = !effectiveQwen.errorText;
  }

  const qwenProgWrap = document.getElementById('onboarding-qwen-progress');
  const qwenProgTrack = document.getElementById('onboarding-qwen-progress-track');
  const qwenProgBar = document.getElementById('onboarding-qwen-progress-bar');
  const qwenProgText = document.getElementById('onboarding-qwen-progress-text');
  if (qwenProgWrap) qwenProgWrap.hidden = !effectiveQwen.progress.visible;
  if (qwenProgBar) {
    qwenProgBar.classList.toggle('is-indeterminate', Boolean(effectiveQwen.progress.indeterminate));
    qwenProgBar.style.width = effectiveQwen.progress.percent == null ? '28%' : `${effectiveQwen.progress.percent}%`;
  }
  if (qwenProgTrack) {
    if (effectiveQwen.progress.percent == null) qwenProgTrack.removeAttribute('aria-valuenow');
    else qwenProgTrack.setAttribute('aria-valuenow', String(effectiveQwen.progress.percent));
  }
  if (qwenProgText) qwenProgText.textContent = effectiveQwen.progress.text || '';

  const qwenSetupBtn = document.getElementById('onboarding-qwen-setup-btn');
  if (qwenSetupBtn) {
    qwenSetupBtn.hidden = !effectiveQwen.canSetup;
    qwenSetupBtn.disabled = Boolean(effectiveQwen.isBusy || effectiveQwen.setupDisabled);
    qwenSetupBtn.textContent = effectiveQwen.setupButtonLabel || 'Set up Qwen3-ASR';
    qwenSetupBtn.dataset.operation = effectiveQwen.setupOperation || 'install';
    qwenSetupBtn.dataset.modelId = effectiveQwen.selectedModelId || 'qwen3-asr-0.6b';
  }

  const qwenCancelBtn = document.getElementById('onboarding-qwen-cancel-btn');
  if (qwenCancelBtn) {
    qwenCancelBtn.hidden = !effectiveQwen.isBusy;
    qwenCancelBtn.disabled = !effectiveQwen.canCancel;
    qwenCancelBtn.textContent = effectiveQwen.cancelButtonLabel || 'Cancel';
  }
}

function renderOnboardingTranscriptionStep(view, qwenView = null) {
  if (!view) return;
  const effectiveQwen = qwenView
    || (typeof getOnboardingQwenView === 'function' && typeof getOnboardingHardwareContext === 'function'
      ? getOnboardingQwenView(getOnboardingHardwareContext())
      : null);
  renderOnboardingEngineCards(view, effectiveQwen);
  renderOnboardingParakeetDrawer(view);

  // ---- Qwen3-ASR drawer ----
  if (!effectiveQwen) return;
  onboardingSelectedQwenModelId = effectiveQwen.selectedModelId || onboardingSelectedQwenModelId;
  renderOnboardingQwenDrawer(effectiveQwen);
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
  const chosenEngine = onboardingSelectedEngineId || transcriptionEnginePreferences?.activeEngine || 'parakeet';
  const langEl = document.getElementById('onboarding-language-select');
  if (langEl && typeof populateTranscriptionLanguageSelect === 'function') {
    populateTranscriptionLanguageSelect(langEl, transcriptionEnginePreferences?.transcriptionLanguage || 'auto', chosenEngine);
  }
  const view = typeof buildOnboardingSettingsStepView === 'function'
    ? buildOnboardingSettingsStepView({
      selectedMicId: document.getElementById('onboarding-mic-select')?.value || '',
      defaultCaptureMode: prefs.defaultCaptureMode,
      language: transcriptionEnginePreferences?.transcriptionLanguage || 'auto',
      activeEngine: chosenEngine,
    })
    : null;
  const noteEl = document.getElementById('onboarding-language-note');
  if (noteEl && view && view.languageNote) {
    noteEl.textContent = view.languageNote;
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
    formatBytes,
  });
}

function renderOnboardingAddonsStep(view) {
  if (!view) return;
  // ---- Speaker Identification ----
  const d = view.diarization;
  setOnboardingBadge(document.getElementById('onboarding-diarization-badge'), d.statusBadge, d.statusTone);
  const dNote = document.getElementById('onboarding-diarization-download-note');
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
      ? `Installed model: ${s.installedModelName}. Manage models in Settings > AI Add-ons.`
      : '';
    sInstalled.hidden = !(s.isReady && s.installedModelName);
  }

  const sReq = document.getElementById('onboarding-summary-requirement');
  if (sReq) {
    sReq.textContent = s.requirementText || '';
    sReq.hidden = (s.isEligible && !s.memoryInsufficient && !s.storageInsufficient) || !s.requirementText;
  }

  const pickerEl = document.getElementById('onboarding-summary-model-picker');
  if (pickerEl) {
    if (s.showModelPicker && s.modelOptions.length > 0) {
      const frag = document.createDocumentFragment();
      for (const opt of s.modelOptions) {
        const isSelected = opt.modelId === s.selectedModelId;
        const label = document.createElement('label');
        label.className = `onboarding-radio-option${isSelected ? ' is-selected' : ''}${opt.disabled || s.isBusy ? ' is-disabled' : ''}`;
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'onboarding-summary-model';
        radio.value = opt.modelId;
        radio.checked = isSelected;
        radio.disabled = Boolean(opt.disabled || s.isBusy);
        radio.addEventListener('change', () => {
          if (!radio.checked) return;
          onboardingSelectedSummaryModelId = opt.modelId;
          renderOnboardingWizard();
        });

        const copy = document.createElement('div');
        copy.className = 'onboarding-radio-copy';
        const head = document.createElement('div');
        head.className = 'onboarding-radio-head';

        const title = document.createElement('span');
        title.className = 'onboarding-radio-title';
        title.textContent = opt.modelName;

        const meta = document.createElement('span');
        meta.className = 'onboarding-radio-meta';
        if (opt.tierLabel) {
          const tierPill = document.createElement('span');
          tierPill.className = 'onboarding-pill';
          tierPill.textContent = opt.tierLabel;
          meta.appendChild(tierPill);
        }
        if (opt.recommended && !opt.disabled && !opt.ready) {
          const recPill = document.createElement('span');
          recPill.className = 'onboarding-pill is-accent';
          recPill.textContent = 'Recommended';
          meta.appendChild(recPill);
        }
        if (opt.sizeLabel) {
          const sizePill = document.createElement('span');
          sizePill.className = `onboarding-pill${opt.ready ? ' is-ready' : ''}`;
          sizePill.textContent = opt.sizeLabel;
          meta.appendChild(sizePill);
        }
        head.appendChild(title);
        head.appendChild(meta);

        const detail = document.createElement('span');
        detail.className = 'onboarding-radio-detail';
        detail.textContent = opt.disabled
          ? opt.disabledReason
          : (opt.ready ? 'Ready to use in Summaries & Chat' : (opt.fitLabel || 'Available to download'));

        copy.appendChild(head);
        copy.appendChild(detail);
        label.appendChild(radio);
        label.appendChild(copy);
        frag.appendChild(label);
      }
      pickerEl.replaceChildren(frag);
      pickerEl.hidden = false;
    } else {
      pickerEl.replaceChildren();
      pickerEl.hidden = true;
    }
  }

  const sSelected = document.getElementById('onboarding-summary-selected-model');
  if (sSelected) {
    sSelected.textContent = s.selectedModelName || '';
    sSelected.hidden = !(s.showSetupButton || s.isBusy) || !s.selectedModelName;
  }
  const sNote = document.getElementById('onboarding-summary-download-note');
  if (sNote) {
    sNote.textContent = s.downloadNote || '';
    sNote.hidden = !s.showSetupButton || !s.downloadNote;
  }

  const sActionRow = document.getElementById('onboarding-summary-action-row');
  if (sActionRow) sActionRow.hidden = !s.showSetupButton && !s.isBusy && !s.errorText;

  const sErr = document.getElementById('onboarding-summary-error');
  if (sErr) {
    sErr.textContent = s.errorText || '';
    sErr.hidden = !s.errorText;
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

  const chosenEngine = onboardingSelectedEngineId || transcriptionEnginePreferences?.activeEngine || 'parakeet';
  const view = buildOnboardingFinishStepView({
    transcriptionView: getOnboardingTranscriptionView(ctx),
    qwenView: getOnboardingQwenView(ctx),
    selectedEngine: chosenEngine,
    addonsView: getOnboardingAddonsView(ctx),
    selectedMicName,
    defaultCaptureMode: prefs.defaultCaptureMode,
    language: transcriptionEnginePreferences?.transcriptionLanguage || 'auto',
  });

  const bgNote = document.getElementById('onboarding-finish-downloads-note');
  if (bgNote) {
    bgNote.textContent = view.backgroundDownloadsNote || '';
    bgNote.hidden = !view.hasBackgroundDownloads;
  }

  const listEl = document.getElementById('onboarding-finish-summary-list');
  if (listEl) {
    const frag = document.createDocumentFragment();
    for (const item of view.items || []) {
      const row = document.createElement('div');
      row.className = 'onboarding-finish-item';
      row.setAttribute('role', 'listitem');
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

      const badge = document.createElement('span');
      badge.className = 'setting-badge';
      setOnboardingBadge(badge, item.status, item.tone);

      row.appendChild(copy);
      row.appendChild(badge);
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

  renderOnboardingStepper(buildOnboardingStepperView(onboardingWizardSteps, idx));

  // Header title & description
  const titleEl = document.getElementById('onboarding-wizard-step-title');
  const descEl = document.getElementById('onboarding-wizard-step-desc');
  if (titleEl) titleEl.textContent = activeStep.title;
  if (descEl) descEl.textContent = activeStep.description;

  // Show only the active panel
  for (const panel of modal.querySelectorAll('.onboarding-step-panel')) {
    panel.hidden = panel.dataset.onboardingStep !== activeStep.id;
  }

  // Render active step content
  const transcriptionView = activeStep.id === 'transcription' ? getOnboardingTranscriptionView(ctx) : null;
  const qwenView = activeStep.id === 'transcription' ? getOnboardingQwenView(ctx) : null;
  if (activeStep.id === 'cuda') renderOnboardingCudaStep(ctx);
  else if (activeStep.id === 'transcription') renderOnboardingTranscriptionStep(transcriptionView, qwenView);
  else if (activeStep.id === 'settings') renderOnboardingSettingsStep();
  else if (activeStep.id === 'addons') renderOnboardingAddonsStep(getOnboardingAddonsView(ctx));
  else if (activeStep.id === 'finish') renderOnboardingFinishStep(ctx);

  // Footer navigation controls
  const isFirst = idx === 0;
  const isLast = idx === onboardingWizardSteps.length - 1;
  const skipBtn = document.getElementById('onboarding-wizard-skip-btn');
  const backBtn = document.getElementById('onboarding-wizard-back-btn');
  const nextBtn = document.getElementById('onboarding-wizard-next-btn');
  const finishBtn = document.getElementById('onboarding-wizard-finish-btn');
  if (skipBtn) skipBtn.hidden = isLast;
  if (backBtn) backBtn.hidden = isFirst;
  if (nextBtn) {
    const setupIsPrimary = isOnboardingSetupPrimary(activeStep.id, transcriptionView, {
      expandedEngineId: onboardingExpandedEngineId,
      qwenView,
    });
    nextBtn.hidden = isLast;
    nextBtn.classList.toggle('btn-primary', !setupIsPrimary);
    nextBtn.classList.toggle('btn-secondary', setupIsPrimary);
  }
  if (finishBtn) finishBtn.hidden = !isLast;
  restoreOnboardingFocus(modal, focusedEl);
}
