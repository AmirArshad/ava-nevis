// The downloads indicator in the top bar.

let downloadsIndicatorBound = false;
let downloadsIndicatorPopoverOpen = false;
// Where the focus was before the list took it. Over a window it goes back there.
let downloadsPopoverCameFrom = null;
const downloadsIndicatorCustomCancelHandlers = new Map();

// ============================================================================
// Global Pinned Download Progress Indicator
// ============================================================================

function resolveDownloadsIndicatorModelLabel(modelId) {
  if (!modelId) return '';
  const models = aiAddonStatusSnapshot?.summaryLibrary?.models;
  if (Array.isArray(models)) {
    const found = models.find((item) => item && item.modelId === modelId);
    if (found && found.modelName) {
      return found.modelName;
    }
  }
  return '';
}

function setDownloadsIndicatorState(nextState) {
  if (!nextState) return;
  const previousSetup = getUntrackedParakeetSetup();
  downloadsIndicatorState = nextState;
  renderDownloadsIndicator();
  if (typeof drawRetranscribeWindowSoon === 'function') drawRetranscribeWindowSoon();
  // Settings, the wizard and the Record banner only have this entry for an untracked setup. When it
  // ends they wait for the status check that follows, so they never show the old status in between.
  const setup = getUntrackedParakeetSetup();
  if (!setup || setup === previousSetup) return;
  renderTranscriptionEngineSettings();
  if (setup.operation !== previousSetup?.operation) {
    updateHomeAiAddonCTA(aiAddonStatusSnapshot);
    refreshCurrentMeetingAudioOnlyUI();
  }
}

/**
 * The downloads that a person started and that did not finish, also before a restart: see getStartedDownloadKey. Some
 * files belong to several models, so what main has saved does not say whose download was stopped.
 */
let startedDownloads = null;

function readStartedDownloads() {
  if (!startedDownloads) {
    const stored = loadSettings().startedDownloads;
    startedDownloads = new Set(Array.isArray(stored) ? stored : []);
  }
  return startedDownloads;
}

const isDownloadStarted = (key) => readStartedDownloads().has(key);

function forgetStartedDownload(key) {
  if (readStartedDownloads().delete(key)) saveSettings({ startedDownloads: [...startedDownloads] });
}

/** After "Clear temporary files": nothing is saved, so no later part of a shared file may read as a paused download. */
function forgetAllStartedDownloads() {
  startedDownloads = new Set();
  saveSettings({ startedDownloads: [], onboardingDownloadStarted: false });
  setupDownloads.isPaused = false;
}

/** Each version of Parakeet v3 has files of its own. `engine` is one of the add-ons too. */
function getStartedDownloadKey(engine, modelId) {
  if (engine === ENGINE_PARAKEET) return `${ENGINE_PARAKEET}:${parakeetEngineStatus?.adapterId || ''}`;
  return engine === 'diarization' ? engine : `${engine}:${modelId}`;
}

/** The entry whose "Pause" in the list was pressed last. */
let downloadPausedInList = '';

/** Each step of a set-up that main reports. A paused one leaves the list, so a message says where it goes on. */
function noteDownloadStep(id, engine, event) {
  const phase = String(event?.phase || '').toLowerCase();
  const key = getStartedDownloadKey(engine, event?.modelId);
  if (phase.startsWith('downloading') && !isDownloadStarted(key)) {
    startedDownloads.add(key);
    saveSettings({ startedDownloads: [...startedDownloads] });
    // The page stores its settings with a delay. After a crash the part would be there and nobody would offer it.
    void writeSettingsToDisk().catch(() => {});
  } else if (['completed', 'ready'].includes(phase)) forgetStartedDownload(key);
  // The first set-up shows by itself what is paused.
  if (id !== downloadPausedInList || !['cancelled', 'canceled', 'completed', 'ready', 'error'].includes(phase)) return;
  downloadPausedInList = '';
  if (phase.startsWith('cancel') && !isWindowOpen()) showAppToast('Download paused. Resume it in Settings.', 'info');
}

