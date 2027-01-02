// Settings for Speaker Identification and Summaries & Chat: status, progress and set-up.

const AI_ADDON_PROGRESS_LOG_INTERVAL_MS = 1000;
const aiAddonProgressLogState = {
  diarization: { lastKey: '', lastPercent: -1, lastAt: 0, errorLogged: false },
  summary: { lastKey: '', lastPercent: -1, lastAt: 0, errorLogged: false },
};

function logAiAddonErrorOnce(feature, message) {
  const state = aiAddonProgressLogState[feature];
  const text = String(message || '').trim();
  if (!state || !text || state.errorLogged) {
    return false;
  }
  state.errorLogged = true;
  addLog(text, 'error');
  appendAiAddonLog(`ERROR: ${text}`);
  return true;
}

function logAiAddonCancel(message) {
  addLog(message, 'warning');
  appendAiAddonLog(message);
}

function renderAiAddonProgress(feature) {
  const state = aiAddonDownloadState[feature];
  const progressEl = document.getElementById(`${feature}-progress`);
  const progressBar = document.getElementById(`${feature}-progress-bar`);
  const progressText = document.getElementById(`${feature}-progress-text`);
  const cancelButton = document.getElementById(`cancel-${feature === 'summary' ? 'summary' : 'diarization'}-btn`);
  if (feature === 'summary' && typeof summaryLibrary === 'function' && summaryLibrary()) {
    if (progressEl) {
      if (progressEl.style) progressEl.style.display = 'none';
      progressEl.hidden = true;
    }
    if (cancelButton) {
      if (cancelButton.style) cancelButton.style.display = 'none';
      cancelButton.hidden = true;
    }
    return;
  }
  const terminalMessage = /ready|failed|error|cancel|unsupported|not supported/i.test((state && state.message) || '');
  const isTerminal = Boolean(state && (state.terminal || state.error)) || terminalMessage;
  const showCancel = Boolean(state && state.active && !(state.terminal || state.error) && (!isTerminal || state.cancelling));

  const syncProgressView = ({ el, bar, textEl, cancelEl }) => {
    if (!state || !el || !bar || !textEl) {
      if (cancelEl) {
        cancelEl.style.display = showCancel ? 'inline-flex' : 'none';
        cancelEl.disabled = Boolean(state && state.cancelling);
        cancelEl.toggleAttribute?.('aria-busy', Boolean(state && state.cancelling));
      }
      return;
    }
    el.style.display = state.active ? 'block' : 'none';
    el.setAttribute?.('aria-busy', state.active && !state.cancelling ? 'true' : 'false');
    bar.style.width = `${Math.max(0, Math.min(100, state.percent || 0))}%`;
    textEl.textContent = state.cancelling ? 'Stopping…' : (state.message || 'Starting…');
    setErrorDetailsAfter(textEl, state.error ? state.details : '');
    if (cancelEl) {
      cancelEl.style.display = showCancel ? 'inline-flex' : 'none';
      cancelEl.disabled = Boolean(state.cancelling);
      cancelEl.textContent = state.cancelling ? 'Stopping…' : 'Pause';
      cancelEl.toggleAttribute?.('aria-busy', Boolean(state.cancelling));
    }
  };

  syncProgressView({ el: progressEl, bar: progressBar, textEl: progressText, cancelEl: cancelButton });
  if (feature === 'diarization') {
    // The running set-up, or the one that was just paused, says by itself what is saved.
    const statusText = document.getElementById('diarization-status-text');
    if (statusText && state?.active && !state.error) statusText.hidden = true;
    const badge = document.getElementById('diarization-status-badge');
    if (showCancel && badge?.textContent === 'Paused') setStatusBadge(badge, 'downloading');
    syncProgressView({
      el: document.getElementById('home-diarization-progress'),
      bar: document.getElementById('home-diarization-progress-bar'),
      textEl: document.getElementById('home-diarization-progress-text'),
      cancelEl: document.getElementById('home-cancel-diarization-btn'),
    });
  }
}

function setAiAddonProgressState(feature, updates = {}) {
  if (!aiAddonDownloadState[feature]) {
    return;
  }

  const starting = updates.active === true && updates.terminal === undefined && updates.error === undefined;
  // The hide timer of the run before must not end this one.
  if (updates.active === true && !updates.terminal) clearAiAddonProgressHideTimer(feature);
  aiAddonDownloadState[feature] = {
    ...aiAddonDownloadState[feature],
    ...(starting ? { terminal: false, error: false } : {}),
    ...updates,
  };
  renderAiAddonProgress(feature);
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  if (feature === 'diarization' && typeof updateHomeAiAddonCTA === 'function' && aiAddonStatusSnapshot) {
    updateHomeAiAddonCTA(aiAddonStatusSnapshot);
  }
  if (feature === 'summary' && aiAddonStatusSnapshot?.summaryLibrary) {
    if (typeof updateSummaryModelLibraryProgressInPlace === 'function') {
      updateSummaryModelLibraryProgressInPlace(aiAddonStatusSnapshot.summaryLibrary);
    } else if (typeof renderSummaryModelLibrary === 'function') {
      renderSummaryModelLibrary(aiAddonStatusSnapshot.summaryLibrary);
    }
  }
  if (typeof renderOnboardingWizardIfOpen === 'function') {
    renderOnboardingWizardIfOpen();
  }
}

const aiAddonProgressHideTimers = {
  diarization: null,
  summary: null,
};

function clearAiAddonProgressHideTimer(feature) {
  const timer = aiAddonProgressHideTimers[feature];
  if (timer) {
    clearTimeout(timer);
    aiAddonProgressHideTimers[feature] = null;
  }
}

function hideAiAddonProgressSoon(feature, delayMs = 2500) {
  clearAiAddonProgressHideTimer(feature);
  aiAddonProgressHideTimers[feature] = setTimeout(() => {
    aiAddonProgressHideTimers[feature] = null;
    const state = aiAddonDownloadState[feature];
    if (state && !state.cancelling && !state.error) {
      setAiAddonProgressState(feature, { active: false, cancelling: false, terminal: false, error: false });
      if (aiAddonStatusSnapshot) {
        updateAiAddonSettings(aiAddonStatusSnapshot);
        updateHomeAiAddonCTA(aiAddonStatusSnapshot);
      }
    }
  }, delayMs);
}

/** What the page shows about a failed action: `{ message, details }`. Without a model name it is about the feature. */
function describeAiAddonFailure(feature, action, error, name = '') {
  const { message, details } = window.aiAddonErrorHelpers.describeAddonError(error, { feature, action, name });
  return { message, details };
}

/** Says that a check, a removal or another action of an add-on did not work. Main keeps no trace of a refusal. A cancelled one says nothing. */
function reportAiAddonFailure(feature, action, error, name = '') {
  const { message, details, isCancelled } = window.aiAddonErrorHelpers.describeAddonError(error, { feature, action, name });
  if (!isCancelled) showAppToast(message, 'error', undefined, { details });
}

