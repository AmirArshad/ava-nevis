// Settings for the transcription engines: status, set-up, repair and removal.

let qwenEngineOperationErrorModelId = '';
let settingsTranscriptionActiveTab = 'parakeet';
let parakeetSetupProgress = null;
let parakeetSetupOperationId = null;
let parakeetSetupCancelRequested = false;
const SETUP_CANCEL_FAILED = 'The setup could not be cancelled and goes on. Try again.';
let parakeetSetupCancelSent = false;
let transcriptionEngineSettingsListenersBound = false;
let parakeetSetupProgressListenerBound = false;

// ============================================================================
// Transcription engine settings
// ============================================================================

function renderTranscriptionEngineSettings() {
  const parakeetRow = document.getElementById('parakeet-engine-row');
  const parakeetBadge = document.getElementById('parakeet-status-badge');
  const parakeetStatusText = document.getElementById('parakeet-status-text');
  const parakeetActiveWarning = document.getElementById('parakeet-active-warning');
  const runsOnEl = document.getElementById('parakeet-runs-on');
  const storageUsedEl = document.getElementById('parakeet-storage-used');
  const operationError = document.getElementById('parakeet-operation-error');
  const progress = document.getElementById('parakeet-progress');
  const progressTrack = document.getElementById('parakeet-progress-track');
  const progressBar = document.getElementById('parakeet-progress-bar');
  const progressText = document.getElementById('parakeet-progress-text');
  const downloadSize = document.getElementById('parakeet-download-size');
  const legacyV2Notice = document.getElementById('parakeet-legacy-v2-notice');
  if (!parakeetRow || !parakeetStatusText) return;

  if (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode === null && typeof getCachedDistributionMode === 'function') {
    void getCachedDistributionMode().then(() => {
      if (cachedDistributionMode !== null) {
        renderTranscriptionEngineSettings();
      }
    });
  }

  const isStoreBuild = Boolean(
    typeof cachedDistributionMode !== 'undefined'
    && cachedDistributionMode
    && cachedDistributionMode.isStoreBuild,
  );
  const activity = getParakeetSetupActivity();
  const view = buildParakeetSettingsView({
    status: parakeetEngineStatus,
    operation: activity.operation,
    progress: activity.progress,
    error: parakeetEngineOperationError,
    formatBytes,
    isStoreBuild,
    platform: typeof getRendererPlatform === 'function' ? getRendererPlatform() : '',
    arch: typeof homePromptContext !== 'undefined' && homePromptContext ? homePromptContext.arch : '',
    gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
    cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
    systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
  });

  if (runsOnEl) {
    runsOnEl.textContent = view.runsOn || (view.state === 'checking' ? 'Checking…' : 'Not available on this device');
  }
  if (storageUsedEl) {
    storageUsedEl.textContent = view.storageText || (view.state === 'checking' ? 'Checking…' : '—');
  }

  if (parakeetBadge) {
    const isBusy = ACTIVE_PARAKEET_UI_STATES.has(view.state);
    parakeetBadge.textContent = view.statusLabel;
    parakeetBadge.classList.remove('enabled', 'disabled', 'installing');
    parakeetBadge.classList.add(isBusy ? 'installing' : (view.state === 'ready' ? 'enabled' : 'disabled'));
  }

  const activeEngine = typeof transcriptionEnginePreferences !== 'undefined' && transcriptionEnginePreferences?.activeEngine
    ? transcriptionEnginePreferences.activeEngine
    : 'parakeet';
  const activeEngineBadge = document.getElementById('transcription-active-engine-badge');
  if (activeEngineBadge && typeof formatActiveTranscriptionEngineLabel === 'function') {
    activeEngineBadge.textContent = formatActiveTranscriptionEngineLabel(transcriptionEnginePreferences);
  }
  const parakeetUseBtn = document.getElementById('parakeet-use-btn');
  if (parakeetUseBtn) {
    parakeetUseBtn.hidden = !(view.state === 'ready' && activeEngine !== 'parakeet');
    parakeetUseBtn.disabled = isParakeetActionBlocked();
  }

  parakeetStatusText.textContent = view.statusText;
  if (parakeetStatusText.classList) {
    parakeetStatusText.classList.toggle('sr-only', view.state === 'ready');
  }
  if (parakeetActiveWarning) parakeetActiveWarning.hidden = activeEngine !== 'parakeet' || !view.activeUnavailable;
  if (operationError) {
    // A status that could not be read is said by the status line, so the error stands there once.
    const shown = view.statusFailed ? { message: '', details: view.statusDetails } : window.errorMessageHelpers.shownError(parakeetEngineOperationError);
    operationError.textContent = shown.message;
    operationError.hidden = !shown.message;
    setErrorDetailsAfter(operationError, shown.details || view.statusDetails);
  }
  const parakeetGpuGuidanceEl = document.getElementById('parakeet-gpu-guidance');
  if (parakeetGpuGuidanceEl && typeof renderInlineGpuGuidanceBox === 'function') {
    const showParakeetGuidance = view.state !== 'ready'
      && view.gpuGuidance
      && Array.isArray(view.gpuGuidance.links)
      && view.gpuGuidance.links.length > 0;
    renderInlineGpuGuidanceBox(parakeetGpuGuidanceEl, showParakeetGuidance ? view.gpuGuidance : null);
  }

  const showProgress = ACTIVE_PARAKEET_UI_STATES.has(view.state) || view.state === 'removing';
  if (progress) progress.hidden = !showProgress;
  if (progressBar) {
    progressBar.classList.toggle('is-indeterminate', view.progressPercent == null);
    progressBar.style.width = view.progressPercent == null ? '28%' : `${view.progressPercent}%`;
  }
  if (progressTrack) {
    if (view.progressPercent == null) {
      progressTrack.removeAttribute('aria-valuenow');
    } else {
      progressTrack.setAttribute('aria-valuenow', String(view.progressPercent));
    }
  }
  if (progressText) progressText.textContent = view.progressText;

  if (downloadSize) renderParakeetDownloadFacts(downloadSize, view);
  if (legacyV2Notice) {
    legacyV2Notice.hidden = !view.legacyV2Installed || !view.legacyV2Notice;
    legacyV2Notice.textContent = view.legacyV2Notice || '';
  }
  const setupClarity = document.getElementById('parakeet-setup-clarity');
  if (setupClarity) {
    setupClarity.textContent = view.setupClarityText || '';
    setupClarity.hidden = !view.setupClarityText;
  }

  const adapterRow = document.getElementById('parakeet-adapter-row');
  const adapterSelect = document.getElementById('parakeet-adapter-select');
  const adapterHint = document.getElementById('parakeet-adapter-hint');
  if (Array.isArray(parakeetEngineStatus?.availableAdapters)) {
    renderTranscriptionEngineSettings._lastAvailableAdapters = parakeetEngineStatus.availableAdapters;
  }
  const previousAdapters = Array.isArray(renderTranscriptionEngineSettings._lastAvailableAdapters)
    ? renderTranscriptionEngineSettings._lastAvailableAdapters
    : [];
  const availableAdapters = Array.isArray(parakeetEngineStatus?.availableAdapters)
    ? parakeetEngineStatus.availableAdapters
    : (parakeetEngineStatus === null ? previousAdapters : []);
  if (adapterRow && adapterSelect) {
    const chosenAdapterId = transcriptionEnginePreferences?.parakeet?.adapterId
      || parakeetEngineStatus?.adapterId;
    // Only a check that answered "no card" hides the NVIDIA choice. A chosen one stays, so it can be left.
    const gpu = typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null;
    const noNvidiaCard = gpu?.hasGPU === false && !gpu.probeError;
    const shownAdapters = availableAdapters.filter((item) => !noNvidiaCard
      || item.device !== 'cuda'
      || item.adapterId === chosenAdapterId);
    if (shownAdapters.length > 1) {
      adapterRow.hidden = false;
      const activeAdapterId = chosenAdapterId || shownAdapters[0].adapterId;
      const signature = shownAdapters
        .map((item) => `${item.adapterId}:${item.device || ''}:${Number.isFinite(item.downloadBytes) ? item.downloadBytes : ''}`)
        .join('|');
      if (adapterSelect.dataset.adapterSignature !== signature) {
        const fragment = document.createDocumentFragment();
        for (const item of shownAdapters) {
          const option = document.createElement('option');
          option.value = item.adapterId;
          option.dataset.device = item.device || '';
          option.textContent = item.device === 'cpu'
            ? 'CPU (int8)'
            : 'NVIDIA GPU (CUDA)';
          fragment.appendChild(option);
        }
        adapterSelect.replaceChildren(fragment);
        adapterSelect.dataset.adapterSignature = signature;
      }
      adapterSelect.value = activeAdapterId;
      adapterSelect.disabled = isParakeetActionBlocked() || parakeetEngineStatus === null;
      if (adapterHint) {
        const activeAdapter = shownAdapters.find((item) => item.adapterId === activeAdapterId)
          || shownAdapters[0];
        if (activeAdapter) {
          adapterHint.textContent = activeAdapter.device === 'cpu' ? 'INT8 · No NVIDIA GPU required' : 'FP32';
          adapterHint.hidden = false;
        } else {
          adapterHint.textContent = '';
          adapterHint.hidden = true;
        }
      }
    } else {
      adapterRow.hidden = true;
      if (adapterHint) {
        adapterHint.textContent = '';
        adapterHint.hidden = true;
      }
    }
  }

  const actions = new Set(view.actions);
  const setActionVisible = (id, key) => {
    const button = document.getElementById(id);
    if (!button) return;
    button.hidden = !actions.has(key);
    button.disabled = key === 'cancel'
      ? activity.cancelRequested
      : isParakeetActionBlocked();
  };
  setActionVisible('parakeet-setup-btn', 'setup');
  setActionVisible('parakeet-cancel-btn', 'cancel');
  setActionVisible('parakeet-recheck-btn', 'recheck');
  setActionVisible('parakeet-validate-btn', 'validate');
  setActionVisible('parakeet-repair-btn', 'repair');
  setActionVisible('parakeet-remove-btn', 'remove');
  const cancelButton = document.getElementById('parakeet-cancel-btn');
  if (cancelButton) {
    cancelButton.textContent = activity.cancelRequested ? 'Cancelling…' : 'Cancel';
  }
  const setupButton = document.getElementById('parakeet-setup-btn');
  if (setupButton) {
    setupButton.textContent = view.runtimeBundled || isStoreBuild
      ? 'Download model'
      : 'Download model and runtime';
  }
  const repairButton = document.getElementById('parakeet-repair-btn');
  if (repairButton) repairButton.textContent = 'Repair';
  if (typeof renderQwen3AsrSettings === 'function') {
    renderQwen3AsrSettings();
  }
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  if (typeof renderOnboardingWizardIfOpen === 'function') {
    renderOnboardingWizardIfOpen();
  }
}