function handleDownloadsIndicatorAiAddonProgress(progress) {
  noteDownloadStep(progress?.feature, progress?.feature, progress);
  if (typeof applyDownloadsIndicatorAiAddonProgress !== 'function') return;
  setDownloadsIndicatorState(applyDownloadsIndicatorAiAddonProgress(downloadsIndicatorState, progress, {
    resolveModelLabel: resolveDownloadsIndicatorModelLabel,
  }));
}

function handleDownloadsIndicatorParakeetProgress(event) {
  noteDownloadStep('parakeet', ENGINE_PARAKEET, event);
  if (typeof applyDownloadsIndicatorParakeetProgress !== 'function') return;
  setDownloadsIndicatorState(applyDownloadsIndicatorParakeetProgress(downloadsIndicatorState, event));
}

function clearDownloadsIndicatorEntry(id) {
  if (typeof clearDownloadEntry !== 'function') return;
  downloadsIndicatorCustomCancelHandlers.delete(id);
  setDownloadsIndicatorState(clearDownloadEntry(downloadsIndicatorState, id));
}

// Call when the user starts a setup: a retry replaces its own pinned failure even if it fails
// again before the first progress event.
function beginDownloadsIndicatorAttempt(id, modelId = null) {
  if (typeof beginDownloadAttempt !== 'function') return;
  setDownloadsIndicatorState(beginDownloadAttempt(downloadsIndicatorState, id, { modelId }));
}

// Call after a removal that reports no terminal progress event of its own.
function clearResolvedDownloadFailures(source, modelId = null) {
  if (typeof clearResolvedFailures !== 'function') return;
  setDownloadsIndicatorState(clearResolvedFailures(downloadsIndicatorState, source, { modelId }));
}

function ensureDownloadsIndicatorError(id, message, modelId = null, code = null) {
  if (typeof markDownloadFailed !== 'function') return;
  const existing = downloadsIndicatorState?.entries?.[id];
  if (existing && existing.status === 'error') {
    return;
  }
  setDownloadsIndicatorState(markDownloadFailed(downloadsIndicatorState, id, {
    source: id,
    message,
    code,
    ...(modelId ? { modelId } : {}),
    resolveModelLabel: resolveDownloadsIndicatorModelLabel,
  }));
}

function upsertGlobalDownloadEntry(entry, { onCancel } = {}) {
  if (typeof upsertCustomDownloadEntry !== 'function' || !entry || !entry.id) return;
  const id = String(entry.id).trim();
  if (typeof onCancel === 'function') {
    downloadsIndicatorCustomCancelHandlers.set(id, onCancel);
  }
  const nextState = upsertCustomDownloadEntry(downloadsIndicatorState, entry);
  const nextEntry = nextState.entries[id];
  if (!nextEntry || nextEntry.status === 'error') {
    downloadsIndicatorCustomCancelHandlers.delete(id);
  }
  setDownloadsIndicatorState(nextState);
}

function removeGlobalDownloadEntry(id) {
  if (typeof removeCustomDownloadEntry !== 'function' || !id) return;
  downloadsIndicatorCustomCancelHandlers.delete(id);
  setDownloadsIndicatorState(removeCustomDownloadEntry(downloadsIndicatorState, id));
}

function navigateToDownloadSettings(target, downloadIdOrEntry = null) {
  closeDownloadsPopover({ restoreFocus: false });
  if (target === 'transcription') {
    const entry = downloadIdOrEntry && typeof downloadIdOrEntry === 'object'
      ? downloadIdOrEntry
      : (typeof downloadIdOrEntry === 'string' && downloadIdOrEntry
        ? downloadsIndicatorState?.entries?.[downloadIdOrEntry] || { id: downloadIdOrEntry }
        : null);
    const isQwenEntry = Boolean(
      entry && (
        entry.engine === 'qwen3-asr'
        || entry.source === 'qwen3-asr'
        || String(entry.id || '').startsWith('qwen3-asr')
      ),
    );
    const engine = isQwenEntry ? ENGINE_QWEN3_ASR : (entry?.source === 'tinyasr' ? ENGINE_TINYASR : ENGINE_PARAKEET);
    openSettingsAtTranscription(entry ? { engine, modelId: entry.modelId || '' } : {});
    return;
  }
  if (target === 'diarization') {
    openSettingsAtDiarizationAddon();
    return;
  }
  if (target === 'summary') {
    openSettingsAtSummaryAddon();
    return;
  }
  openSettingsAtAiAddons();
}