/** A cancel is no error. Main sends the status from before with it, and that can be the error of an earlier try. */
function isAiAddonProgressError(progress) {
  return progress.phase === 'error' || (progress.status === 'error' && progress.phase !== 'cancelled');
}

function handleAiAddonProgress(progress) {
  if (!progress || (progress.feature !== 'summary' && progress.feature !== 'diarization')) {
    return;
  }

  if (typeof handleDownloadsIndicatorAiAddonProgress === 'function') {
    handleDownloadsIndicatorAiAddonProgress(progress);
  }

  const percent = Number.isFinite(progress.percent)
    ? progress.percent
    : aiAddonDownloadState[progress.feature].percent;
  const fallbackPercent = progress.phase === 'extracting-runtime' && !Number.isFinite(progress.percent) ? 90 : percent;
  const isActive = isAiAddonProgressPhase(progress) && progress.status !== 'ready';
  const isCancelled = progress.phase === 'cancelled';
  const isError = isAiAddonProgressError(progress);
  const isTerminal = progress.status === 'ready'
    || isError
    || progress.status === 'notConfigured'
    || isCancelled
    || progress.phase === 'cancelled'
    || progress.phase === 'notConfigured'
    || progress.phase === 'unsupported';

  if (isTerminal) {
    const keepReadyProgress = progress.status === 'ready' && progress.phase !== 'cancelled';
    const holdProgress = keepReadyProgress || isError;
    let terminalPercent = aiAddonDownloadState[progress.feature].percent || 0;
    if (keepReadyProgress) {
      terminalPercent = 100;
    } else if (isError) {
      terminalPercent = Math.max(terminalPercent, 100);
    } else if (isCancelled) {
      terminalPercent = 0;
    }
    setAiAddonProgressState(progress.feature, {
      active: holdProgress || isCancelled,
      terminal: true,
      error: isError,
      cancelling: false,
      percent: terminalPercent,
      message: progress.message || '',
      ...(isError ? describeAiAddonFailure(progress.feature, progress.operation === 'validate' ? 'validate' : 'setup', progress, resolveDownloadsIndicatorModelLabel(progress.modelId)) : {}),
      modelId: progress.modelId || aiAddonDownloadState[progress.feature].modelId || null,
    });
    if (isError) {
      clearAiAddonProgressHideTimer(progress.feature);
    } else if (holdProgress || isCancelled) {
      if (aiAddonProgressLogState[progress.feature]) {
        aiAddonProgressLogState[progress.feature].errorLogged = false;
      }
      hideAiAddonProgressSoon(progress.feature, progress.status === 'ready' ? 2500 : 5000);
    } else {
      if (aiAddonProgressLogState[progress.feature]) {
        aiAddonProgressLogState[progress.feature].errorLogged = false;
      }
      clearAiAddonProgressHideTimer(progress.feature);
    }
    if (progress.status !== 'ready') {
      setTimeout(() => refreshAiAddonSettings(), 0);
    }
    return;
  }

  if (isActive) {
    if (aiAddonDownloadState[progress.feature].cancelling) {
      return;
    }
    clearAiAddonProgressHideTimer(progress.feature);
    if (aiAddonProgressLogState[progress.feature]) {
      aiAddonProgressLogState[progress.feature].errorLogged = false;
    }
    setAiAddonProgressState(progress.feature, {
      active: true,
      terminal: false,
      error: false,
      cancelling: false,
      percent: Math.max(0, Math.min(100, fallbackPercent || 0)),
      downloadedBytes: progress.downloadedBytes,
      totalBytes: progress.totalBytes,
      speedBytesPerSec: progress.speedBytesPerSec,
      etaSeconds: progress.etaSeconds,
      message: formatAiAddonProgressText(progress),
      modelId: progress.modelId || aiAddonDownloadState[progress.feature].modelId || null,
    });
  }
}

function renderFootprintRows(container, rows) {
  if (!container) {
    return;
  }

  clearElement(container);
  rows.filter((row) => row && row.value).forEach((row) => {
    const item = document.createElement('div');
    item.className = 'footprint-row';
    const labelEl = document.createElement('span');
    labelEl.className = 'footprint-label';
    labelEl.textContent = String(row.label || '');
    const valueEl = document.createElement('span');
    valueEl.className = row.isValue ? 'footprint-value is-value' : 'footprint-value';
    valueEl.textContent = String(row.value || '');
    item.appendChild(labelEl);
    item.appendChild(valueEl);
    container.appendChild(item);
  });
}

/** An estimate has its own label, so it does not read as an installation that is there already. */
function describeInstalledSize(installed, estimated) {
  if (!installed && estimated) return { label: 'Estimated installed size', value: `about ${formatBytes(estimated)}`, isValue: true };
  return { label: 'Installed', value: installed ? formatBytes(installed) : 'Not installed', isValue: Boolean(installed) };
}

function updateDiarizationFootprint(diarization) {
  renderDiarizationDownloadFacts(document.getElementById('diarization-footprint'), diarization, aiAddonDownloadState.diarization);
  const unsupportedRows = getUnsupportedAiAddonFootprintRows(diarization);
  if (unsupportedRows) {
    renderFootprintRows(document.getElementById('diarization-footprint'), unsupportedRows);
    return;
  }

  if (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode === null && typeof getCachedDistributionMode === 'function') {
    void getCachedDistributionMode().then(() => {
      if (cachedDistributionMode !== null) {
        updateDiarizationFootprint(aiAddonStatusSnapshot?.features?.diarization || diarization);
      }
    });
  }

  const storage = diarization && diarization.storage;
  const installed = storage && storage.installedBytes;
  const estimatedInstalled = storage && storage.estimatedInstalledBytes;
  const platform = typeof getRendererPlatform === 'function' ? getRendererPlatform() : undefined;
  const acceleration = diarization && diarization.availability && diarization.availability.acceleration;
  const isStoreBuild = Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild);
  const runtimeLabel = getDiarizationHardwareRequirement({ platform, acceleration, isStoreBuild });
  const downloadState = aiAddonDownloadState.diarization;
  renderFootprintRows(document.getElementById('diarization-footprint'), [
    { label: 'Progress', value: downloadState.active ? `${Math.round(downloadState.percent || 0)}%` : null },
    describeInstalledSize(installed, estimatedInstalled),
    { label: 'Hardware', value: runtimeLabel },
    { label: 'Saved data', value: 'Existing recordings and speaker names remain untouched' },
  ]);
}