function setSettingsTranscriptionTab(tabEngine, { focus = false } = {}) {
  const nextTab = tabEngine === 'qwen3-asr' ? 'qwen3-asr' : 'parakeet';
  settingsTranscriptionActiveTab = nextTab;
  const parakeetTab = document.getElementById('settings-parakeet-tab');
  const qwenTab = document.getElementById('settings-qwen-tab');
  const parakeetPanel = document.getElementById('parakeet-engine-card');
  const qwenPanel = document.getElementById('qwen-engine-card');
  const isQwen = nextTab === 'qwen3-asr';

  if (parakeetTab) {
    parakeetTab.setAttribute('aria-selected', isQwen ? 'false' : 'true');
    parakeetTab.tabIndex = isQwen ? -1 : 0;
  }
  if (qwenTab) {
    qwenTab.setAttribute('aria-selected', isQwen ? 'true' : 'false');
    qwenTab.tabIndex = isQwen ? 0 : -1;
  }
  if (parakeetPanel) parakeetPanel.hidden = isQwen;
  if (qwenPanel) qwenPanel.hidden = !isQwen;

  if (focus) {
    (isQwen ? qwenTab : parakeetTab)?.focus();
  }
  if (isQwen && qwenEngineStatus === null && typeof refreshQwen3AsrEngineStatus === 'function') {
    void refreshQwen3AsrEngineStatus();
  }
}

function isQwenActionBlocked() {
  return Boolean(
    qwenEngineSettingsBusy
    || (typeof cudaMigrationUiState !== 'undefined' && cudaMigrationUiState && cudaMigrationUiState.busy),
  );
}

function getQwen3AsrSettingsView() {
  if (typeof buildQwen3AsrSettingsView !== 'function') return null;
  const activeEngine = transcriptionEnginePreferences?.activeEngine || 'parakeet';
  const activeModelId = transcriptionEnginePreferences?.qwen3Asr?.modelId || 'qwen3-asr-0.6b';
  return buildQwen3AsrSettingsView({
    status: qwenEngineStatus,
    activeEngine,
    activeModelId,
    operation: qwenEngineOperation,
    operationModelId: qwenEngineOperationModelId,
    progress: qwenSetupProgress,
    error: qwenEngineOperationError,
    errorModelId: qwenEngineOperationErrorModelId,
    cancelRequested: qwenSetupCancelRequested,
    actionBlocked: isQwenActionBlocked(),
    formatBytes,
  });
}

function getQwenModelActionsSignature(actions) {
  return Array.isArray(actions)
    ? actions.map((action) => `${action.id}:${action.variant}`).join(',')
    : '';
}