async function cancelDownloadFromIndicator(id) {
  const entry = downloadsIndicatorState?.entries?.[id];
  if (!entry || entry.status !== 'active' || !entry.cancellable) {
    return;
  }

  if (window.downloadsIndicatorHelpers.canPauseDownload(entry)) downloadPausedInList = id;
  if (typeof markDownloadCancelling === 'function') {
    setDownloadsIndicatorState(markDownloadCancelling(downloadsIndicatorState, id));
  }

  try {
    if (entry.source === 'parakeet') {
      if (parakeetEngineSettingsBusy && ['install', 'repair', 'validate'].includes(parakeetEngineOperation)) {
        await cancelParakeetSetup();
      } else if (entry.operationId && typeof window.electronAPI?.cancelTranscriptionEngineSetup === 'function') {
        await window.electronAPI.cancelTranscriptionEngineSetup(
          buildSetupCancellationOptions(entry.operationId),
        );
      } else {
        await hydrateActiveDownloadsIndicator();
      }
      return;
    }

    if (entry.source === 'qwen3-asr' || entry.engine === 'qwen3-asr' || String(entry.id || '').startsWith('qwen3-asr')) {
      if (qwenEngineSettingsBusy) {
        await cancelQwen3AsrSetup();
      } else if (entry.operationId) {
        await window.electronAPI.cancelTranscriptionEngineSetup({ engine: 'qwen3-asr', operationId: entry.operationId });
      } else {
        await hydrateActiveDownloadsIndicator();
      }
      return;
    }

    if (entry.source === 'tinyasr') {
      await window.electronAPI.cancelTranscriptionEngineSetup({ engine: 'tinyasr', operationId: entry.operationId });
      return;
    }

    if (entry.source === 'diarization' || entry.source === 'summary') {
      const requestCancel = entry.source === 'summary'
        ? () => window.electronAPI.cancelSummaryModelSetup()
        : () => window.electronAPI.cancelDiarizationSetup();
      if (!await cancelAiAddonSetup(entry.source, requestCancel)) await hydrateActiveDownloadsIndicator();
      return;
    }

    const customHandler = downloadsIndicatorCustomCancelHandlers.get(id);
    if (typeof customHandler === 'function') {
      await customHandler(entry);
    }
  } catch (error) {
    addLog(`Could not cancel download: ${error.message || error}`, 'error');
    await hydrateActiveDownloadsIndicator();
  }
}

function openDownloadsPopover() {
  const trigger = document.getElementById('downloads-indicator-trigger');
  const popover = document.getElementById('downloads-indicator-popover');
  if (!trigger || !popover) return;
  if (!popover.contains(document.activeElement)) downloadsPopoverCameFrom = document.activeElement;
  downloadsIndicatorPopoverOpen = true;
  popover.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  const firstAction = popover.querySelector('button:not([disabled])');
  if (firstAction && typeof firstAction.focus === 'function') {
    firstAction.focus();
  }
}

function closeDownloadsPopover({ restoreFocus = false } = {}) {
  const trigger = document.getElementById('downloads-indicator-trigger');
  const popover = document.getElementById('downloads-indicator-popover');
  const wasOpen = downloadsIndicatorPopoverOpen;
  const hadFocus = Boolean(popover?.contains(document.activeElement));
  downloadsIndicatorPopoverOpen = false;
  if (popover) {
    popover.hidden = true;
  }
  trigger?.setAttribute('aria-expanded', 'false');
  if (!wasOpen) return;
  // Over a window the button is locked, so the focus goes back into the window.
  if (isWindowOpen()) {
    if (hadFocus || (restoreFocus && document.activeElement === document.body)) focusBackFromAbove(downloadsPopoverCameFrom);
  } else if (restoreFocus && trigger && !trigger.closest('[hidden]') && typeof trigger.focus === 'function') {
    trigger.focus();
  }
}