function updateSummaryFootprint(summary) {
  const unsupportedRows = getUnsupportedAiAddonFootprintRows(summary);
  if (unsupportedRows) {
    renderFootprintRows(document.getElementById('summary-footprint'), unsupportedRows);
    return;
  }

  const storage = summary && summary.storage;
  const estimatedModel = storage && storage.estimatedModelBytes;
  const estimatedRuntime = storage && storage.estimatedRuntimeBytes;
  const installed = storage && storage.installedBytes;
  const estimatedInstalled = storage && storage.estimatedInstalledBytes;
  const runtimeLabel = summary && summary.artifact && summary.artifact.acceleration === 'metal'
    ? 'Apple Silicon (Metal)'
    : 'NVIDIA GPU (CUDA)';
  const isStoreBuild = Boolean(
    (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild)
    || summary?.runtimeCache?.bundledRuntime
    || summary?.bundledRuntime
    || summary?.storage?.bundledRuntime,
  );
  const downloadState = aiAddonDownloadState.summary;
  renderFootprintRows(document.getElementById('summary-footprint'), [
    { label: 'Model', value: summary && summary.artifact && summary.artifact.label, isValue: true },
    { label: 'Model download', value: estimatedModel ? formatBytes(estimatedModel) : null, isValue: true },
    isStoreBuild
      ? { label: 'Runtime', value: 'Included with app' }
      : { label: 'Runtime download', value: estimatedRuntime ? formatBytes(estimatedRuntime) : null, isValue: true },
    { label: 'Progress', value: downloadState.active ? `${Math.round(downloadState.percent || 0)}%` : null },
    describeInstalledSize(installed, estimatedInstalled),
    { label: 'Hardware', value: runtimeLabel },
  ]);
}

function updateAiAddonFootprintWarning(status) {
  const warningEl = document.getElementById('ai-addon-footprint-warning');
  if (!warningEl) {
    return;
  }

  const warnings = status && status.footprint && Array.isArray(status.footprint.warnings)
    ? status.footprint.warnings
    : [];
  if (!warnings.length) {
    warningEl.style.display = 'none';
    warningEl.textContent = '';
    return;
  }

  warningEl.textContent = warnings.join(' ');
  warningEl.style.display = 'block';
}

function setAiAddonControlsDisabled(disabled) {
  [
    'setup-diarization-btn',
    'home-setup-diarization-btn',
    'validate-diarization-btn',
    'remove-diarization-btn',
    'summary-profile-select',
    'setup-summary-btn',
    'validate-summary-btn',
    'remove-summary-btn',
  ].forEach((id) => {
    const element = document.getElementById(id);
    if (element) {
      element.disabled = disabled;
    }
  });
}

function applyAiAddonButtonState({ setupButton, validateButton, removeButton, controlState, setupLabel, validateLabel, removeLabel, setupHidden }) {
  const state = controlState || { canConfigure: false, canValidate: false, canRemove: false };
  const isBusyButton = (button) => Boolean(button && (button.classList?.contains('is-loading') || button.dataset?.loading === 'true'));
  if (setupButton) {
    const busy = isBusyButton(setupButton);
    setupButton.disabled = busy || !state.canConfigure;
    if (setupHidden !== undefined) setupButton.hidden = setupHidden;
    if (setupLabel && !busy) {
      setupButton.textContent = setupLabel;
    }
  }
  if (validateButton) {
    const busy = isBusyButton(validateButton);
    validateButton.disabled = busy || !state.canValidate;
    if (validateLabel && !busy) {
      validateButton.textContent = validateLabel;
    }
  }
  if (removeButton) {
    const busy = isBusyButton(removeButton);
    removeButton.disabled = busy || !state.canRemove;
    if (removeLabel && !busy) {
      removeButton.textContent = removeLabel;
    }
  }
}

function appendAiAddonLog(text) {
  const logDiv = document.getElementById('ai-addon-log');
  const logOutput = document.getElementById('ai-addon-log-output');
  if (!logDiv || !logOutput) {
    return;
  }

  const now = new Date();
  const timestamp = `${now.toLocaleDateString()} ${now.toLocaleTimeString()}`;
  const stamped = toLogText(text).split('\n').map((line) => `[${timestamp}] ${line}`).join('\n');
  logDiv.style.display = 'block';
  logOutput.textContent += `${stamped}\n`;
  const rawLines = logOutput.textContent.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  if (rawLines.length > MAX_PROGRESS_LOG_ENTRIES) {
    logOutput.textContent = `${rawLines.slice(-MAX_PROGRESS_LOG_ENTRIES).join('\n')}\n`;
  }
  logOutput.scrollTop = logOutput.scrollHeight;
}

function shouldLogAiAddonProgress(progress) {
  if (!progress || (progress.feature !== 'summary' && progress.feature !== 'diarization') || !progress.message) {
    return false;
  }

  const state = aiAddonProgressLogState[progress.feature];
  const percent = Number.isFinite(progress.percent) ? Math.round(progress.percent) : null;
  const key = `${progress.phase || ''}:${progress.status || ''}:${progress.message}`;
  const now = Date.now();
  const terminal = progress.status === 'ready'
    || progress.status === 'error'
    || progress.status === 'notConfigured'
    || progress.phase === 'cancelled'
    || progress.phase === 'notConfigured'
    || progress.phase === 'unsupported';

  if (terminal || key !== state.lastKey) {
    state.lastKey = key;
    state.lastPercent = percent ?? state.lastPercent;
    state.lastAt = now;
    return true;
  }

  if (percent !== null && Math.abs(percent - state.lastPercent) >= 5 && now - state.lastAt >= AI_ADDON_PROGRESS_LOG_INTERVAL_MS) {
    state.lastPercent = percent;
    state.lastAt = now;
    return true;
  }

  return false;
}

async function refreshChatEligibility() {
  if (!window.electronAPI?.getHistoryQaEligibility) return;
  chatState.eligibility = await window.electronAPI.getHistoryQaEligibility();
  renderChatOnboardingAndComposer();
}