function updateQwen3AsrModelProgressInPlace(modelId) {
  const listEl = document.getElementById('qwen-model-list');
  const view = getQwen3AsrSettingsView();
  if (!listEl || !view) return false;

  const targetId = modelId
    ? (typeof normalizeQwenModelId === 'function' ? normalizeQwenModelId(modelId) : String(modelId))
    : qwenEngineOperationModelId;
  if (!targetId) return false;

  const model = view.models.find((entry) => entry.id === targetId);
  if (!model) return false;

  const rows = Array.from(listEl.children || []);
  const row = rows.find((child) => child?.dataset?.modelId === model.id) || null;
  if (!row) return false;

  const expectedActionsSig = getQwenModelActionsSignature(model.actions);
  const progressWrap = row.querySelector('.transcription-engine-progress');
  const errorEl = row.querySelector('.transcription-engine-operation-error');
  const wantsProgress = Boolean(model.progress && model.progress.visible);
  const wantsError = Boolean(model.errorText);

  if (row.dataset.modelState !== model.state
      || row.dataset.actionsSignature !== expectedActionsSig
      || Boolean(progressWrap) !== wantsProgress
      || Boolean(errorEl) !== wantsError) {
    return false;
  }

  if (wantsProgress && progressWrap) {
    const track = progressWrap.querySelector('.progress-bar-container');
    const bar = progressWrap.querySelector('.progress-bar');
    const text = progressWrap.querySelector('.progress-text');
    if (track) {
      if (model.progress.percent == null) {
        track.removeAttribute?.('aria-valuenow');
      } else {
        track.setAttribute('aria-valuenow', String(model.progress.percent));
      }
    }
    if (bar) {
      bar.classList.toggle('is-indeterminate', Boolean(model.progress.indeterminate));
      bar.style.width = model.progress.percent == null ? '28%' : `${model.progress.percent}%`;
    }
    if (text) {
      text.textContent = model.progress.text || '';
    }
  }

  const actionsEl = row.querySelector('.transcription-model-actions');
  if (actionsEl) {
    const buttons = Array.from(actionsEl.children || []);
    for (const action of model.actions) {
      const btn = buttons.find((el) => el?.dataset?.qwenAction === action.id);
      if (btn) {
        btn.disabled = Boolean(action.disabled);
        btn.textContent = action.label;
      }
    }
  }
  renderQwen3AsrSettings._shown = JSON.stringify(view);
  return true;
}

function updateOnboardingQwenProgressInPlace() {
  if (typeof onboardingWizardOpen === 'undefined' || !onboardingWizardOpen) {
    return true;
  }
  const activeStep = Array.isArray(onboardingWizardSteps)
    ? onboardingWizardSteps[onboardingWizardStepIndex]
    : null;
  if (!activeStep || activeStep.id !== 'transcription') {
    return false;
  }
  if (typeof getOnboardingQwenView !== 'function' || typeof getOnboardingHardwareContext !== 'function') {
    return false;
  }
  const effectiveQwen = getOnboardingQwenView(getOnboardingHardwareContext());
  if (!effectiveQwen) return false;

  const qwenProgWrap = document.getElementById('onboarding-qwen-progress');
  const qwenProgTrack = document.getElementById('onboarding-qwen-progress-track');
  const qwenProgBar = document.getElementById('onboarding-qwen-progress-bar');
  const qwenProgText = document.getElementById('onboarding-qwen-progress-text');
  const qwenCancelBtn = document.getElementById('onboarding-qwen-cancel-btn');

  if (!qwenProgWrap || !qwenCancelBtn) return false;
  if (Boolean(!qwenProgWrap.hidden) !== Boolean(effectiveQwen.progress && effectiveQwen.progress.visible)
      || Boolean(!qwenCancelBtn.hidden) !== Boolean(effectiveQwen.isBusy)) {
    return false;
  }

  if (qwenProgBar) {
    qwenProgBar.classList.toggle('is-indeterminate', Boolean(effectiveQwen.progress.indeterminate));
    qwenProgBar.style.width = effectiveQwen.progress.percent == null ? '28%' : `${effectiveQwen.progress.percent}%`;
  }
  if (qwenProgTrack) {
    if (effectiveQwen.progress.percent == null) qwenProgTrack.removeAttribute?.('aria-valuenow');
    else qwenProgTrack.setAttribute('aria-valuenow', String(effectiveQwen.progress.percent));
  }
  if (qwenProgText) {
    qwenProgText.textContent = effectiveQwen.progress.text || '';
  }
  qwenCancelBtn.disabled = !effectiveQwen.canCancel;
  qwenCancelBtn.textContent = effectiveQwen.cancelButtonLabel || 'Cancel';
  return true;
}