function dismissDownloadFailure(id) {
  if (downloadsIndicatorState?.entries?.[id]?.status !== 'error') return;
  clearDownloadsIndicatorEntry(id);
  // The focused row is gone; keep keyboard users inside the popover while other rows remain.
  if (downloadsIndicatorPopoverOpen) {
    const nextFocus = document.querySelector('#downloads-popover-list [data-download-action="dismiss"]')
      || document.getElementById('downloads-popover-close');
    nextFocus?.focus?.();
  }
}

function createDownloadsItemNode(item) {
  const row = document.createElement('div');
  row.className = 'downloads-item';
  row.dataset.downloadId = item.id;

  const top = document.createElement('div');
  top.className = 'downloads-item-top';

  const labelEl = document.createElement('span');
  labelEl.className = 'downloads-item-label';
  top.appendChild(labelEl);

  const statusEl = document.createElement('span');
  statusEl.className = 'downloads-item-status';
  top.appendChild(statusEl);
  row.appendChild(top);

  const barEl = document.createElement('div');
  barEl.className = 'downloads-item-bar';
  barEl.setAttribute('aria-hidden', 'true');
  const barFillEl = document.createElement('span');
  barFillEl.className = 'downloads-item-bar-fill';
  barEl.appendChild(barFillEl);
  row.appendChild(barEl);

  const detailEl = document.createElement('div');
  detailEl.className = 'downloads-item-detail';
  detailEl.setAttribute('aria-live', 'polite');
  row.appendChild(detailEl);

  const actionsEl = document.createElement('div');
  actionsEl.className = 'downloads-item-actions';

  const settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'btn btn-small downloads-item-btn downloads-item-link-btn';
  settingsBtn.dataset.downloadAction = 'settings';
  settingsBtn.textContent = 'View in Settings';
  actionsEl.appendChild(settingsBtn);

  const primaryBtn = document.createElement('button');
  primaryBtn.type = 'button';
  primaryBtn.className = 'btn btn-secondary btn-small downloads-item-btn';
  actionsEl.appendChild(primaryBtn);

  row.appendChild(actionsEl);
  return row;
}

function updateDownloadsItemNode(row, item) {
  row.classList.toggle('is-error', Boolean(item.isError));
  row.classList.toggle('is-cancelling', Boolean(item.isCancelling));

  const labelEl = row.querySelector('.downloads-item-label');
  if (labelEl) {
    labelEl.textContent = item.label;
    labelEl.title = item.label;
  }

  const statusEl = row.querySelector('.downloads-item-status');
  if (statusEl) {
    if (item.isError) {
      statusEl.textContent = 'Download failed';
    } else if (item.isCancelling) {
      statusEl.textContent = item.canPause ? 'Stopping…' : 'Cancelling…';
    } else {
      statusEl.textContent = item.percentLabel || '';
    }
  }

  const barEl = row.querySelector('.downloads-item-bar');
  const barFillEl = row.querySelector('.downloads-item-bar-fill');
  if (barEl && barFillEl) {
    barEl.hidden = Boolean(item.isError);
    barFillEl.classList.toggle('is-indeterminate', Boolean(item.indeterminate));
    barFillEl.style.width = item.indeterminate || item.percent == null ? '' : `${item.percent}%`;
  }

  const detailEl = row.querySelector('.downloads-item-detail');
  if (detailEl) {
    detailEl.textContent = item.detailText;
    setErrorDetailsAfter(detailEl, item.errorDetails);
  }

  const settingsBtn = row.querySelector('[data-download-action="settings"]');
  if (settingsBtn) {
    settingsBtn.dataset.downloadTarget = item.settingsTarget || 'ai-addons';
    settingsBtn.dataset.downloadId = item.id;
  }

  const primaryBtn = row.querySelector('.downloads-item-actions > button:last-child');
  if (primaryBtn) {
    primaryBtn.dataset.downloadId = item.id;
    if (item.isError) {
      primaryBtn.dataset.downloadAction = 'dismiss';
      primaryBtn.textContent = 'Dismiss';
      primaryBtn.disabled = false;
      primaryBtn.hidden = false;
    } else if (item.isCancelling) {
      primaryBtn.dataset.downloadAction = 'cancel';
      primaryBtn.textContent = item.canPause ? 'Stopping…' : 'Cancelling…';
      primaryBtn.disabled = true;
      primaryBtn.hidden = false;
    } else if (item.canCancel) {
      primaryBtn.dataset.downloadAction = 'cancel';
      primaryBtn.textContent = item.canPause ? 'Pause' : 'Cancel';
      primaryBtn.disabled = false;
      primaryBtn.hidden = false;
    } else {
      primaryBtn.dataset.downloadAction = '';
      primaryBtn.hidden = true;
    }
  }
}