function renderChatModelChoice() {
  const select = document.getElementById('chat-model-select');
  const labelPill = document.getElementById('chat-model-label');
  const manage = document.getElementById('chat-manage-models');
  const library = summaryLibrary();
  if (!select || !manage) return;
  if (!library) {
    select.hidden = true;
    if (labelPill) labelPill.hidden = true;
    manage.hidden = true;
    return;
  }
  const usable = usableSummaryModels(library);
  let saved = (chatState.activeThread ? chatState.activeThread.modelId : chatState.pendingModelId) || '';
  const savedModel = library.models?.find((model) => model.modelId === saved);
  const replacementModel = saved && !summaryModelHasFiles(savedModel || {}) && saved === 'bonsai-2-27b-q2-0'
    ? usable.find((model) => model.modelId === 'bonsai-2.5-27b-q2-0')
    : null;
  if (saved && !summaryModelHasFiles(savedModel || {}) && (replacementModel || usable.some((model) => model.modelId === library.defaultModelId))) {
    const nextModelId = replacementModel
      ? (replacementModel.modelId === library.defaultModelId ? null : replacementModel.modelId)
      : null;
    const thread = chatState.activeThread;
    if (thread && chatState.resettingRemovedModelThreadId !== thread.id) {
      chatState.resettingRemovedModelThreadId = thread.id;
      void window.electronAPI.updateChatThreadModel({ threadId: thread.id, modelId: nextModelId }).then((result) => {
        if (chatState.activeThread?.id === thread.id) {
          chatState.activeThread = result?.thread || { ...thread, modelId: nextModelId };
          chatState.resettingRemovedModelThreadId = null;
          showAppToast(
            replacementModel
              ? `Bonsai 2 27B was replaced by ${replacementModel.modelName}.`
              : `The removed model was replaced with your main model, ${summaryModelName(library.defaultModelId, library)}.`,
          );
          renderChatOnboardingAndComposer();
        }
      }).catch((error) => showChatFailure(error, 'This chat’s model could not be changed. Choose one in Chat.'))
        .finally(() => { chatState.resettingRemovedModelThreadId = null; });
    } else if (!thread) chatState.pendingModelId = nextModelId;
    saved = nextModelId || '';
  }
  const defaultUsable = usable.some((model) => model.modelId === library.defaultModelId);
  const hasUnavailableSaved = Boolean(saved && !usable.some((model) => model.modelId === saved));
  const hasInstalledModel = Boolean(library.models?.some((m) => m.installed));
  const summaryFeature = aiAddonStatusSnapshot?.features?.summary || null;
  const hardwareContextKnown = Boolean(
    (typeof homePromptContext !== 'undefined' && homePromptContext && homePromptContext.platform)
    || (typeof lastGpuCheckInfo !== 'undefined' && lastGpuCheckInfo)
    || (typeof lastStoreSystemCudaStatus !== 'undefined' && lastStoreSystemCudaStatus)
    || (summaryFeature && summaryFeature.availability),
  );
  const hardwareSupported = !hardwareContextKnown || typeof isSummaryHardwareEligible !== 'function'
    ? true
    : isSummaryHardwareEligible(getSummaryHardwareContext(aiAddonStatusSnapshot));
  const hideUninstalledSetupAction = usable.length === 0 && !hardwareSupported;
  manage.hidden = hideUninstalledSetupAction;
  manage.textContent = usable.length ? 'Manage models' : (hasInstalledModel ? 'Manage models' : 'Set up Summaries & Chat');
  manage.onclick = openSettingsAtSummaryAddon;

  if (usable.length === 0 && !hasUnavailableSaved) {
    select.hidden = true;
    if (labelPill) labelPill.hidden = true;
    return;
  }
  if (usable.length === 1 && !hasUnavailableSaved) {
    select.hidden = true;
    if (labelPill) {
      labelPill.hidden = false;
      labelPill.textContent = usable[0].modelName;
    }
    return;
  }

  if (labelPill) labelPill.hidden = true;
  select.hidden = false;
  select.replaceChildren();
  if (!defaultUsable) {
    select.add(new Option('Choose an installed model', ''));
  }
  for (const model of usable) {
    const isDefault = defaultUsable && model.modelId === library.defaultModelId;
    select.add(new Option(isDefault ? `${model.modelName} · Main` : model.modelName, isDefault ? '' : model.modelId));
  }
  if (hasUnavailableSaved) {
    select.add(new Option(`${summaryModelName(saved, library)} · unavailable`, saved));
  }
  select.value = (saved && (!defaultUsable || saved !== library.defaultModelId)) ? saved : '';
  // While a chat loads it is not known whose model this is.
  const isLocked = () => Boolean(chatState.sending) || chatThreadDetailPending();
  select.disabled = isLocked();
  select.onchange = async () => {
    if (isLocked()) { renderChatModelChoice(); return; }
    const modelId = select.value || null;
    try {
      const threadId = chatState.activeThread?.id;
      if (threadId) {
        const result = await window.electronAPI.updateChatThreadModel({ threadId, modelId });
        if (chatState.activeThread?.id !== threadId) return;
        if (result?.thread) chatState.activeThread = result.thread;
        else chatState.activeThread.modelId = modelId;
      } else chatState.pendingModelId = modelId;
      renderChatOnboardingAndComposer();
    } catch (error) { showChatFailure(error, 'The model could not be changed. Try again.'); renderChatModelChoice(); }
  };
}