function renderQwen3AsrSettings() {
  const listEl = document.getElementById('qwen-model-list');
  const view = getQwen3AsrSettingsView();
  if (!listEl || !view) return;
  // Events of other work draw this list too. New rows would take the focus from a button in it.
  const shown = JSON.stringify(view);
  if (renderQwen3AsrSettings._shown === shown) return;
  renderQwen3AsrSettings._shown = shown;

  const unsupportedEl = document.getElementById('qwen-engine-unsupported');
  if (unsupportedEl) {
    unsupportedEl.textContent = view.unsupportedMessage || '';
    unsupportedEl.hidden = view.supported || !view.unsupportedMessage;
  }

  const frag = document.createDocumentFragment();
  for (const model of view.models) {
    const row = document.createElement('div');
    row.className = 'transcription-model-row';
    row.dataset.modelId = model.id;
    row.dataset.modelState = model.state;
    row.dataset.actionsSignature = getQwenModelActionsSignature(model.actions);

    const heading = document.createElement('div');
    heading.className = 'transcription-model-heading';

    const title = document.createElement('span');
    title.className = 'transcription-model-title';
    title.textContent = model.title;

    const badges = document.createElement('span');
    badges.className = 'transcription-model-badges';
    if (model.fitBadge) {
      const fitPill = document.createElement('span');
      fitPill.className = `onboarding-pill${model.fitBadgeTone === 'accent' ? ' is-accent' : (model.fitBadgeTone === 'warn' ? ' is-warn' : '')}`;
      fitPill.textContent = model.fitBadge;
      badges.appendChild(fitPill);
    }
    if (model.statusBadge) {
      const statusBadge = document.createElement('span');
      statusBadge.className = `setting-badge${model.statusBadgeTone ? ` ${model.statusBadgeTone}` : ''}`;
      statusBadge.textContent = model.statusBadge;
      badges.appendChild(statusBadge);
    }
    heading.append(title, badges);
    row.appendChild(heading);

    const meta = document.createElement('p');
    meta.className = 'transcription-model-meta';
    meta.textContent = model.metaLine;
    row.appendChild(meta);

    if (model.fitNote) {
      const fitNote = document.createElement('p');
      fitNote.className = 'transcription-model-fit-note';
      fitNote.textContent = model.fitNote;
      row.appendChild(fitNote);
    }

    if (model.errorText) {
      const errEl = document.createElement('p');
      errEl.className = 'transcription-engine-operation-error';
      errEl.setAttribute('role', 'alert');
      errEl.textContent = model.errorText;
      row.appendChild(errEl);
      const errorDetails = createErrorDetails(model.errorDetails);
      if (errorDetails) row.appendChild(errorDetails);
    }

    if (model.progress && model.progress.visible) {
      const progressWrap = document.createElement('div');
      progressWrap.className = 'transcription-engine-progress';
      const track = document.createElement('div');
      track.className = 'progress-bar-container';
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-label', `Qwen3-ASR ${model.shortLabel} progress`);
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      if (model.progress.percent != null) {
        track.setAttribute('aria-valuenow', String(model.progress.percent));
      }
      const bar = document.createElement('div');
      bar.className = `progress-bar${model.progress.indeterminate ? ' is-indeterminate' : ''}`;
      bar.style.width = model.progress.percent == null ? '28%' : `${model.progress.percent}%`;
      track.appendChild(bar);
      const text = document.createElement('p');
      text.className = 'progress-text';
      text.setAttribute('role', 'status');
      text.setAttribute('aria-live', 'polite');
      text.textContent = model.progress.text || '';
      progressWrap.append(track, text);
      row.appendChild(progressWrap);
    }

    if (model.actions.length > 0) {
      const actionsEl = document.createElement('div');
      actionsEl.className = 'transcription-model-actions';
      for (const action of model.actions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn btn-${action.variant} btn-small`;
        btn.textContent = action.label;
        btn.disabled = Boolean(action.disabled);
        btn.dataset.qwenAction = action.id;
        btn.dataset.modelId = model.id;
        actionsEl.appendChild(btn);
      }
      row.appendChild(actionsEl);
    }

    frag.appendChild(row);
  }
  listEl.replaceChildren(frag);
}

/** What the page shows about a failed action: `{ message, details }`, or '' when the person cancelled it. */
function describeEngineFailure(engine, action, error) {
  const { isCancelled, code, message, details } = window.transcriptionErrorHelpers.describeEngineError(error, { engine, action });
  return isCancelled ? '' : { code, message, details, requiredBytes: error?.requiredBytes, availableBytes: error?.availableBytes };
}

async function refreshQwen3AsrEngineStatus({ allowWhileBusy = false, includeStorage = true } = {}) {
  // After a reload a download may run whose status this page never read. That first read still happens.
  const skipWhileBusy = () => qwenEngineSettingsBusy && !allowWhileBusy && qwenEngineStatus !== null;
  if (skipWhileBusy()) return qwenEngineStatus;
  refreshQwen3AsrEngineStatus._epoch = (refreshQwen3AsrEngineStatus._epoch || 0) + 1;
  const epoch = refreshQwen3AsrEngineStatus._epoch;
  let nextStatus = null;
  let nextError = '';
  try {
    if (typeof window.electronAPI?.getTranscriptionEngineStatus !== 'function') {
      throw new Error('Qwen3-ASR status is unavailable in this version.');
    }
    nextStatus = await window.electronAPI.getTranscriptionEngineStatus({
      engine: 'qwen3-asr',
      includeStorage,
    });
  } catch (error) {
    nextStatus = { engine: 'qwen3-asr', status: 'unknown', supported: true, models: [] };
    nextError = describeEngineFailure('qwen3-asr', 'status', error);
  }
  if (epoch !== refreshQwen3AsrEngineStatus._epoch || skipWhileBusy()) {
    return qwenEngineStatus;
  }
  qwenEngineStatus = nextStatus;
  // An error without a model is the one of an earlier status check.
  if (nextError || !qwenEngineOperationErrorModelId) {
    qwenEngineOperationError = nextError;
    qwenEngineOperationErrorModelId = '';
  }
  renderTranscriptionEngineSettings();
  if (typeof updateHomeAiAddonCTA === 'function') {
    updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
  }
  return qwenEngineStatus;
}

function updateQwenDownloadsIndicator(event) {
  const modelMeta = typeof describeQwen3AsrModel === 'function'
    ? describeQwen3AsrModel(event?.modelId || qwenEngineOperationModelId)
    : { shortLabel: '0.6B' };
  const phase = String(event?.phase || '').toLowerCase();
  if (phase === 'completed' || phase === 'cancelled') {
    if (typeof removeGlobalDownloadEntry === 'function') {
      removeGlobalDownloadEntry('qwen3-asr');
    }
    return;
  }
  if (typeof upsertGlobalDownloadEntry !== 'function') return;
  const isError = phase === 'error';
  upsertGlobalDownloadEntry({
    id: 'qwen3-asr',
    source: 'qwen3-asr',
    engine: 'qwen3-asr',
    modelId: event?.modelId || qwenEngineOperationModelId || null,
    operationId: event?.operationId || qwenSetupOperationId || null,
    operation: event?.operation || qwenEngineOperation || 'install',
    label: `Qwen3-ASR ${modelMeta.shortLabel}`,
    status: isError ? 'error' : (qwenSetupCancelRequested ? 'cancelling' : 'active'),
    phase: phase || 'downloading',
    percent: Number.isFinite(Number(event?.percent)) ? Math.round(Number(event.percent)) : null,
    downloadedBytes: event?.downloadedBytes,
    totalBytes: event?.totalBytes,
    speedBytesPerSec: event?.speedBytesPerSec,
    etaSeconds: event?.etaSeconds,
    code: event?.code,
    message: event?.message || (isError ? '' : `Downloading Qwen3-ASR ${modelMeta.shortLabel}…`),
    settingsTarget: 'transcription',
  }, {
    onCancel: () => cancelQwen3AsrSetup(),
  });
}

function handleQwen3AsrSetupProgress(event) {
  if (!event) return;
  updateQwenDownloadsIndicator(event);
  const phase = String(event.phase || '').toLowerCase();
  const isTerminal = phase === 'completed' || phase === 'cancelled' || phase === 'error';
  if (!qwenEngineSettingsBusy) {
    if (isTerminal) {
      void refreshQwen3AsrEngineStatus();
    }
    return;
  }
  if (isTerminal) {
    if (!qwenSetupOwnedByRenderer) {
      const finishedModelId = event.modelId ? String(event.modelId) : qwenEngineOperationModelId;
      qwenEngineSettingsBusy = false;
      qwenEngineOperation = null;
      qwenEngineOperationModelId = '';
      qwenSetupProgress = null;
      qwenSetupOperationId = null;
      qwenSetupCancelRequested = false;
      qwenSetupCancelSent = false;
      if (phase === 'error') {
        qwenEngineOperationError = describeEngineFailure('qwen3-asr', event.operation || 'install', event);
        qwenEngineOperationErrorModelId = finishedModelId;
      }
      renderQwen3AsrSettings();
      if (typeof onboardingWizardOpen !== 'undefined' && onboardingWizardOpen && typeof renderOnboardingWizard === 'function') {
        renderOnboardingWizard();
      }
      void refreshQwen3AsrEngineStatus();
    }
    return;
  }
  const operationId = String(event.operationId || '');
  if (qwenSetupOperationId && operationId && operationId !== qwenSetupOperationId) return;
  if (operationId) qwenSetupOperationId = operationId;
  if (event.modelId) qwenEngineOperationModelId = String(event.modelId);
  qwenSetupProgress = {
    phase: event.phase,
    percent: event.percent,
    downloadedBytes: event.downloadedBytes,
    totalBytes: event.totalBytes,
    speedBytesPerSec: event.speedBytesPerSec,
    etaSeconds: event.etaSeconds,
    message: event.message,
  };
  if (qwenSetupCancelRequested) void sendQwen3AsrSetupCancellation();
  const targetModelId = event.modelId ? String(event.modelId) : qwenEngineOperationModelId;
  if (!updateQwen3AsrModelProgressInPlace(targetModelId)) {
    renderQwen3AsrSettings();
  }
  if (typeof onboardingWizardOpen !== 'undefined' && onboardingWizardOpen) {
    if (!updateOnboardingQwenProgressInPlace() && typeof renderOnboardingWizard === 'function') {
      renderOnboardingWizard();
    }
  }
}

async function sendQwen3AsrSetupCancellation() {
  if (!qwenSetupOperationId || qwenSetupCancelSent) return;
  const operationId = qwenSetupOperationId;
  qwenSetupCancelSent = true;
  try {
    await window.electronAPI.cancelTranscriptionEngineSetup({
      engine: 'qwen3-asr',
      operationId,
    });
  } catch (error) {
    addLog(`Could not cancel Qwen3-ASR setup: ${window.errorMessageHelpers.rawErrorText(error)}`, 'error');
    if (operationId !== qwenSetupOperationId) return;
    // The set-up goes on, so Cancel can be tried again and a success counts as one.
    qwenSetupCancelRequested = false;
    qwenSetupCancelSent = false;
    updateQwenDownloadsIndicator({ ...qwenSetupProgress });
    showAppToast(SETUP_CANCEL_FAILED, 'error');
    renderTranscriptionEngineSettings();
  }
}

/**
 * Without a chosen size the installed 1.7B counts before 0.6B. So the size in use is stored before a second one
 * comes, or the languages of Qwen3-ASR would move to the new one by themselves.
 */
function keepQwenSizeInUse(newModelId) {
  const settings = getLanguagePreferences();
  const context = getLanguageContext();
  if (settings.qwen3Asr?.modelId || !context.installedQwenModels.some((modelId) => modelId !== newModelId)) return;
  persistTranscriptionEnginePreferences({ qwen3Asr: { modelId: window.languageChoiceHelpers.getQwenModelId(settings, context) } });
}

/** Answers 'done', 'failed', 'cancelled', or 'blocked' while other work holds the set-up back. */
async function setupQwen3AsrModel(modelId, { repair = false, activateOnSuccess = false } = {}) {
  if (isQwenActionBlocked()) return 'blocked';
  const normalizedModelId = typeof normalizeQwenModelId === 'function'
    ? normalizeQwenModelId(modelId)
    : (modelId || 'qwen3-asr-0.6b');
  if (typeof ensureParakeetSetupProgressListener === 'function') {
    ensureParakeetSetupProgressListener();
  }
  if (!qwenEngineStatus) {
    await refreshQwen3AsrEngineStatus();
    if (isQwenActionBlocked()) return 'blocked';
  }
  keepQwenSizeInUse(normalizedModelId);
  qwenEngineSettingsBusy = true;
  qwenSetupOwnedByRenderer = true;
  qwenEngineOperation = repair ? 'repair' : 'install';
  qwenEngineOperationModelId = normalizedModelId;
  qwenSetupProgress = { phase: 'downloading', percent: null };
  qwenSetupOperationId = null;
  qwenSetupCancelRequested = false;
  qwenSetupCancelSent = false;
  qwenEngineOperationError = '';
  qwenEngineOperationErrorModelId = '';
  updateQwenDownloadsIndicator({ modelId: normalizedModelId, phase: 'downloading' });
  renderTranscriptionEngineSettings();

  let finished = false;
  let failed = false;
  try {
    const result = await window.electronAPI.setupTranscriptionEngine({
      engine: 'qwen3-asr',
      modelId: normalizedModelId,
      ...(repair ? { repair: true } : {}),
    });
    const failure = result?.ok === false ? describeEngineFailure('qwen3-asr', qwenEngineOperation, result) : '';
    if (failure) {
      qwenEngineOperationError = failure;
      qwenEngineOperationErrorModelId = normalizedModelId;
      updateQwenDownloadsIndicator({ modelId: normalizedModelId, phase: 'error', code: result.code, message: result.message });
    } else if (result && result.ok !== false && !qwenSetupCancelRequested) {
      finished = true;
      updateQwenDownloadsIndicator({ modelId: normalizedModelId, phase: 'completed' });
      const meta = typeof describeQwen3AsrModel === 'function' ? describeQwen3AsrModel(normalizedModelId) : { shortLabel: normalizedModelId };
      addLog(`Qwen3-ASR ${meta.shortLabel} is ready on this device.`);
      if (activateOnSuccess) {
        useTranscriptionEngine(ENGINE_QWEN3_ASR, normalizedModelId);
      }
    } else {
      updateQwenDownloadsIndicator({ modelId: normalizedModelId, phase: 'cancelled' });
    }
  } catch (error) {
    qwenEngineOperationError = qwenSetupCancelRequested ? '' : describeEngineFailure('qwen3-asr', qwenEngineOperation, error);
    qwenEngineOperationErrorModelId = qwenEngineOperationError ? normalizedModelId : '';
    updateQwenDownloadsIndicator({
      modelId: normalizedModelId,
      phase: qwenEngineOperationError ? 'error' : 'cancelled',
      message: window.errorMessageHelpers.rawErrorText(error),
    });
  } finally {
    const savedErr = qwenEngineOperationError;
    const savedErrModel = qwenEngineOperationErrorModelId;
    failed = Boolean(savedErr);
    qwenEngineOperation = null;
    qwenEngineOperationModelId = '';
    qwenSetupProgress = null;
    qwenSetupOperationId = null;
    qwenSetupCancelRequested = false;
    qwenSetupCancelSent = false;
    qwenSetupOwnedByRenderer = false;
    await refreshQwen3AsrEngineStatus({ allowWhileBusy: true });
    qwenEngineSettingsBusy = false;
    if (savedErr) {
      qwenEngineOperationError = savedErr;
      qwenEngineOperationErrorModelId = savedErrModel;
    }
    renderTranscriptionEngineSettings();
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
  }
  if (failed) return 'failed';
  if (!finished) return 'cancelled';
  return qwenEngineStatus?.models?.some((model) => model.id === normalizedModelId && model.ready) ? 'done' : 'failed';
}

async function cancelQwen3AsrSetup() {
  if (!qwenEngineSettingsBusy) return;
  qwenSetupCancelRequested = true;
  if (!updateQwen3AsrModelProgressInPlace(qwenEngineOperationModelId)) {
    renderQwen3AsrSettings();
  }
  if (typeof onboardingWizardOpen !== 'undefined' && onboardingWizardOpen) {
    if (!updateOnboardingQwenProgressInPlace() && typeof renderOnboardingWizard === 'function') {
      renderOnboardingWizard();
    }
  }
  await sendQwen3AsrSetupCancellation();
}

async function removeQwen3AsrModel(modelId) {
  if (isQwenActionBlocked()) return;
  const normalizedModelId = typeof normalizeQwenModelId === 'function'
    ? normalizeQwenModelId(modelId)
    : (modelId || 'qwen3-asr-0.6b');
  const isActive = transcriptionEnginePreferences?.activeEngine === 'qwen3-asr'
    && (transcriptionEnginePreferences?.qwen3Asr?.modelId || 'qwen3-asr-0.6b') === normalizedModelId;
  const promptText = typeof getQwen3AsrRemoveConfirmMessage === 'function'
    ? getQwen3AsrRemoveConfirmMessage(normalizedModelId, { isActive })
    : `Remove Qwen3-ASR ${normalizedModelId}? Saved recordings and transcripts will stay in Library.`;
  if (typeof confirm === 'function' && !confirm(promptText)) {
    return;
  }
  qwenEngineSettingsBusy = true;
  qwenEngineOperation = 'remove';
  qwenEngineOperationModelId = normalizedModelId;
  qwenEngineOperationError = '';
  qwenEngineOperationErrorModelId = '';
  renderTranscriptionEngineSettings();
  try {
    const result = await window.electronAPI.removeTranscriptionEngine({
      engine: 'qwen3-asr',
      modelId: normalizedModelId,
    });
    if (result && result.ok === false) {
      qwenEngineOperationError = describeEngineFailure('qwen3-asr', 'remove', result);
      qwenEngineOperationErrorModelId = normalizedModelId;
    } else {
      const pinned = downloadsIndicatorState?.entries?.['qwen3-asr'];
      if (pinned?.status === 'error' && pinned.modelId === normalizedModelId) removeGlobalDownloadEntry('qwen3-asr');
      const meta = typeof describeQwen3AsrModel === 'function' ? describeQwen3AsrModel(normalizedModelId) : { shortLabel: normalizedModelId };
      addLog(`Qwen3-ASR ${meta.shortLabel} was removed from this device.`);
    }
  } catch (error) {
    qwenEngineOperationError = describeEngineFailure('qwen3-asr', 'remove', error);
    qwenEngineOperationErrorModelId = normalizedModelId;
  } finally {
    const savedErr = qwenEngineOperationError;
    const savedErrModel = qwenEngineOperationErrorModelId;
    qwenEngineOperation = null;
    qwenEngineOperationModelId = '';
    await refreshQwen3AsrEngineStatus({ allowWhileBusy: true });
    qwenEngineSettingsBusy = false;
    if (savedErr) {
      qwenEngineOperationError = savedErr;
      qwenEngineOperationErrorModelId = savedErrModel;
    }
    renderTranscriptionEngineSettings();
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
  }
}

/** What Settings and the wizard show as running. The CUDA upgrade shows its own Parakeet step. */
function getParakeetSetupActivity() {
  const untracked = cudaMigrationUiState.busy ? null : getUntrackedParakeetSetup();
  return {
    operation: parakeetEngineOperation || untracked?.operation || null,
    progress: parakeetSetupProgress || untracked,
    cancelRequested: Boolean(parakeetSetupCancelRequested || untracked?.status === 'cancelling'),
  };
}

const ACTIVE_PARAKEET_UI_STATES = new Set([
  'checking-device', 'downloading', 'verifying', 'waiting-for-validation', 'validating',
]);

function buildParakeetIpcOptions(extra = {}) {
  const saved = transcriptionEnginePreferences?.parakeet;
  const adapterId = saved?.adapterId || parakeetEngineStatus?.adapterId || '';
  const device = saved?.device || parakeetEngineStatus?.device || '';
  return {
    engine: 'parakeet',
    ...(adapterId ? { adapterId } : {}),
    ...(device ? { device } : {}),
    ...extra,
  };
}

async function refreshTranscriptionEngineStatus(overrideOptions = null, { allowWhileBusy = false } = {}) {
  if (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode === null && typeof getCachedDistributionMode === 'function') {
    await getCachedDistributionMode();
  }
  if (parakeetEngineSettingsBusy && !allowWhileBusy) return parakeetEngineStatus;
  refreshTranscriptionEngineStatus._epoch = (refreshTranscriptionEngineStatus._epoch || 0) + 1;
  const epoch = refreshTranscriptionEngineStatus._epoch;
  const queryOptions = overrideOptions && typeof overrideOptions === 'object'
    ? { engine: 'parakeet', ...overrideOptions }
    : buildParakeetIpcOptions();
  parakeetEngineStatus = null;
  parakeetEngineOperationError = '';
  renderTranscriptionEngineSettings();
  if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  let nextStatus;
  let nextError = '';
  try {
    if (typeof window.electronAPI.getTranscriptionEngineStatus !== 'function') {
      throw new Error('Parakeet v3 status is unavailable in this version.');
    }
    nextStatus = await window.electronAPI.getTranscriptionEngineStatus(queryOptions);
  } catch (error) {
    nextStatus = { status: 'unknown' };
    nextError = describeEngineFailure('parakeet', 'status', error);
  }
  if (epoch !== refreshTranscriptionEngineStatus._epoch || (parakeetEngineSettingsBusy && !allowWhileBusy)) {
    return parakeetEngineStatus;
  }
  parakeetEngineStatus = nextStatus;
  if (nextStatus && nextStatus.device === 'cuda') {
    parakeetCudaMigrationStatus = nextStatus;
  }
  parakeetEngineOperationError = nextError;
  renderTranscriptionEngineSettings();
  if (typeof renderCudaMigrationCard === 'function') {
    renderCudaMigrationCard();
  }
  if (typeof updateHomeAiAddonCTA === 'function') {
    updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
  }
  if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  return parakeetEngineStatus;
}

async function sendParakeetSetupCancellation() {
  if (!parakeetSetupOperationId || parakeetSetupCancelSent) return;
  const operationId = parakeetSetupOperationId;
  parakeetSetupCancelSent = true;
  try {
    await window.electronAPI.cancelTranscriptionEngineSetup(
      buildSetupCancellationOptions(operationId),
    );
  } catch (error) {
    addLog(`Could not cancel Parakeet v3 setup: ${window.errorMessageHelpers.rawErrorText(error)}`, 'error');
    if (operationId !== parakeetSetupOperationId) return;
    parakeetSetupCancelRequested = false;
    parakeetSetupCancelSent = false;
    await hydrateActiveDownloadsIndicator();
    showAppToast(SETUP_CANCEL_FAILED, 'error');
    renderTranscriptionEngineSettings();
  }
}

function handleParakeetSetupProgress(event) {
  if (!event) {
    return;
  }
  if (String(event.engine || '').trim().toLowerCase() === 'qwen3-asr') {
    if (typeof handleQwen3AsrSetupProgress === 'function') {
      handleQwen3AsrSetupProgress(event);
    }
    return;
  }
  if (event.engine === 'tinyasr') {
    setDownloadsIndicatorState(window.downloadsIndicatorHelpers.applyTinyAsrProgress(downloadsIndicatorState, event));
    // A set-up that this window started reads the status itself.
    if (event.phase === 'completed' && !tinyAsrOperations.has(event.modelId)) void refreshTinyAsrEngineStatus();
    return;
  }
  const wasUntracked = Boolean(getUntrackedParakeetSetup());
  if (typeof handleDownloadsIndicatorParakeetProgress === 'function') {
    handleDownloadsIndicatorParakeetProgress(event);
  }
  const phase = String(event.phase || '').toLowerCase();
  const isTerminal = phase === 'completed' || phase === 'cancelled' || phase === 'error';
  if (!parakeetEngineSettingsBusy
      || !['install', 'repair', 'validate'].includes(parakeetEngineOperation)) {
    if (isTerminal && (wasUntracked || initSettingsTab.promise)) {
      void refreshTranscriptionEngineStatus();
    }
    return;
  }
  if (isTerminal) {
    return;
  }
  const operationId = String(event.operationId || '');
  if (parakeetSetupOperationId && operationId && operationId !== parakeetSetupOperationId) return;
  if (operationId) parakeetSetupOperationId = operationId;
  parakeetSetupProgress = {
    phase: event.phase,
    percent: event.percent,
    downloadedBytes: event.downloadedBytes,
    totalBytes: event.totalBytes,
    speedBytesPerSec: event.speedBytesPerSec,
    etaSeconds: event.etaSeconds,
  };
  if (parakeetSetupCancelRequested) void sendParakeetSetupCancellation();
  renderTranscriptionEngineSettings();
}

/** Asks before a download that Settings starts. A repair asks only where the card does not state the download. */
function confirmParakeetDownload(operation) {
  const options = {
    status: parakeetEngineStatus,
    runtimeBundled: Boolean(
      cachedDistributionMode?.isStoreBuild
      || parakeetEngineStatus?.bundledRuntime === true
      || parakeetEngineStatus?.runtimeBundled === true,
    ),
    formatBytes,
  };
  const question = operation === 'repair'
    ? getParakeetRepairConsentMessage(options)
    : getParakeetDownloadConsentMessage(options);
  return !question || confirm(question);
}

/**
 * Starts a Parakeet set-up in main. `shownFacts` is the download that the page showed before the click. Main
 * stops before the first request when a repair would fetch more, and then this asks with main's own facts.
 */
async function requestParakeetSetup(options, { shownFacts = null, isCancelled = () => false, onRetry = () => {} } = {}) {
  let acceptedDownload = getAcceptedParakeetDownload(shownFacts);
  for (;;) {
    const result = await window.electronAPI.setupTranscriptionEngine({
      ...options,
      ...(acceptedDownload ? { acceptedDownload } : {}),
    });
    if (result?.ok !== false || result.code !== 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED') return result;
    acceptedDownload = getAcceptedParakeetDownload(result.downloadFacts);
    if (!isCancelled() && !acceptedDownload) return result; // Nothing to ask about, so its message is shown.
    if (isCancelled() || !confirm(getParakeetReplacementConsentMessage({ downloadFacts: result.downloadFacts }))) {
      return { ok: false, code: 'PARAKEET_SETUP_CANCELLED', message: 'Nothing was downloaded.' };
    }
    onRetry();
  }
}

/** A new set-up has another operation ID: progress and Cancel must not follow the one before. */
function forgetParakeetSetupRun() {
  parakeetSetupProgress = null;
  parakeetSetupOperationId = null;
  parakeetSetupCancelSent = false;
}

/** Answers 'done', 'failed', 'cancelled', or 'blocked' while other work holds the set-up back. */
async function setupParakeetEngine(operation = 'install', { skipConfirm = false, shownFacts = parakeetEngineStatus?.downloadFacts } = {}) {
  if (isParakeetActionBlocked()) return 'blocked';
  if (!skipConfirm && !confirmParakeetDownload(operation)) return 'cancelled';
  parakeetEngineSettingsBusy = true;
  parakeetEngineOperation = operation === 'repair' ? 'repair' : 'install';
  forgetParakeetSetupRun();
  parakeetSetupCancelRequested = false;
  parakeetEngineOperationError = '';
  renderTranscriptionEngineSettings();
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
  if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  let setupResult = null;
  let failed = false;
  try {
    setupResult = await requestParakeetSetup(buildParakeetIpcOptions({ operation: parakeetEngineOperation }), {
      shownFacts: parakeetEngineOperation === 'repair' ? shownFacts : null,
      isCancelled: () => parakeetSetupCancelRequested,
      onRetry: () => {
        forgetParakeetSetupRun();
        renderTranscriptionEngineSettings();
      },
    });
    if (setupResult && setupResult.status) parakeetEngineStatus = setupResult;
    if (setupResult?.ok === false) {
      parakeetEngineOperationError = describeEngineFailure('parakeet', parakeetEngineOperation, setupResult);
    } else if (setupResult && setupResult.status === 'ready' && !parakeetSetupCancelRequested) {
      addLog('Parakeet v3 is ready. New recordings and imports will be transcribed on this device.');
    }
  } catch (error) {
    parakeetEngineOperationError = parakeetSetupCancelRequested ? '' : describeEngineFailure('parakeet', parakeetEngineOperation, error);
    if (typeof handleDownloadsIndicatorParakeetProgress === 'function') {
      handleDownloadsIndicatorParakeetProgress({
        operationId: parakeetSetupOperationId,
        operation: parakeetEngineOperation,
        phase: parakeetEngineOperationError ? 'error' : 'cancelled',
        message: window.errorMessageHelpers.rawErrorText(error),
      });
    }
  } finally {
    parakeetEngineOperation = null;
    parakeetSetupProgress = null;
    parakeetSetupOperationId = null;
    parakeetSetupCancelRequested = false;
    parakeetSetupCancelSent = false;
    const operationError = parakeetEngineOperationError;
    failed = Boolean(operationError);
    await refreshTranscriptionEngineStatus(null, { allowWhileBusy: true });
    parakeetEngineSettingsBusy = false;
    if (operationError) {
      parakeetEngineOperationError = operationError;
    }
    renderTranscriptionEngineSettings();
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
    if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
      refreshCurrentMeetingAudioOnlyUI();
    }
  }
  if (failed) return 'failed';
  // A cancel, in the page or in main, leaves no result that succeeded.
  if (!setupResult || setupResult.ok === false) return 'cancelled';
  return parakeetEngineStatus?.status === 'ready' ? 'done' : 'failed';
}

async function cancelParakeetSetup() {
  if (!parakeetEngineSettingsBusy
      || !['install', 'repair', 'validate'].includes(parakeetEngineOperation)) {
    if (getUntrackedParakeetSetup()) await cancelDownloadFromIndicator('parakeet');
    return;
  }
  parakeetSetupCancelRequested = true;
  renderTranscriptionEngineSettings();
  await sendParakeetSetupCancellation();
}

async function validateParakeetEngine() {
  if (isParakeetActionBlocked()) return;
  parakeetEngineSettingsBusy = true;
  parakeetEngineOperation = 'validate';
  parakeetSetupProgress = null;
  parakeetSetupOperationId = null;
  parakeetSetupCancelRequested = false;
  parakeetSetupCancelSent = false;
  parakeetEngineOperationError = '';
  renderTranscriptionEngineSettings();
  try {
    const result = await window.electronAPI.validateTranscriptionEngine(buildParakeetIpcOptions());
    if (result && result.status) parakeetEngineStatus = result;
    if (result?.ok === false) parakeetEngineOperationError = describeEngineFailure('parakeet', 'validate', result);
  } catch (error) {
    parakeetEngineOperationError = parakeetSetupCancelRequested ? '' : describeEngineFailure('parakeet', 'validate', error);
    if (typeof handleDownloadsIndicatorParakeetProgress === 'function') {
      handleDownloadsIndicatorParakeetProgress({
        operationId: parakeetSetupOperationId,
        operation: 'validate',
        phase: parakeetEngineOperationError ? 'error' : 'cancelled',
        message: window.errorMessageHelpers.rawErrorText(error),
      });
    }
  } finally {
    parakeetEngineOperation = null;
    parakeetSetupProgress = null;
    parakeetSetupOperationId = null;
    parakeetSetupCancelRequested = false;
    parakeetSetupCancelSent = false;
    const operationError = parakeetEngineOperationError;
    await refreshTranscriptionEngineStatus(null, { allowWhileBusy: true });
    parakeetEngineSettingsBusy = false;
    if (operationError) {
      parakeetEngineOperationError = operationError;
    }
    renderTranscriptionEngineSettings();
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
    if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
      refreshCurrentMeetingAudioOnlyUI();
    }
  }
}

async function removeParakeetEngine() {
  if (isParakeetActionBlocked()) return;
  const isStoreBuild = Boolean(
    parakeetEngineStatus?.bundledRuntime
    || (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild),
  );
  const isCpuParakeet = parakeetEngineStatus?.device === 'cpu';
  const keepNote = 'Your recordings and transcripts will be kept. Parakeet v3 can\'t transcribe new recordings until you download the model again.';
  const confirmed = confirm(
    isStoreBuild
      ? `Remove the downloaded Parakeet v3 model from this device? ${keepNote}`
      : (isCpuParakeet
        ? `Remove the Parakeet v3 model and its CPU runtime files from this device? ${keepNote}`
        : `Remove Parakeet v3 and its GPU runtime from this device? ${keepNote}`),
  );
  if (!confirmed) return;

  parakeetEngineSettingsBusy = true;
  parakeetEngineOperation = 'remove';
  parakeetEngineOperationError = '';
  renderTranscriptionEngineSettings();
  if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  try {
    const result = await window.electronAPI.removeTranscriptionEngine(buildParakeetIpcOptions());
    if (result && result.status) parakeetEngineStatus = result;
    if (result && result.ok === false) {
      parakeetEngineOperationError = describeEngineFailure('parakeet', 'remove', result);
    } else {
      if (typeof clearResolvedDownloadFailures === 'function') {
        clearResolvedDownloadFailures('parakeet');
      }
      addLog('Parakeet v3 was removed. Download the model again in Settings > Transcription to transcribe new recordings.');
    }
  } catch (error) {
    parakeetEngineOperationError = describeEngineFailure('parakeet', 'remove', error);
  } finally {
    parakeetEngineOperation = null;
    const operationError = parakeetEngineOperationError;
    await refreshTranscriptionEngineStatus(null, { allowWhileBusy: true });
    parakeetEngineSettingsBusy = false;
    if (operationError) {
      parakeetEngineOperationError = operationError;
    }
    renderTranscriptionEngineSettings();
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
    if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
      refreshCurrentMeetingAudioOnlyUI();
    }
  }
}

function ensureParakeetSetupProgressListener() {
  if (parakeetSetupProgressListenerBound) return;
  if (typeof window.electronAPI?.onTranscriptionEngineSetupProgress !== 'function') return;
  parakeetSetupProgressListenerBound = true;
  registerCleanup(window.electronAPI.onTranscriptionEngineSetupProgress(handleParakeetSetupProgress));
}

function setupTranscriptionEngineSettings() {
  if (transcriptionEngineSettingsListenersBound) return;
  transcriptionEngineSettingsListenersBound = true;
  const parakeetTab = document.getElementById('settings-parakeet-tab');
  const qwenTab = document.getElementById('settings-qwen-tab');
  parakeetTab?.addEventListener('click', () => setSettingsTranscriptionTab('parakeet'));
  qwenTab?.addEventListener('click', () => setSettingsTranscriptionTab('qwen3-asr'));
  const handleSwitcherKeydown = (event) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      setSettingsTranscriptionTab(settingsTranscriptionActiveTab === 'qwen3-asr' ? 'parakeet' : 'qwen3-asr', { focus: true });
    } else if (event.key === 'Home') {
      event.preventDefault();
      setSettingsTranscriptionTab('parakeet', { focus: true });
    } else if (event.key === 'End') {
      event.preventDefault();
      setSettingsTranscriptionTab('qwen3-asr', { focus: true });
    }
  };
  parakeetTab?.addEventListener('keydown', handleSwitcherKeydown);
  qwenTab?.addEventListener('keydown', handleSwitcherKeydown);
  setSettingsTranscriptionTab(transcriptionEnginePreferences?.activeEngine === 'qwen3-asr' ? 'qwen3-asr' : 'parakeet');

  document.getElementById('parakeet-use-btn')?.addEventListener('click', () => {
    if (isParakeetActionBlocked()) return;
    useTranscriptionEngine(ENGINE_PARAKEET);
  });
  document.getElementById('qwen-model-list')?.addEventListener('click', (event) => {
    const btn = event.target?.closest?.('button[data-qwen-action]');
    if (!btn || btn.disabled) return;
    const action = btn.dataset.qwenAction;
    const modelId = btn.dataset.modelId || 'qwen3-asr-0.6b';
    if (action === 'recheck') {
      void refreshQwen3AsrEngineStatus();
    } else if (action === 'download') {
      void setupQwen3AsrModel(modelId, { repair: false });
    } else if (action === 'repair') {
      void setupQwen3AsrModel(modelId, { repair: true });
    } else if (action === 'cancel') {
      void cancelQwen3AsrSetup();
    } else if (action === 'use') {
      useTranscriptionEngine(ENGINE_QWEN3_ASR, modelId);
    } else if (action === 'remove') {
      void removeQwen3AsrModel(modelId);
    }
  });

  const vocabInput = document.getElementById('qwen-custom-vocabulary');
  vocabInput?.addEventListener('input', () => {
    const maxChars = typeof QWEN3_ASR_MAX_CONTEXT_CHARS === 'number' ? QWEN3_ASR_MAX_CONTEXT_CHARS : 1000;
    const clamped = typeof clampQwenContextTerms === 'function'
      ? clampQwenContextTerms(vocabInput.value)
      : String(vocabInput.value || '').slice(0, maxChars);
    if (vocabInput.value !== clamped) {
      vocabInput.value = clamped;
    }
    const vocabCount = document.getElementById('qwen-vocabulary-count');
    if (vocabCount) {
      vocabCount.textContent = `${Array.from(clamped).length} / ${maxChars}`;
    }
    persistTranscriptionEnginePreferences({
      qwen3Asr: { contextTerms: clamped },
    });
  });

  document.getElementById('parakeet-adapter-select')?.addEventListener('change', (event) => {
    const select = event.target;
    const adapterId = String(select?.value || '').trim();
    const selectedOption = select?.selectedOptions?.[0];
    const device = String(selectedOption?.dataset?.device || '').trim();
    if (!adapterId) return;
    persistTranscriptionEnginePreferences({ parakeet: { adapterId, device } });
    void refreshTranscriptionEngineStatus({ adapterId, ...(device ? { device } : {}) });
  });
  document.getElementById('parakeet-setup-btn')?.addEventListener('click', () => {
    void setupParakeetEngine('install');
  });
  document.getElementById('parakeet-repair-btn')?.addEventListener('click', () => {
    void setupParakeetEngine('repair');
  });
  document.getElementById('parakeet-cancel-btn')?.addEventListener('click', () => {
    void cancelParakeetSetup();
  });
  document.getElementById('parakeet-recheck-btn')?.addEventListener('click', () => {
    // The status only repeats the result of the last check. An installed engine is checked again.
    if (parakeetEngineStatus?.status === 'device-unavailable' && parakeetEngineStatus.installed) {
      void validateParakeetEngine();
      return;
    }
    void refreshTranscriptionEngineStatus();
  });
  document.getElementById('parakeet-validate-btn')?.addEventListener('click', () => {
    void validateParakeetEngine();
  });
  document.getElementById('parakeet-remove-btn')?.addEventListener('click', () => {
    void removeParakeetEngine();
  });
  ensureParakeetSetupProgressListener();
}