function renderDownloadsIndicator() {
  if (typeof renderSettingsLinkSigns === 'function') renderSettingsLinkSigns();
  const container = document.getElementById('downloads-indicator');
  if (!container || typeof buildDownloadsIndicatorView !== 'function') return;

  const view = buildDownloadsIndicatorView(downloadsIndicatorState, {
    formatSpeed: typeof formatSpeedForProgress === 'function' ? formatSpeedForProgress : undefined,
    formatEta: typeof formatEtaForProgress === 'function' ? formatEtaForProgress : undefined,
  });

  const trigger = document.getElementById('downloads-indicator-trigger');
  const labelEl = document.getElementById('downloads-indicator-label');
  const barEl = document.getElementById('downloads-indicator-bar');
  const barFillEl = document.getElementById('downloads-indicator-bar-fill');
  const failedEl = document.getElementById('downloads-indicator-failed');
  const summaryEl = document.getElementById('downloads-popover-summary');
  const listEl = document.getElementById('downloads-popover-list');

  const popover = document.getElementById('downloads-indicator-popover');
  const hadFocus = container.contains(document.activeElement) || Boolean(popover?.contains(document.activeElement));
  container.hidden = !view.visible;

  if (!view.visible) {
    if (downloadsIndicatorPopoverOpen) {
      closeDownloadsPopover({ restoreFocus: false });
    }
    // The indicator is gone with its last download. The open page's rail button is always there.
    if (hadFocus) {
      if (isWindowOpen()) focusBackFromAbove(downloadsPopoverCameFrom);
      else document.querySelector('.icon-rail .rail-btn.active')?.focus();
    }
    if (listEl && listEl.childNodes.length > 0) {
      listEl.replaceChildren();
    }
    return;
  }

  if (trigger) {
    trigger.classList.toggle('has-errors-only', view.activeCount === 0 && view.errorCount > 0);
    trigger.setAttribute('aria-label', view.pillAriaLabel);
  }
  if (labelEl) {
    labelEl.textContent = view.pillLabel;
  }
  if (barEl && barFillEl) {
    const showBar = view.activeCount > 0;
    barEl.hidden = !showBar;
    barFillEl.classList.toggle('is-indeterminate', Boolean(view.indeterminate));
    barFillEl.style.width = view.indeterminate || view.overallPercent == null ? '' : `${view.overallPercent}%`;
  }
  if (failedEl) {
    failedEl.textContent = view.pillFailedLabel;
    failedEl.hidden = !view.pillFailedLabel;
  }
  if (summaryEl) {
    summaryEl.textContent = view.popoverSummary;
  }
  if (listEl) {
    // Reuse existing row elements by ID so keyboard focus stays intact during live updates.
    const existingById = new Map();
    for (const child of Array.from(listEl.children)) {
      const id = child.dataset?.downloadId;
      if (id) existingById.set(id, child);
    }

    const activeIds = new Set(view.items.map((item) => item.id));
    for (const [id, node] of existingById.entries()) {
      if (!activeIds.has(id)) {
        node.remove();
        existingById.delete(id);
      }
    }

    view.items.forEach((item, index) => {
      let row = existingById.get(item.id);
      if (!row) {
        row = createDownloadsItemNode(item);
      }
      updateDownloadsItemNode(row, item);
      const currentAtIndex = listEl.children[index];
      if (currentAtIndex !== row) {
        listEl.insertBefore(row, currentAtIndex || null);
      }
    });
    // A row that finished or lost its button must not drop focus out of the open popover.
    if (hadFocus && downloadsIndicatorPopoverOpen && !popover?.contains(document.activeElement)
      && !container.contains(document.activeElement)) {
      document.getElementById('downloads-popover-close')?.focus();
    }
  }
}