function updateAiAddonSettings(status) {
  if (typeof syncSummaryRuntimeCheckingPoll === 'function') syncSummaryRuntimeCheckingPoll(status);
  if (typeof renderSummaryModelLibrary === 'function') renderSummaryModelLibrary(status?.summaryLibrary);
  if (typeof renderChatModelChoice === 'function') renderChatModelChoice();
  if (typeof renderSettingsLinkSigns === 'function') renderSettingsLinkSigns();
  const diarization = status && status.features && status.features.diarization;
  const summary = status && status.features && status.features.summary;
  const library = status && status.summaryLibrary;
  const usableInLibrary = library ? usableSummaryModels(library) : [];
  const hasInstalledSummaryError = Boolean(library?.models?.some((m) => summaryModelHasFiles(m) && (m.status === 'error' || m.removalPending)));
  const needsSummaryRepair = Boolean(library?.models?.some((m) => m.installed && summaryModelNeedsRepair(m)));
  const diarizationUnsupported = diarization && diarization.status === 'unsupported';
  const diarizationSetupLocking = isAiAddonSetupLockingControls({
    featureStatus: diarization && diarization.status,
    progressActive: aiAddonDownloadState.diarization.active,
    progressTerminal: Boolean(aiAddonDownloadState.diarization.terminal),
  });
  const summarySetupLocking = isAiAddonSetupLockingControls({
    featureStatus: summary && summary.status,
    progressActive: aiAddonDownloadState.summary.active,
    progressTerminal: Boolean(aiAddonDownloadState.summary.terminal),
  });
  const effectiveSummaryStatus = summarySetupLocking
    ? 'downloading'
    : (summary && summary.status === 'unsupported'
      ? 'unsupported'
      : library
        ? (usableInLibrary.length > 0 ? 'ready'
          : hasInstalledSummaryError ? 'error'
            : needsSummaryRepair ? 'needsRepair' : (summary?.status || 'notConfigured'))
        : (summary?.status || 'notConfigured'));
  const overallStatus = diarizationSetupLocking || summarySetupLocking
    ? 'downloading'
    : resolveAiAddonsHeaderStatus([diarization?.status, effectiveSummaryStatus]);

  setStatusBadge(document.getElementById('ai-addons-status-badge'), overallStatus);

  const diarizationCard = document.getElementById('diarization-addon-card');
  const summaryCard = document.getElementById('summary-addon-card');
  if (diarizationCard) {
    diarizationCard.classList.toggle('is-unsupported', Boolean(diarizationUnsupported));
  }
  if (summaryCard) {
    summaryCard.classList.toggle('is-unsupported', Boolean(summary && summary.status === 'unsupported'));
  }

  if (diarization) {
    const speakerBadge = document.getElementById('diarization-status-badge');
    setStatusBadge(speakerBadge, diarization.status);
    const speakerFacts = diarization.storage?.downloadFacts;
    const savedSpeakerBytes = isDownloadStarted('diarization') ? speakerFacts?.savedBytes || 0 : 0;
    const isSpeakerPartWaiting = savedSpeakerBytes > 0 && diarization.status === 'notConfigured' && !diarizationSetupLocking;
    if (isSpeakerPartWaiting && speakerBadge) speakerBadge.textContent = 'Paused';
    const diarizationControlState = buildAiAddonControlState({
      feature: diarization,
      type: 'diarization',
      setupActive: diarizationSetupLocking,
      unsupported: diarizationUnsupported,
    });

    applyAiAddonButtonState({
      setupButton: document.getElementById('setup-diarization-btn'),
      validateButton: document.getElementById('validate-diarization-btn'),
      removeButton: document.getElementById('remove-diarization-btn'),
      controlState: diarizationControlState,
      setupLabel: savedSpeakerBytes > 0 ? 'Resume' : getDiarizationSetupButtonLabel(),
      setupHidden: diarization.status === 'ready',
      validateLabel: getAiAddonValidateButtonLabel(),
      removeLabel: getAiAddonRemoveButtonLabel(),
    });

    const statusText = document.getElementById('diarization-status-text');
    if (statusText && isSpeakerPartWaiting) {
      statusText.textContent = window.formatters.describeSavedPart(savedSpeakerBytes, speakerFacts.totalBytes);
      statusText.hidden = Boolean(aiAddonDownloadState.diarization.active && !aiAddonDownloadState.diarization.error);
      setErrorDetailsAfter(statusText, '');
    } else if (statusText) {
      const rendererPlatform = typeof getRendererPlatform === 'function' ? getRendererPlatform() : undefined;
      const isStoreBuild = Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild);
      const missingDirectWinGpu = rendererPlatform === 'win32'
        && !isStoreBuild
        && diarization.status === 'notConfigured'
        && typeof homePromptContext !== 'undefined'
        && homePromptContext?.hasNvidiaGpu === false;
      const hasActionableReason = Boolean(
        diarization.error
        || (diarization.validation && diarization.validation.message)
        || (diarization.cache && diarization.cache.reason)
        || (diarization.runtimeCache && diarization.runtimeCache.reason)
        || (diarization.availability && diarization.availability.reason)
      );
      let statusMessage = '';
      if (diarization.status !== 'notConfigured' || hasActionableReason) {
        statusMessage = getDiarizationSetupMessage(diarization, {
          platform: rendererPlatform,
          isStoreBuild,
        });
      } else if (diarization.cliPresent === false) {
        statusMessage = diarization.cliMissingMessage || '';
      }
      // What it does, the size and the hardware stand above already, so only the reason is given here.
      if (missingDirectWinGpu) {
        statusMessage = `${statusMessage} Requires an NVIDIA GPU (CUDA); none was detected on this Windows PC.`.trim();
      }
      statusText.textContent = statusMessage;
      statusText.hidden = !statusMessage;
      setErrorDetailsAfter(statusText, statusMessage ? describeFeatureReason(diarization, 'diarization').details : '');
    }
    if (aiAddonDownloadState.diarization.error && diarization.status === 'ready') {
      clearAiAddonProgressHideTimer('diarization');
      setAiAddonProgressState('diarization', { active: false, terminal: false, error: false, cancelling: false, message: '' });
    } else if (
      aiAddonDownloadState.diarization.active
      && !aiAddonDownloadState.diarization.error
      && isAiAddonTerminalStatus(diarization.status)
      && !aiAddonProgressHideTimers.diarization
    ) {
      hideAiAddonProgressSoon('diarization', 2500);
    }
    updateDiarizationFootprint(diarization);
    const diarizationGpuGuidanceEl = document.getElementById('diarization-gpu-guidance');
    if (diarizationGpuGuidanceEl && typeof renderInlineGpuGuidanceBox === 'function') {
      if (diarization.status !== 'ready' && typeof getAiAddonPrerequisitePrompt === 'function') {
        const prompt = getAiAddonPrerequisitePrompt({
          featureType: 'diarization',
          feature: diarization,
          platform: typeof getRendererPlatform === 'function' ? getRendererPlatform() : '',
          arch: typeof homePromptContext !== 'undefined' && homePromptContext ? homePromptContext.arch : '',
          isStoreBuild: Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild),
          gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
          cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
          systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
        });
        renderInlineGpuGuidanceBox(diarizationGpuGuidanceEl, prompt);
      } else {
        renderInlineGpuGuidanceBox(diarizationGpuGuidanceEl, null);
      }
    }
  }

  if (summary) {
    setStatusBadge(document.getElementById('summary-status-badge'), effectiveSummaryStatus);
    const summaryControlState = buildAiAddonControlState({
      feature: summary,
      type: 'summary',
      setupActive: summarySetupLocking,
    });
    const profileSelect = document.getElementById('summary-profile-select');
    if (profileSelect) {
      const savedProfile = loadSettings().summaryProfile;
      profileSelect.value = savedProfile || summary.profile || DEFAULT_SUMMARY_PROFILE;
      profileSelect.disabled = summarySetupLocking
        || effectiveSummaryStatus === 'unsupported'
        || (library ? usableInLibrary.length === 0 : !summaryControlState.canConfigure);
    }

    applyAiAddonButtonState({
      setupButton: document.getElementById('setup-summary-btn'),
      validateButton: document.getElementById('validate-summary-btn'),
      removeButton: document.getElementById('remove-summary-btn'),
      controlState: summaryControlState,
      setupLabel: getSummarySetupButtonLabel(),
      validateLabel: getAiAddonValidateButtonLabel(),
      removeLabel: getAiAddonRemoveButtonLabel(),
    });

    const statusText = document.getElementById('summary-status-text');
    if (statusText) {
      statusText.textContent = getSummarySetupMessage(summary);
      setErrorDetailsAfter(statusText, summary.status === 'ready' ? '' : describeFeatureReason(summary, 'summary').details);
    }
    const summaryErrorModelId = aiAddonDownloadState.summary.modelId;
    const summaryErrorNowReady = aiAddonDownloadState.summary.error && (
      library
        ? Boolean(
          summaryErrorModelId
          && Array.isArray(library.models)
          && library.models.some((item) => item && item.modelId === summaryErrorModelId && item.status === 'ready'),
        )
        : summary.status === 'ready'
    );
    if (summaryErrorNowReady) {
      clearAiAddonProgressHideTimer('summary');
      setAiAddonProgressState('summary', { active: false, terminal: false, error: false, cancelling: false, message: '' });
    } else if (
      aiAddonDownloadState.summary.active
      && !aiAddonDownloadState.summary.error
      && (!library || aiAddonDownloadState.summary.terminal)
      && isAiAddonTerminalStatus(summary.status)
      && !aiAddonProgressHideTimers.summary
    ) {
      hideAiAddonProgressSoon('summary', 2500);
    }
    updateSummaryFootprint(summary);
    const summaryGpuGuidanceEl = document.getElementById('summary-gpu-guidance');
    if (summaryGpuGuidanceEl && typeof renderInlineGpuGuidanceBox === 'function') {
      if (effectiveSummaryStatus !== 'ready' && typeof getAiAddonPrerequisitePrompt === 'function') {
        const prompt = getAiAddonPrerequisitePrompt({
          featureType: 'summary',
          feature: summary,
          platform: typeof getRendererPlatform === 'function' ? getRendererPlatform() : '',
          arch: typeof homePromptContext !== 'undefined' && homePromptContext ? homePromptContext.arch : '',
          isStoreBuild: Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild),
          gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
          cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
          systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
        });
        renderInlineGpuGuidanceBox(summaryGpuGuidanceEl, prompt);
      } else {
        renderInlineGpuGuidanceBox(summaryGpuGuidanceEl, null);
      }
    }
  }

  renderAiAddonProgress('diarization');
  renderAiAddonProgress('summary');

  updateAiAddonFootprintWarning(status);
  updateSummaryGenerationButtons();
  if (summaryFactsMeeting) {
    updateSummaryFacts(summaryFactsMeeting);
  }
  if (typeof renderCudaMigrationCard === 'function') {
    renderCudaMigrationCard();
  }
  if (typeof renderOnboardingWizardIfOpen === 'function') {
    renderOnboardingWizardIfOpen();
  }
}

/** Asks main to stop a set-up. When it is too late or fails, the card shows again what it showed before. */
async function cancelAiAddonSetup(feature, requestCancel) {
  const previousMessage = aiAddonDownloadState[feature]?.message || '';
  setAiAddonProgressState(feature, { cancelling: true, message: 'Stopping…' });
  let canceled = false;
  try {
    canceled = Boolean((await requestCancel())?.canceled);
  } catch (error) {
    addLog(`Could not cancel the setup: ${window.errorMessageHelpers.rawErrorText(error)}`, 'error');
    showAppToast(SETUP_CANCEL_FAILED, 'error', undefined, { details: window.errorMessageHelpers.rawErrorText(error) });
  } finally {
    const state = aiAddonDownloadState[feature];
    if (!canceled && state?.cancelling && !state.terminal) {
      setAiAddonProgressState(feature, { cancelling: false, message: previousMessage });
    }
  }
  return canceled;
}

/** The add-ons could not be read at all: a sentence, its details and Retry stand above the cards. */
function showAiAddonCheckFailure(error) {
  const retryRow = document.getElementById('ai-addon-retry-row');
  if (!retryRow) return;
  retryRow.hidden = !error;
  let text = retryRow.querySelector('.ai-addon-check-error');
  if (!text && !error) return;
  if (!text) {
    text = document.createElement('p');
    text.className = 'ai-addon-check-error';
    text.setAttribute('role', 'alert');
    retryRow.prepend(text);
  }
  text.textContent = error ? 'The AI add-ons could not be checked. Select Retry.' : '';
  setErrorDetailsAfter(text, error ? window.errorMessageHelpers.rawErrorText(error) : '');
}

async function refreshAiAddonSettings() {
  if (aiAddonStatusRefreshPromise) {
    return aiAddonStatusRefreshPromise;
  }

  const generation = summaryDeviceCheckGeneration;
  // A set-up or removal starts a new read while this one runs. The newest read is the one that counts.
  refreshAiAddonSettings._epoch = (refreshAiAddonSettings._epoch || 0) + 1;
  const epoch = refreshAiAddonSettings._epoch;
  const isReplaced = () => epoch !== refreshAiAddonSettings._epoch;
  aiAddonStatusRefreshPromise = (async () => {
    try {
      if (typeof getCachedDistributionMode === 'function') {
        await getCachedDistributionMode();
      }
      const status = await window.electronAPI.getAiAddonStatus({ includeStorageSizes: false });
      if (generation !== summaryDeviceCheckGeneration) return null;
      if (isReplaced()) return aiAddonStatusRefreshPromise || aiAddonStatusSnapshot;
      aiAddonStatusSnapshot = status;
      updateAiAddonSettings(status);
      updateHomeAiAddonCTA(status);
      if (typeof refreshOpenMeetingDiarizationBanner === 'function') {
        refreshOpenMeetingDiarizationBanner();
      }
      showAiAddonCheckFailure(null);
      return status;
    } catch (error) {
      if (generation !== summaryDeviceCheckGeneration) return null;
      if (isReplaced()) return aiAddonStatusRefreshPromise || aiAddonStatusSnapshot;
      if (typeof syncSummaryRuntimeCheckingPoll === 'function') syncSummaryRuntimeCheckingPoll(null);
      addLog(`Failed to check AI add-ons: ${error.message}`, 'error');
      setStatusBadge(document.getElementById('ai-addons-status-badge'), 'error');
      updateHomeAiAddonCTA(null);
      showAiAddonCheckFailure(error);
      return null;
    } finally {
      if (generation === summaryDeviceCheckGeneration && !isReplaced()) aiAddonStatusRefreshPromise = null;
    }
  })();

  return aiAddonStatusRefreshPromise;
}

async function refreshHomeAiAddonPrompt() {
  const generation = summaryDeviceCheckGeneration;
  // Settings may have read the status again meanwhile, for example after a removal. Then that one counts.
  const epoch = refreshAiAddonSettings._epoch;
  const isReplaced = () => epoch !== refreshAiAddonSettings._epoch;
  try {
    if (typeof getCachedDistributionMode === 'function') {
      await getCachedDistributionMode();
    }
    const isParakeetBusy = typeof parakeetEngineSettingsBusy !== 'undefined' && Boolean(parakeetEngineSettingsBusy);
    const parakeetEpoch = refreshTranscriptionEngineStatus._epoch;
    const parakeetPromise = (
      typeof window !== 'undefined'
      && window.electronAPI
      && typeof window.electronAPI.getTranscriptionEngineStatus === 'function'
      && !isParakeetBusy
    )
      ? window.electronAPI.getTranscriptionEngineStatus(
        typeof buildParakeetIpcOptions === 'function'
          ? buildParakeetIpcOptions({ includeStorage: false })
          : { engine: 'parakeet', includeStorage: false },
      ).catch(() => null)
      : Promise.resolve(null);
    const [readStatus, nextParakeetStatus] = await Promise.all([
      window.electronAPI.getAiAddonStatus({ includeStorageSizes: false }),
      parakeetPromise,
    ]);
    if (generation !== summaryDeviceCheckGeneration) return null;
    if (
      nextParakeetStatus
      && typeof nextParakeetStatus.status === 'string'
      && typeof parakeetEngineStatus !== 'undefined'
      && !isParakeetBusy
      // Settings may have asked for another device meanwhile, or started a set-up.
      && !parakeetEngineSettingsBusy
      && parakeetEpoch === refreshTranscriptionEngineStatus._epoch
    ) {
      parakeetEngineStatus = nextParakeetStatus;
    }
    let status = readStatus;
    if (isReplaced()) {
      status = await (aiAddonStatusRefreshPromise || aiAddonStatusSnapshot);
      if (generation !== summaryDeviceCheckGeneration) return null;
    } else aiAddonStatusSnapshot = status;
    if (typeof syncSummaryRuntimeCheckingPoll === 'function') syncSummaryRuntimeCheckingPoll(status);
    if (typeof renderSummaryModelLibrary === 'function') renderSummaryModelLibrary(status?.summaryLibrary);
    if (typeof renderChatOnboardingAndComposer === 'function') renderChatOnboardingAndComposer();
    updateHomeAiAddonCTA(status);
    updateSummaryGenerationButtons();
    if (typeof refreshOpenMeetingDiarizationBanner === 'function') {
      refreshOpenMeetingDiarizationBanner();
    }
    if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
      refreshCurrentMeetingAudioOnlyUI();
    }
    if (typeof renderOnboardingWizardIfOpen === 'function') {
      renderOnboardingWizardIfOpen();
    }
    return status;
  } catch (error) {
    if (generation !== summaryDeviceCheckGeneration) return null;
    if (isReplaced()) return aiAddonStatusRefreshPromise || aiAddonStatusSnapshot;
    if (typeof syncSummaryRuntimeCheckingPoll === 'function') syncSummaryRuntimeCheckingPoll(null);
    console.warn('Could not refresh home AI add-on prompt:', error);
    updateHomeAiAddonCTA(null);
    updateSummaryGenerationButtons();
    return null;
  }
}