async function hydrateActiveDownloadsIndicator() {
  if (typeof window.electronAPI?.getActiveDownloadsState !== 'function'
      || typeof hydrateActiveDownloadsSnapshot !== 'function') {
    return;
  }
  try {
    const snapshot = await window.electronAPI.getActiveDownloadsState();
    const wasUntracked = Boolean(getUntrackedParakeetSetup());
    const wasHydratedQwen = Boolean(
      typeof qwenEngineSettingsBusy !== 'undefined'
      && qwenEngineSettingsBusy
      && (typeof qwenSetupOwnedByRenderer === 'undefined' || !qwenSetupOwnedByRenderer)
      && downloadsIndicatorState?.entries
      && Object.values(downloadsIndicatorState.entries).some(
        (entry) => entry && (entry.source === 'qwen3-asr' || entry.engine === 'qwen3-asr') && entry.status !== 'error',
      ),
    );
    const nextState = hydrateActiveDownloadsSnapshot(downloadsIndicatorState, snapshot, {
      resolveModelLabel: resolveDownloadsIndicatorModelLabel,
    });
    const qwenEntry = Object.values(nextState.entries || {}).find(
      (entry) => entry
        && (entry.source === 'qwen3-asr' || entry.engine === 'qwen3-asr')
        && (entry.status === 'active' || entry.status === 'cancelling'),
    ) || null;
    if (qwenEntry && typeof qwenEngineSettingsBusy !== 'undefined') {
      if (qwenEntry.operationId) qwenSetupOperationId = qwenEntry.operationId;
      if (qwenEntry.modelId) qwenEngineOperationModelId = qwenEntry.modelId;
      qwenEngineOperation = qwenEntry.operation || 'install';
      qwenEngineSettingsBusy = true;
      qwenSetupCancelRequested = qwenEntry.status === 'cancelling';
      qwenSetupProgress = {
        phase: qwenEntry.phase || 'downloading',
        percent: qwenEntry.percent,
        downloadedBytes: qwenEntry.downloadedBytes,
        totalBytes: qwenEntry.totalBytes,
        speedBytesPerSec: qwenEntry.speedBytesPerSec,
        etaSeconds: qwenEntry.etaSeconds,
        message: qwenEntry.message,
      };
    }
    setDownloadsIndicatorState(nextState);
    // The setup ended without a final event, so ask for its outcome.
    if (wasUntracked && !getUntrackedParakeetSetup()) await refreshTranscriptionEngineStatus();
    if (wasHydratedQwen && !qwenEntry && typeof qwenEngineSettingsBusy !== 'undefined') {
      qwenEngineSettingsBusy = false;
      qwenEngineOperation = null;
      qwenEngineOperationModelId = '';
      qwenSetupOperationId = null;
      qwenSetupCancelRequested = false;
      qwenSetupCancelSent = false;
      qwenSetupProgress = null;
      if (typeof refreshQwen3AsrEngineStatus === 'function') {
        await refreshQwen3AsrEngineStatus();
      }
    }
  } catch (error) {
    console.warn('Could not load active downloads state:', error);
  }
}