async function withAiAddonAction(feature, operation, button, label, action) {
  setAiAddonControlsDisabled(true);
  setButtonBusy(button, true, label);
  let latestStatus = null;
  try {
    const answer = await action();
    // The answer of a set-up, check or removal does not say what a download would fetch now; a status
    // read does. One already under way may report the state from before the action.
    aiAddonStatusRefreshPromise = null;
    latestStatus = (await refreshAiAddonSettings()) || answer;
  } catch (error) {
    if (isSetupCancelError(error)) {
      logAiAddonCancel(getIpcErrorMessage(error, 'Cancelled.'));
    } else {
      console.error('AI add-on action failed:', error);
      addLog(`AI add-on action failed: ${error.message}`, 'error');
      appendAiAddonLog(`ERROR: ${error.message}`);
      reportAiAddonFailure(feature, operation, error);
    }
    latestStatus = await refreshAiAddonSettings();
  } finally {
    setButtonBusy(button, false);
    if (latestStatus) {
      aiAddonStatusSnapshot = latestStatus;
      updateAiAddonSettings(latestStatus);
      updateHomeAiAddonCTA(latestStatus);
    } else if (aiAddonStatusSnapshot) {
      updateAiAddonSettings(aiAddonStatusSnapshot);
      updateHomeAiAddonCTA(aiAddonStatusSnapshot);
    } else {
      setAiAddonControlsDisabled(false);
    }
  }
}

// Setup resolves with the add-on status even when it failed or was cancelled. Turn that into the same
// rejection as an IPC failure, so every caller reports it once and with main's message.
function requireAiAddonSetupSuccess(feature, result, modelId = null) {
  const outcome = resolveAiAddonSetupOutcome(result, { feature, modelId });
  if (outcome.ok) return result;
  const error = new Error(outcome.message);
  error.code = outcome.cancelled ? 'AI_ADDON_SETUP_CANCELLED' : (outcome.code || 'AI_ADDON_SETUP_FAILED');
  throw error;
}

async function withAiAddonSetupAction(feature, button, label, startMessage, action) {
  if (typeof beginDownloadsIndicatorAttempt === 'function') {
    beginDownloadsIndicatorAttempt(feature);
  }
  clearAiAddonProgressHideTimer(feature);
  if (aiAddonProgressLogState[feature]) {
    aiAddonProgressLogState[feature].errorLogged = false;
  }
  if (aiAddonDownloadState[feature]?.error) {
    setAiAddonProgressState(feature, { active: false, terminal: false, error: false, cancelling: false, message: '' });
  }
  setAiAddonControlsDisabled(true);
  setButtonBusy(button, true, label);
  let latestStatus = null;
  try {
    const answer = await action();
    // The answer of a set-up, check or removal does not say what a download would fetch now; a status
    // read does. One already under way may report the state from before the action.
    aiAddonStatusRefreshPromise = null;
    latestStatus = (await refreshAiAddonSettings()) || answer;
  } catch (error) {
    const wasCancelled = isSetupCancelError(error)
      || Boolean(feature === 'summary' && aiAddonDownloadState.summary?.cancelling);
    const message = getIpcErrorMessage(error, wasCancelled ? 'Cancelled.' : `${startMessage} failed.`);
    if (!wasCancelled) {
      console.error('AI add-on setup failed:', error);
      logAiAddonErrorOnce(feature, message);
    } else if (feature !== 'diarization') {
      logAiAddonCancel(message);
    }
    if (wasCancelled) {
      if (typeof clearDownloadsIndicatorEntry === 'function') {
        clearDownloadsIndicatorEntry(feature);
      }
      setAiAddonProgressState(feature, {
        active: true,
        terminal: true,
        error: false,
        cancelling: false,
        percent: 0,
        message: isSetupCancelError(error) ? message : 'Cancelled.',
      });
      hideAiAddonProgressSoon(feature, 2500);
    } else {
      if (typeof ensureDownloadsIndicatorError === 'function') {
        ensureDownloadsIndicatorError(feature, message);
      }
      setAiAddonProgressState(feature, {
        active: true,
        terminal: true,
        error: true,
        cancelling: false,
        percent: 100,
        ...describeAiAddonFailure(feature, 'setup', error),
      });
      clearAiAddonProgressHideTimer(feature);
    }
    latestStatus = await refreshAiAddonSettings();
  } finally {
    setButtonBusy(button, false);
    if (latestStatus) {
      aiAddonStatusSnapshot = latestStatus;
      updateAiAddonSettings(latestStatus);
      updateHomeAiAddonCTA(latestStatus);
    } else if (aiAddonStatusSnapshot) {
      updateAiAddonSettings(aiAddonStatusSnapshot);
      updateHomeAiAddonCTA(aiAddonStatusSnapshot);
    } else {
      setAiAddonControlsDisabled(false);
    }
  }
}

let aiAddonSettingsListenersBound = false;

function setupAiAddonSettingsListeners() {
  if (aiAddonSettingsListenersBound) {
    return;
  }
  aiAddonSettingsListenersBound = true;
  const retryAiAddonStatusBtn = document.getElementById('retry-ai-addon-status-btn');
  if (retryAiAddonStatusBtn) {
    retryAiAddonStatusBtn.addEventListener('click', () => {
      void refreshAiAddonSettings();
    });
  }
  const setupDiarizationBtn = document.getElementById('setup-diarization-btn');
  const homeSetupDiarizationBtn = document.getElementById('home-setup-diarization-btn');
  const cancelDiarizationBtn = document.getElementById('cancel-diarization-btn');
  const homeCancelDiarizationBtn = document.getElementById('home-cancel-diarization-btn');
  const validateDiarizationBtn = document.getElementById('validate-diarization-btn');
  const removeDiarizationBtn = document.getElementById('remove-diarization-btn');
  const setupSummaryBtn = document.getElementById('setup-summary-btn');
  const cancelSummaryBtn = document.getElementById('cancel-summary-btn');
  const validateSummaryBtn = document.getElementById('validate-summary-btn');
  const removeSummaryBtn = document.getElementById('remove-summary-btn');
  const summaryProfileSelect = document.getElementById('summary-profile-select');

  function canRunControlAction(featureName, action) {
    const feature = aiAddonStatusSnapshot && aiAddonStatusSnapshot.features
      ? aiAddonStatusSnapshot.features[featureName]
      : null;
    return canRunAiAddonControlAction({
      action,
      feature,
      type: featureName,
      unsupported: Boolean(feature && feature.status === 'unsupported'),
      setupActive: isAiAddonSetupLockingControls({
        featureStatus: feature && feature.status,
        progressActive: Boolean(aiAddonDownloadState[featureName] && aiAddonDownloadState[featureName].active),
        progressTerminal: Boolean(aiAddonDownloadState[featureName] && aiAddonDownloadState[featureName].terminal),
      }),
    });
  }

  async function startDiarizationSetup(button) {
    if (!canRunControlAction('diarization', 'configure')) {
      return null;
    }
    const diarization = aiAddonStatusSnapshot && aiAddonStatusSnapshot.features
      ? aiAddonStatusSnapshot.features.diarization
      : null;
    const hasVerifiedLocalPack = Boolean(
      diarization
      && (
        diarization.status === 'ready'
        || (
          diarization.packCache
          && diarization.packCache.installed === true
          && diarization.packCache.valid === true
          && diarization.status !== 'error'
          && diarization.validationStatus !== 'error'
        )
      ),
    );
    // A download that was paused was agreed to before.
    const needsDownloadConsent = !hasVerifiedLocalPack && !(diarization?.storage?.downloadFacts?.savedBytes > 0 && isDownloadStarted('diarization'));
    if (needsDownloadConsent) {
      const distMode = (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode)
        ? cachedDistributionMode
        : (typeof getCachedDistributionMode === 'function' ? await getCachedDistributionMode() : null);
      const consentMessage = getDiarizationDownloadConsentMessage({
        feature: diarization,
        platform: getRendererPlatform(),
        isStoreBuild: Boolean(distMode && distMode.isStoreBuild),
      });
      if (!confirm(consentMessage)) {
        return null;
      }
    }
    return withAiAddonSetupAction('diarization', button, 'Setting up…', 'Speaker Identification setup', async () => {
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

  async function cancelDiarizationSetup() {
    await cancelAiAddonSetup('diarization', () => window.electronAPI.cancelDiarizationSetup());
  }

  if (setupDiarizationBtn) {
    setupDiarizationBtn.addEventListener('click', () => startDiarizationSetup(setupDiarizationBtn));
  }
  if (homeSetupDiarizationBtn) {
    homeSetupDiarizationBtn.addEventListener('click', () => startDiarizationSetup(homeSetupDiarizationBtn));
  }

  if (cancelDiarizationBtn) {
    cancelDiarizationBtn.addEventListener('click', cancelDiarizationSetup);
  }
  if (homeCancelDiarizationBtn) {
    homeCancelDiarizationBtn.addEventListener('click', cancelDiarizationSetup);
  }

  if (validateDiarizationBtn) {
    validateDiarizationBtn.addEventListener('click', () => {
      if (!canRunControlAction('diarization', 'validate')) {
        return;
      }
      withAiAddonAction('diarization', 'validate', validateDiarizationBtn, 'Validating…', async () => {
        const status = await window.electronAPI.validateDiarizationSetup();
        addLog('Speaker Identification validation complete.');
        return status;
      });
    });
  }

  if (removeDiarizationBtn) {
    removeDiarizationBtn.addEventListener('click', () => {
      if (!canRunControlAction('diarization', 'remove')) {
        return;
      }
      if (!confirm(getDiarizationRemoveConfirmMessage())) {
        return;
      }
      withAiAddonAction('diarization', 'remove', removeDiarizationBtn, 'Removing…', async () => {
        const status = await window.electronAPI.removeDiarizationSetup();
        forgetStartedDownload('diarization');
        addLog('Speaker Identification setup removed.');
        return status;
      });
    });
  }

  if (setupSummaryBtn) {
    setupSummaryBtn.addEventListener('click', () => {
      if (!canRunControlAction('summary', 'configure')) {
        return;
      }
      withAiAddonSetupAction('summary', setupSummaryBtn, 'Installing…', 'Summaries & Chat setup', async () => {
        const status = requireAiAddonSetupSuccess('summary', await window.electronAPI.setupSummaryModel({
          profile: summaryProfileSelect ? summaryProfileSelect.value : DEFAULT_SUMMARY_PROFILE,
        }));
        addLog('Summaries & Chat setup checked.');
        return status;
      });
    });
  }

  if (cancelSummaryBtn) {
    cancelSummaryBtn.addEventListener('click', async () => {
      await cancelAiAddonSetup('summary', () => window.electronAPI.cancelSummaryModelSetup());
    });
  }

  if (validateSummaryBtn) {
    validateSummaryBtn.addEventListener('click', () => {
      if (!canRunControlAction('summary', 'validate')) {
        return;
      }
      withAiAddonAction('summary', 'validate', validateSummaryBtn, 'Validating…', async () => {
        const status = await window.electronAPI.validateSummaryModel({});
        addLog('Summary model validation complete.');
        return status;
      });
    });
  }

  if (removeSummaryBtn) {
    removeSummaryBtn.addEventListener('click', () => {
      if (!canRunControlAction('summary', 'remove')) {
        return;
      }
      if (!confirm('Disable and remove the Summaries & Chat model from this computer? Summaries and Chat will stay off until you enable them again. Your recordings and transcripts are not affected.')) {
        return;
      }
      withAiAddonAction('summary', 'remove', removeSummaryBtn, 'Removing…', async () => {
        const removedModelId = aiAddonStatusSnapshot?.features?.summary?.modelId || null;
        const status = await window.electronAPI.removeSummaryModel({});
        forgetStartedDownload(getStartedDownloadKey('summary', removedModelId));
        clearResolvedDownloadFailures('summary', removedModelId);
        addLog('Summary model removed.');
        return status;
      });
    });
  }

  if (summaryProfileSelect) {
    summaryProfileSelect.addEventListener('change', () => {
      saveSettings({ summaryProfile: summaryProfileSelect.value });
    });
  }

  if (window.electronAPI.onAiAddonProgress) {
    registerCleanup(window.electronAPI.onAiAddonProgress((progress) => {
      handleAiAddonProgress(progress);
      if (progress && isAiAddonProgressError(progress)) {
        logAiAddonErrorOnce(progress.feature, progress.message);
      } else if (shouldLogAiAddonProgress(progress)) {
        appendAiAddonLog(progress.message);
        addLog(progress.message);
      }
    }));
  }
}