/** Takes the click that a press on a window's surround would end in. */
function keepPressFromWindow(press) {
  press.preventDefault();
  const over = new AbortController();
  const options = { capture: true, signal: over.signal };
  window.addEventListener('click', (click) => { if (click.target === press.target) click.stopPropagation(); }, options);
  window.addEventListener('pointerup', () => setTimeout(() => over.abort(), 0), options);
  // The release of a press can get lost, outside the window for one. The next press counts again.
  window.addEventListener('pointerdown', () => over.abort(), options);
}

function setupDownloadsIndicator() {
  if (downloadsIndicatorBound) return;
  downloadsIndicatorBound = true;

  ensureParakeetSetupProgressListener();

  const trigger = document.getElementById('downloads-indicator-trigger');
  const popover = document.getElementById('downloads-indicator-popover');
  const closeBtn = document.getElementById('downloads-popover-close');
  const listEl = document.getElementById('downloads-popover-list');

  if (trigger && popover) {
    trigger.addEventListener('click', () => {
      if (downloadsIndicatorPopoverOpen) {
        closeDownloadsPopover({ restoreFocus: true });
      } else {
        openDownloadsPopover();
      }
    });

    trigger.addEventListener('keydown', (event) => {
      if (!downloadsIndicatorPopoverOpen) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeDownloadsPopover({ restoreFocus: true });
      } else if (event.key === 'Tab' && !event.shiftKey) {
        // The list stands at the end of the page, and Tab goes into it from its button all the same.
        event.preventDefault();
        popover.querySelector('button:not([disabled])')?.focus();
      }
    });

    popover.addEventListener('keydown', (event) => {
      // Over a window the button is locked, and Tab goes on from the list by itself.
      if (event.key !== 'Tab' || isWindowOpen()) return;
      const buttons = [...popover.querySelectorAll('button:not([disabled])')];
      if (event.shiftKey && event.target === buttons[0]) {
        event.preventDefault();
        trigger.focus();
      } else if (!event.shiftKey && event.target === buttons.at(-1)) {
        // Not prevented: from the button, the browser moves on to what follows it.
        trigger.focus();
      }
    });
  }

  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      closeDownloadsPopover({ restoreFocus: true });
    });
  }

  if (listEl) {
    listEl.addEventListener('click', (event) => {
      const actionBtn = event.target?.closest?.('[data-download-action]');
      if (!actionBtn || actionBtn.disabled) return;
      const action = actionBtn.dataset.downloadAction;
      const id = actionBtn.dataset.downloadId || '';
      if (action === 'cancel' && id) {
        void cancelDownloadFromIndicator(id);
      } else if (action === 'dismiss' && id) {
        dismissDownloadFailure(id);
      } else if (action === 'settings') {
        navigateToDownloadSettings(actionBtn.dataset.downloadTarget || 'ai-addons', id);
      }
    });
  }

  const handleDocumentKeydown = (event) => {
    if (event.key === 'Escape' && downloadsIndicatorPopoverOpen) {
      event.preventDefault();
      closeDownloadsPopover({ restoreFocus: true });
    }
  };

  const handleDocumentPointerDown = (event) => {
    if (!downloadsIndicatorPopoverOpen) return;
    if (popover?.contains(event.target) || trigger?.contains(event.target)) {
      return;
    }
    // A press beside a window closes only the list, not the window as well.
    if (event.target?.classList?.contains('modal-overlay')) keepPressFromWindow(event);
    closeDownloadsPopover({ restoreFocus: false });
  };

  document.addEventListener('keydown', handleDocumentKeydown);
  document.addEventListener('pointerdown', handleDocumentPointerDown);
  registerCleanup(() => {
    document.removeEventListener('keydown', handleDocumentKeydown);
    document.removeEventListener('pointerdown', handleDocumentPointerDown);
  });

  // Expose clean extension hook for multi-step setup/migration flows (e.g. CUDA 12 -> 13 migration).
  window.avanevisDownloadsIndicator = {
    upsertEntry: upsertGlobalDownloadEntry,
    removeEntry: removeGlobalDownloadEntry,
    hydrate: hydrateActiveDownloadsIndicator,
  };

  renderDownloadsIndicator();
  void hydrateActiveDownloadsIndicator();
}
