// The cards of the Summaries & Chat model library.

function summaryLibrary() {
  return aiAddonStatusSnapshot?.summaryLibrary || null;
}

function usableSummaryModels(library = summaryLibrary()) {
  return (library?.models || []).filter((model) => model.installed && model.setupComplete && model.status === 'ready' && !summaryModelNeedsRepair(model) && (model.fit?.blocked !== true || (typeof isSummaryModelBlockedOnlyByLoadedModel === 'function' && isSummaryModelBlockedOnlyByLoadedModel(model))));
}

// An earlier runtime blocks a model only when Repair is reachable for it. A
// retired model keeps running on it (its runtime-only Repair stays optional), and
// a device that cannot take the pinned runtime has Repair disabled. Same rule as
// summaryModelNeedsRepair in history-detail-helpers.js and
// isSummaryRuntimeRepairRequired in main.
function summaryModelNeedsRepair(model) {
  return Boolean(model && model.runtimeOutdated === true && model.retired !== true && model.repairAvailable !== false);
}

function summaryModelName(id, library = summaryLibrary()) {
  return library?.models?.find((model) => model.modelId === id)?.modelName || id || 'No default';
}

function summaryModelHasFiles(model) {
  return Boolean(model.installed || model.removalPending || model.installedBytes > 0 || /removal is incomplete/i.test(model.error || ''));
}

/** On the device, and it does not work until it is repaired or removed. */
function isSummaryModelBroken(model) {
  return Boolean((summaryModelHasFiles(model) && (model.status === 'error' || model.removalPending)) || (model.installed && summaryModelNeedsRepair(model)));
}

/** The places of the cards: what needs the person stands at the top of Summaries & Chat, every other model below. */
function getSummaryLibraryPlaces() {
  return ['summary-model-attention', 'summary-model-library'].map((id) => document.getElementById(id)).filter(Boolean);
}

let summaryDeviceCheckSnapshot = null;
let summaryDeviceCheckPending = false;
let summaryDeviceCheckGeneration = 0;
let summaryRuntimeCheckingTimer = null;
let summaryRuntimeCheckingAttempts = 0;

function syncSummaryRuntimeCheckingPoll(status) {
  const quitting = typeof rendererQuitCommitted !== 'undefined' && rendererQuitCommitted;
  const pending = !quitting
    && Array.isArray(status?.summaryLibrary?.models)
    && status.summaryLibrary.models.some((model) => model?.fit?.status === 'runtime_checking');
  if (!pending) {
    if (summaryRuntimeCheckingTimer !== null) {
      clearTimeout(summaryRuntimeCheckingTimer);
      summaryRuntimeCheckingTimer = null;
    }
    summaryRuntimeCheckingAttempts = 0;
    return;
  }
  if (pending && summaryRuntimeCheckingTimer === null && summaryRuntimeCheckingAttempts < 20 && typeof setTimeout === 'function') {
    summaryRuntimeCheckingAttempts += 1;
    summaryRuntimeCheckingTimer = setTimeout(() => {
      summaryRuntimeCheckingTimer = null;
      if (typeof refreshAiAddonSettings === 'function') void refreshAiAddonSettings();
    }, 600);
    summaryRuntimeCheckingTimer?.unref?.();
  }
}

function onSummaryModelUnloaded() {
  summaryDeviceCheckGeneration += 1;
  summaryDeviceCheckSnapshot = null;
  aiAddonStatusRefreshPromise = null;
}

async function unloadSummaryModelFromUi() {
  const generation = summaryDeviceCheckGeneration;
  const result = await window.electronAPI.unloadHistoryQaModel();
  const { message, tone } = describeModelUnload(result);
  showAppToast(message, tone);
  if (generation !== summaryDeviceCheckGeneration) return false;
  if (result?.modelState) chatState.modelState = result.modelState;
  if (result?.unloaded) {
    onSummaryModelUnloaded();
    return true;
  }
  return false;
}

function summaryFitLabel(status) {
  return ({
    fits: 'Fits',
    likely_fits: 'Likely fits',
    tight: 'Tight fit',
    needs_more_memory: 'Needs more memory',
    runtime_needed: 'Setup needed',
    runtime_checking: 'Checking graphics…',
    unavailable: 'Unavailable',
    unknown: 'Couldn’t check memory',
  })[status] || 'Not checked';
}

function summaryDownloadConfirmation(model, library) {
  const size = (value) => value == null ? 'unknown' : formatBytes(value);
  const required = model.storageFit ? model.storageFit.requiredBytes : model.peakFreeBytes;
  const available = model.storageFit
    ? (model.storageFit.availableBytes ?? (required === 0 ? library.availableBytes : null))
    : library.availableBytes;
  const shortfall = available != null && required != null ? Math.max(0, required - available) : null;
  const isStoreBuild = isStoreSummaryModel(model);
  const isRuntimeOnlyRepair = isSummaryRuntimeOnlyRepair(model, isStoreBuild)
    || isRetiredSummaryRuntimeRepairOffered(model, isStoreBuild);
  const isRepairAction = Boolean(
    model.installed
    && !model.removalPending
    && (isRuntimeOnlyRepair || (!model.setupComplete && model.status === 'error') || (!isStoreBuild && model.runtimeOutdated === true)),
  );
  return [
    isRepairAction ? `Repair ${model.modelName}?` : `Download ${model.modelName}?`,
    '',
    ...summaryDownloadSizeLines(model.downloadFacts, isStoreBuild),
    `Peak free space needed: ${required == null ? 'unknown' : window.formatters.formatBytesRoundedUp(required)} (Available: ${size(available)})`,
    shortfall ? `Free another ${window.formatters.formatBytesRoundedUp(shortfall)} before setup.` : '',
    '',
    'Summaries & Chat run on this computer. Your recordings stay on this computer.',
    'You can pause at any time and resume later. Existing recordings and any Ready models stay untouched.',
  ].filter((line, index, arr) => line !== '' || index === 1 || (index < arr.length - 1 && arr[index + 1] !== '')).join('\n');
}

/** The size lines of the question before a download, from the same facts as the block of the row. */
function summaryDownloadSizeLines(facts, isStoreBuild) {
  const { formatDownloadTotal } = window.downloadFactsHelpers;
  const exact = (totalBytes) => formatDownloadTotal({ totalBytes, upperBound: facts?.upperBound }) || 'size unavailable';
  const parts = facts?.parts || [];
  const model = parts.filter((part) => part.kind !== 'runtime');
  const runtime = parts.filter((part) => part.kind === 'runtime');
  const sumOf = (some) => (some.length && some.every((part) => Number.isSafeInteger(part.bytes))
    ? some.reduce((total, part) => total + part.bytes, 0)
    : null);
  // Main lists only what is downloaded, so a known download without model files keeps the installed ones.
  const modelLine = !model.length && Number.isSafeInteger(facts?.totalBytes)
    ? 'Model download: 0 bytes (already installed)'
    : `Model download: ${exact(sumOf(model))}`;
  let runtimeLine = runtime.length ? `Runtime download: ${exact(sumOf(runtime))}` : null;
  if (isStoreBuild) runtimeLine = 'Runtime: Included with app';
  return [modelLine, runtimeLine, `Total additional download: ${exact(facts?.totalBytes)}`].filter(Boolean);
}

function isStoreSummaryModel(model) {
  return Boolean(
    (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild)
    || model?.runtimeBundled === true
    || model?.bundledRuntime === true,
  );
}

function getRemainingSummaryModelDownloadBytes(model, isStoreBuild = isStoreSummaryModel(model)) {
  if (typeof model?.remainingModelDownloadBytes === 'number' && Number.isFinite(model.remainingModelDownloadBytes)) {
    return Math.max(0, model.remainingModelDownloadBytes);
  }
  const weightsComplete = Boolean(
    model?.installed
    && !model?.removalPending
    && (
      (model?.status === 'ready' && model?.setupComplete === true)
      || model?.modelWeightsValid === true
    ),
  );
  if (weightsComplete) {
    if (typeof model?.additionalDownloadBytes === 'number' && Number.isFinite(model.additionalDownloadBytes)) {
      const expectedRuntimeBytes = !isStoreBuild && model?.runtimeOutdated === true
        ? (Number(model?.runtimeDownloadBytes) || 0)
        : 0;
      return Math.max(0, model.additionalDownloadBytes - expectedRuntimeBytes);
    }
    return 0;
  }
  return model?.downloadBytes ?? null;
}

function isSummaryRuntimeOnlyRepair(model, isStoreBuild = isStoreSummaryModel(model)) {
  if (isStoreBuild || !model || model.runtimeOutdated !== true) {
    return false;
  }
  if (!model.installed || model.removalPending) {
    return false;
  }
  if (model.status === 'error' && /checksum|replacement model weights/i.test(String(model.error || ''))) {
    return false;
  }
  const weightsComplete = (model.status === 'ready' && model.setupComplete === true)
    || model.modelWeightsValid === true;
  if (!weightsComplete) {
    return false;
  }
  return getRemainingSummaryModelDownloadBytes(model, isStoreBuild) === 0;
}

/** What is saved of the download of this model that somebody stopped. The software that models share says nothing about one. */
function getSavedSummaryBytes(model) {
  return isDownloadStarted(getStartedDownloadKey('summary', model.modelId)) ? model.downloadFacts?.savedBytes || 0 : 0;
}

/** Removes a model with what is saved of its download. */
async function removeSummaryModelHere(modelId, replacementModelId) {
  await window.electronAPI.removeSummaryModel({ modelId, replacementModelId });
  forgetStartedDownload(getStartedDownloadKey('summary', modelId));
  clearResolvedDownloadFailures('summary', modelId);
}

function formatSummaryModelStateBadge(model, { activeModel, progress, removalIncomplete, installed }) {
  if (activeModel) {
    if (progress.cancelling) return { text: 'Stopping…', tone: 'working' };
    if (progress.terminal && progress.error) return { text: 'Setup failed', tone: 'error' };
    if (progress.terminal && /ready/i.test(progress.message || '')) return { text: 'Ready', tone: 'ready' };
    if (progress.terminal) return { text: progress.message === window.formatters.PAUSED_TEXT ? 'Paused' : 'Canceled', tone: '' };
    if (/validat|check(?!ing the [^.]*download)/i.test(progress.message || '')) return { text: 'Checking setup…', tone: 'working' };
    if (/extract/i.test(progress.message || '')) return { text: 'Installing…', tone: 'working' };
    if (/download/i.test(progress.message || '')) return { text: 'Downloading…', tone: 'working' };
    return { text: 'Setting up…', tone: 'working' };
  }
  if (removalIncomplete) return { text: 'Removal incomplete', tone: 'error' };
  if (installed) {
    // The Store edition runs the runtime inside the app and offers no Repair for it.
    if (model.status === 'ready' && summaryModelNeedsRepair(model) && !isStoreSummaryModel(model)) return { text: 'Needs repair', tone: 'warning' };
    // Installed says where the model is, not that it runs.
    if (model.status === 'ready') return { text: 'Installed', tone: 'installed' };
    if (model.status === 'error') return { text: 'Needs attention', tone: 'error' };
    if (model.status === 'validating') return { text: 'Checking setup', tone: 'working' };
    if (model.status === 'downloading') return { text: 'Downloading', tone: 'working' };
    if (model.status === 'unsupported') return { text: 'Unavailable', tone: 'muted' };
    return { text: 'Installed', tone: 'installed' };
  }
  if (model.status === 'error') return { text: 'Download failed', tone: 'error' };
  if (getSavedSummaryBytes(model) > 0) return { text: 'Paused', tone: '' };
  const fitStatus = model.fit?.status;
  const fitTone = {
    fits: '',
    likely_fits: '',
    tight: 'warning',
    needs_more_memory: 'error',
    runtime_needed: 'error',
    runtime_checking: 'working',
    unknown: '',
  }[fitStatus];
  if (fitStatus === 'unavailable') return { text: 'Unavailable', tone: 'muted' };
  if (fitTone !== undefined) return { text: summaryFitLabel(fitStatus), tone: fitTone };
  return { text: 'Available', tone: '' };
}

function createSummaryCardCancelButton() {
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn btn-small btn-secondary summary-library-cancel-btn';
  cancel.textContent = 'Pause';
  cancel.addEventListener('click', async () => {
    await cancelAiAddonSetup('summary', () => window.electronAPI.cancelSummaryModelSetup());
  });
  return cancel;
}

function formatSummaryCardProgressText(progress) {
  if (progress?.cancelling) {
    return 'Stopping…';
  }
  const base = progress?.message || 'Preparing setup…';
  if (!progress?.terminal && Number.isFinite(progress?.percent) && !/\b\d+%/.test(base)) {
    return `${base} · ${Math.round(progress.percent)}%`;
  }
  return base;
}

function createSummaryCardProgressBox(progress, modelName = '') {
  const box = document.createElement('div');
  box.className = 'summary-library-card-progress';
  const barWrap = document.createElement('div');
  barWrap.className = 'progress-bar-container';
  const clampedPercent = Math.max(0, Math.min(100, Math.round(progress?.percent || 0)));
  if (typeof barWrap.setAttribute === 'function') {
    barWrap.setAttribute('role', 'progressbar');
    barWrap.setAttribute('aria-label', modelName ? `${modelName} setup progress` : 'Model setup progress');
    barWrap.setAttribute('aria-valuemin', '0');
    barWrap.setAttribute('aria-valuemax', '100');
    barWrap.setAttribute('aria-valuenow', String(clampedPercent));
  }
  const bar = document.createElement('div');
  bar.className = 'progress-bar';
  if (bar.style) bar.style.width = `${Math.max(0, Math.min(100, progress?.percent || 0))}%`;
  barWrap.appendChild(bar);
  const progressText = document.createElement('p');
  progressText.className = 'progress-text';
  progressText.setAttribute('role', 'status');
  progressText.textContent = formatSummaryCardProgressText(progress);
  box.appendChild(barWrap);
  box.appendChild(progressText);
  setErrorDetailsAfter(progressText, progress?.error ? progress.details : '');
  return box;
}

function updateSummaryModelLibraryProgressInPlace(library) {
  const container = document.getElementById('summary-model-library');
  if (!container || !library) return;
  if (typeof container.querySelectorAll !== 'function') {
    renderSummaryModelLibrary(library);
    return;
  }
  const cards = getSummaryLibraryPlaces().flatMap((place) => [...place.querySelectorAll('.summary-library-model')]);
  if (!cards.length) {
    renderSummaryModelLibrary(library);
    return;
  }
  const progress = aiAddonDownloadState.summary;
  if (progress?.active && progress.modelId) {
    const targetCard = cards.find((c) => c.dataset?.modelId === progress.modelId);
    const sec = targetCard?.dataset?.librarySection;
    if (!targetCard || (sec && sec !== 'installed' && sec !== 'in-progress')) {
      renderSummaryModelLibrary(library);
      return;
    }
  }
  for (const card of cards) {
    const modelId = card.dataset?.modelId;
    const model = (library.models || []).find((item) => item.modelId === modelId);
    if (!model) continue;
    const installed = summaryModelHasFiles(model);
    const removalIncomplete = Boolean(model.removalPending || /removal is incomplete/i.test(model.error || ''));
    const activeModel = Boolean(progress.active && progress.modelId === model.modelId);
    const stateBadgeInfo = typeof formatSummaryModelStateBadge === 'function'
      ? formatSummaryModelStateBadge(model, { activeModel, progress, removalIncomplete, installed })
      : { text: activeModel ? (progress.cancelling ? 'Stopping…' : (progress.message || 'Preparing setup…')) : removalIncomplete ? 'Removal incomplete' : model.status === 'ready' ? 'Ready' : model.status === 'error' ? 'Needs attention' : 'Available', tone: '' };
    const stateBadge = card.querySelector('.summary-library-state-badge');
    if (stateBadge) paintSummaryStateBadge(stateBadge, stateBadgeInfo);
    const actions = card.querySelector('.ai-addon-actions');
    let progressBox = card.querySelector('.summary-library-card-progress');
    if (activeModel) {
      if (!progressBox) {
        progressBox = createSummaryCardProgressBox(progress, model.modelName);
        if (actions && typeof card.insertBefore === 'function') card.insertBefore(progressBox, actions);
        else card.appendChild(progressBox);
      }
      progressBox.hidden = false;
      const barWrap = progressBox.querySelector('.progress-bar-container');
      const clampedPercent = Math.max(0, Math.min(100, Math.round(progress.percent || 0)));
      if (typeof barWrap?.setAttribute === 'function') {
        barWrap.setAttribute('role', 'progressbar');
        barWrap.setAttribute('aria-label', model.modelName ? `${model.modelName} setup progress` : 'Model setup progress');
        barWrap.setAttribute('aria-valuemin', '0');
        barWrap.setAttribute('aria-valuemax', '100');
        barWrap.setAttribute('aria-valuenow', String(clampedPercent));
      }
      const bar = progressBox.querySelector('.progress-bar');
      if (bar?.style) bar.style.width = `${Math.max(0, Math.min(100, progress.percent || 0))}%`;
      const progressText = progressBox.querySelector('.progress-text');
      if (progressText) {
        progressText.textContent = formatSummaryCardProgressText(progress);
        setErrorDetailsAfter(progressText, progress.error ? progress.details : '');
      }
    } else if (progressBox) {
      progressBox.hidden = true;
    }
    if (actions) {
      let cancelBtn = actions.querySelector('.summary-library-cancel-btn');
      if (activeModel && !progress.terminal) {
        if (!cancelBtn) {
          cancelBtn = createSummaryCardCancelButton();
          if (typeof actions.insertBefore === 'function') actions.insertBefore(cancelBtn, actions.firstChild || null);
          else actions.appendChild(cancelBtn);
        }
        cancelBtn.hidden = false;
        cancelBtn.disabled = Boolean(progress.cancelling);
        cancelBtn.textContent = progress.cancelling ? 'Stopping…' : 'Pause';
      } else if (cancelBtn) {
        if (typeof cancelBtn.remove === 'function') cancelBtn.remove();
        else cancelBtn.hidden = true;
      }
      for (const button of actions.querySelectorAll('button')) {
        if (button === cancelBtn || button.className?.includes('summary-library-cancel-btn')) continue;
        const baseDisabled = button.dataset?.baseDisabled === 'true';
        button.disabled = baseDisabled || Boolean(progress.active && !progress.error);
      }
    }
  }
}

function parseSummaryModelLoadedInMemoryError(error) {
  if (!error) return null;
  if (error.code === 'SUMMARY_MODEL_LOADED_IN_MEMORY') {
    return {
      loadedModelId: error.loadedModelId || null,
      loadedModelName: error.loadedModelName || null,
    };
  }
  const message = typeof error.message === 'string' ? error.message : '';
  const match = message.match(/\[SUMMARY_MODEL_LOADED_IN_MEMORY(?::([^\]]+))?\]/);
  if (!match) return null;
  return {
    loadedModelId: match[1] || null,
    loadedModelName: null,
  };
}

function isSummaryModelBlockedOnlyByLoadedModel(model) {
  const modelState = typeof chatState !== 'undefined' ? chatState?.modelState : null;
  const fit = model?.fit;
  return Boolean(
    modelState?.status === 'loaded'
    && fit?.blocked === true
    && fit?.status === 'needs_more_memory'
    && fit?.memoryType !== 'unified memory'
    && fit?.minimumRuntimeBytes != null
    && fit?.totalMemoryBytes != null
    && fit.totalMemoryBytes >= fit.minimumRuntimeBytes
    && fit?.availableMemoryBytes != null
    && fit.availableMemoryBytes < fit.minimumRuntimeBytes,
  );
}

let activeSummaryUnloadConfirmDismiss = null;

function confirmUnloadSummaryModel({ loadedModelName, targetModelName }) {
  if (typeof activeSummaryUnloadConfirmDismiss === 'function') {
    activeSummaryUnloadConfirmDismiss();
  }
  return new Promise((resolve) => {
    let settled = false;
    const previousFocus = document.activeElement;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'modal-content';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'summary-unload-confirm-title');
    const header = document.createElement('div');
    header.className = 'modal-header';
    const heading = document.createElement('h2');
    heading.id = 'summary-unload-confirm-title';
    heading.textContent = 'Unload model in memory?';
    header.appendChild(heading);
    const body = document.createElement('div');
    body.className = 'modal-body';
    const text = document.createElement('p');
    text.className = 'setting-description';
    text.textContent = `${loadedModelName || 'A local model'} is currently in memory. Unload it to free graphics or Mac memory and continue with ${targetModelName || 'this model'}?`;
    body.appendChild(text);
    const actions = document.createElement('div');
    actions.className = 'modal-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn-secondary';
    cancel.textContent = 'Cancel';
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'btn btn-primary';
    confirmBtn.textContent = 'Unload and continue';
    actions.appendChild(cancel);
    actions.appendChild(confirmBtn);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (activeSummaryUnloadConfirmDismiss === dismiss) {
        activeSummaryUnloadConfirmDismiss = null;
      }
      overlay.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
      resolve(value);
    };
    const dismiss = () => finish(false);
    activeSummaryUnloadConfirmDismiss = dismiss;
    cancel.onclick = () => finish(false);
    confirmBtn.onclick = () => finish(true);
    overlay.onkeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = [cancel, confirmBtn];
      const index = controls.indexOf(document.activeElement);
      if ((event.shiftKey && index <= 0) || (!event.shiftKey && index === controls.length - 1)) {
        event.preventDefault();
        controls[event.shiftKey ? controls.length - 1 : 0].focus();
      }
    };
    dialog.appendChild(header);
    dialog.appendChild(body);
    dialog.appendChild(actions);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    confirmBtn.focus();
  });
}

function renderSummaryModelLibrary(library) {
  const container = document.getElementById('summary-model-library');
  if (!container) return;
  if (!renderSummaryModelLibrary._disclosureState) {
    renderSummaryModelLibrary._disclosureState = {
      restrictedOpen: false,
      openDetailsIds: new Set(),
    };
  }
  const disclosureState = renderSummaryModelLibrary._disclosureState;
  for (const place of getSummaryLibraryPlaces()) place.replaceChildren();
  const legacySetupBtn = document.getElementById('setup-summary-btn');
  const legacyActionsRow = legacySetupBtn?.parentElement || null;
  for (const id of ['summary-footprint', 'summary-status-text', 'setup-summary-btn', 'validate-summary-btn', 'remove-summary-btn', 'summary-progress', 'cancel-summary-btn']) {
    const element = document.getElementById(id);
    if (element) {
      element.hidden = Boolean(library);
      if (library && (id === 'summary-progress' || id === 'cancel-summary-btn') && element.style) {
        element.style.display = 'none';
      }
    }
  }
  if (legacyActionsRow) {
    legacyActionsRow.hidden = Boolean(library);
  }
  if (!library) return;
  const modelsWithFiles = (library.models || []).filter(summaryModelHasFiles);
  const releaseModelId = modelsWithFiles.some((model) => model.modelId === chatState.modelState.modelId)
    ? chatState.modelState.modelId : library.defaultModelId;
  const toolbar = document.createElement('div');
  toolbar.className = 'summary-library-toolbar';
  const total = document.createElement('p');
  total.className = 'summary-library-storage-bar';
  total.textContent = `${formatBytes(library.installedBytes || 0)} used by models · ${formatBytes(library.sharedRuntimeBytes || 0)} shared files · ${library.availableBytes == null ? 'Free space unknown' : `${formatBytes(library.availableBytes)} free`}`;
  toolbar.appendChild(total);
  const checkDevice = document.createElement('button');
  checkDevice.type = 'button';
  checkDevice.id = 'summary-check-device';
  checkDevice.disabled = summaryDeviceCheckPending;
  checkDevice.className = 'btn btn-small btn-secondary';
  checkDevice.textContent = summaryDeviceCheckPending ? 'Checking computer…' : 'Check this computer';
  checkDevice.addEventListener('click', async () => {
    if (summaryDeviceCheckPending) return;
    const generation = summaryDeviceCheckGeneration;
    summaryDeviceCheckPending = true;
    checkDevice.disabled = true;
    checkDevice.textContent = 'Checking computer…';
    try {
      const status = await window.electronAPI.getAiAddonStatus({ includeStorageSizes: false, checkDevice: true });
      if (generation !== summaryDeviceCheckGeneration) return;
      summaryDeviceCheckSnapshot = new Map((status?.summaryLibrary?.models || []).map((model) => [model.modelId, { fit: model.fit, storageFit: model.storageFit }]));
      aiAddonStatusSnapshot = status;
      summaryDeviceCheckPending = false;
      updateAiAddonSettings(status);
      updateHomeAiAddonCTA(status);
    } catch (error) {
      if (generation === summaryDeviceCheckGeneration) {
        showAppToast('This computer could not be checked. Try again.', 'error', undefined, { details: window.errorMessageHelpers.rawErrorText(error) });
      }
    } finally {
      summaryDeviceCheckPending = false;
      const currentButton = document.getElementById('summary-check-device') || checkDevice;
      currentButton.disabled = false;
      currentButton.textContent = 'Check this computer';
    }
  });
  toolbar.appendChild(checkDevice);
  container.appendChild(toolbar);

  const progress = aiAddonDownloadState.summary;

  // One object for every card of this render.
  const cardContext = { library, progress, disclosureState, releaseModelId };

  const isHardwareMemoryRestricted = (model) => {
    const blockedOnlyByLoadedModel = isSummaryModelBlockedOnlyByLoadedModel(model);
    const fitBlocked = model.fit?.blocked === true && !blockedOnlyByLoadedModel;
    return Boolean(fitBlocked && model.fit?.status === 'needs_more_memory');
  };

  const allModels = Array.isArray(library.models) ? library.models : [];
  const brokenModels = allModels.filter(isSummaryModelBroken);
  const installedModels = allModels
    .filter((model) => summaryModelHasFiles(model) && !brokenModels.includes(model))
    .sort((a, b) => (b.modelId === library.defaultModelId ? 1 : 0) - (a.modelId === library.defaultModelId ? 1 : 0));
  const uninstalledModels = allModels.filter((model) => !summaryModelHasFiles(model));
  const inProgressModels = uninstalledModels.filter(
    (model) => Boolean(progress.active && !progress.error && progress.modelId === model.modelId),
  );
  const inProgressIds = new Set(inProgressModels.map((m) => m.modelId));
  const needsAttentionModels = uninstalledModels.filter(
    (model) => !inProgressIds.has(model.modelId) && model.status === 'error',
  );
  const needsAttentionIds = new Set(needsAttentionModels.map((m) => m.modelId));
  const remainingUninstalled = uninstalledModels.filter(
    (model) => !inProgressIds.has(model.modelId) && !needsAttentionIds.has(model.modelId),
  );
  const restrictedModels = remainingUninstalled.filter(isHardwareMemoryRestricted);
  const restrictedIds = new Set(restrictedModels.map((m) => m.modelId));
  const availableModels = remainingUninstalled.filter((model) => !restrictedIds.has(model.modelId));

  const attentionPlace = document.getElementById('summary-model-attention') || container;
  const appendSection = (sectionKey, headingText, list, place = container) => {
    if (!list.length) return;
    const section = document.createElement('div');
    section.className = 'summary-library-section';
    if (section.dataset) section.dataset.section = sectionKey;
    const title = document.createElement('h4');
    title.className = 'summary-library-section-title';
    title.textContent = headingText;
    section.appendChild(title);
    for (const model of list) {
      renderModelCard(model, summaryModelHasFiles(model) ? 'installed' : sectionKey, section, cardContext);
    }
    place.appendChild(section);
  };

  appendSection('needs-attention', 'Needs attention', [...brokenModels, ...needsAttentionModels], attentionPlace);
  appendSection('in-progress', 'In progress', inProgressModels, attentionPlace);
  appendSection('installed', `Installed (${installedModels.length})`, installedModels);
  appendSection('available', `Available to download (${availableModels.length})`, availableModels);

  if (restrictedModels.length > 0) {
    const restrictedDetails = document.createElement('details');
    restrictedDetails.className = 'summary-library-restricted-disclosure';
    if (restrictedDetails.dataset) restrictedDetails.dataset.section = 'restricted';
    restrictedDetails.open = Boolean(disclosureState.restrictedOpen);
    restrictedDetails.addEventListener('toggle', () => {
      disclosureState.restrictedOpen = Boolean(restrictedDetails.open);
    });
    const restrictedSummary = document.createElement('summary');
    restrictedSummary.className = 'summary-library-restricted-summary';
    const chevron = createDisclosureChevron();
    if (chevron) restrictedSummary.appendChild(chevron);
    const label = document.createElement('span');
    label.textContent = `Needs more memory (${restrictedModels.length})`;
    restrictedSummary.appendChild(label);
    restrictedDetails.appendChild(restrictedSummary);
    const restrictedList = document.createElement('div');
    restrictedList.className = 'summary-library-restricted-list';
    for (const model of restrictedModels) {
      renderModelCard(model, 'restricted', restrictedList, cardContext);
    }
    restrictedDetails.appendChild(restrictedList);
    container.appendChild(restrictedDetails);
  }
}

function createDisclosureChevron() {
  if (typeof document.createElementNS !== 'function') return null;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'summary-library-chevron');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const pathEl = document.createElementNS(ns, 'path');
  pathEl.setAttribute('d', 'M6 4l4 4-4 4');
  svg.appendChild(pathEl);
  return svg;
}

function formatCompactMemoryBytes(bytes) {
  return window.formatters.formatMemoryBytes(bytes).replace(/\.0(?=\s[A-Z]+$)/, '');
}

/** The drive of the "Installed" mark. The word beside it says the same, so it is hidden from a screen reader. */
function createDriveIcon() {
  if (typeof document.createElementNS !== 'function') return null;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const drive = document.createElementNS(ns, 'path');
  drive.setAttribute('d', 'M2 14 5 5h14l3 9M4 13h16a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-2a2 2 0 0 1 2-2zM17 16h1');
  svg.appendChild(drive);
  return svg;
}

function paintSummaryStateBadge(badge, { text, tone }) {
  badge.className = `summary-library-badge summary-library-state-badge${tone ? ` is-${tone}` : ''}`;
  badge.textContent = text;
  const icon = tone === 'installed' ? createDriveIcon() : null;
  if (icon) badge.prepend(icon);
}

/** The name, the tier and the badges of a card. */
function createSummaryModelHeader(model, { isRestricted, isDefault, isLoadedInMemory, stateBadgeInfo, retiredNotice }) {
  const tierOrder = ['compact', 'balanced', 'high-capability'];
  const tierLabels = {
    compact: 'Compact',
    balanced: 'Balanced',
    'high-capability': 'Large',
  };
  const resolveModelTier = (model) => tierOrder.includes(model.tier) ? model.tier : null;

  const header = document.createElement('div');
  header.className = 'summary-library-model-header';
  const name = document.createElement('strong');
  name.className = 'summary-library-model-name';
  name.textContent = model.modelName;
  header.appendChild(name);

  const tier = resolveModelTier(model);
  if (tier) {
    const tierEl = document.createElement('span');
    tierEl.className = `summary-library-tier-heading is-tier-${tier}`;
    tierEl.textContent = tierLabels[tier];
    header.appendChild(tierEl);
  }

  const badges = document.createElement('span');
  badges.className = 'summary-library-badges';
  if (isDefault) {
    const defaultBadge = document.createElement('span');
    defaultBadge.className = 'summary-library-badge is-default';
    defaultBadge.textContent = 'Main';
    badges.appendChild(defaultBadge);
  }
  if (isLoadedInMemory) {
    const loadedBadge = document.createElement('span');
    loadedBadge.className = 'summary-library-badge';
    loadedBadge.textContent = 'In memory';
    badges.appendChild(loadedBadge);
  }
  if (retiredNotice) {
    const retiredBadge = document.createElement('span');
    retiredBadge.className = 'summary-library-badge';
    retiredBadge.textContent = retiredNotice.badge;
    badges.appendChild(retiredBadge);
  }
  if (!isRestricted) {
    const stateBadge = document.createElement('span');
    paintSummaryStateBadge(stateBadge, stateBadgeInfo);
    badges.appendChild(stateBadge);
  }
  if (badges.children.length > 0) {
    header.appendChild(badges);
  }
  return header;
}

/** The line with the size on disk or to download, and the memory a model needs. */
function createSummaryModelStorageLine(model, { installed, isRestricted, removalIncomplete, capabilitiesText }) {
  const memorySpec = model.fit?.workingMemoryBytes != null
    ? `${formatCompactMemoryBytes(model.fit.workingMemoryBytes)} ${model.fit.memoryType || 'memory'} recommended`
    : null;

  const storageP = document.createElement('p');
  storageP.className = 'setting-description summary-library-model-storage';
  if (isRestricted) {
    const reqBytes = model.fit?.workingMemoryBytes ?? model.fit?.minimumRuntimeBytes;
    const memType = model.fit?.memoryType || 'memory';
    const reqText = reqBytes != null
      ? `Needs ${formatCompactMemoryBytes(reqBytes)} ${memType}`
      : (model.fit?.reason || 'Requires more memory');
    const hostPrefix = memType === 'unified memory' ? 'This Mac has' : 'This computer has';
    const hostText = model.fit?.totalMemoryBytes != null
      ? `${hostPrefix} ${formatCompactMemoryBytes(model.fit.totalMemoryBytes)}`
      : null;
    const size = window.downloadFactsHelpers.formatDownloadSize(model.downloadFacts?.totalBytes);
    storageP.textContent = [
      size && `${size} download`,
      reqText,
      hostText,
    ].filter(Boolean).join(' · ');
  } else if (installed) {
    storageP.textContent = [
      `${formatBytes(removalIncomplete ? (model.residualBytes ?? model.installedBytes ?? 0) : (model.installedBytes || 0))} ${removalIncomplete ? 'left after removal' : 'on disk'}`,
      !removalIncomplete ? memorySpec : null,
      !removalIncomplete ? capabilitiesText : null,
    ].filter(Boolean).join(' · ');
  } else {
    // The size of the download stands in the block under this line.
    storageP.textContent = [
      model.estimatedInstalledBytes != null && model.estimatedInstalledBytes !== model.downloadBytes ? `${formatBytes(model.estimatedInstalledBytes)} installed` : null,
      memorySpec,
      capabilitiesText,
    ].filter(Boolean).join(' · ');
  }
  storageP.hidden = !storageP.textContent;
  return storageP;
}

/** What a text of main about a model says in plain words: `{ known, message, details }`. */
function describeSummaryModelReason(model, reason, action = '') {
  return window.aiAddonErrorHelpers.describeAddonError(reason, { feature: 'summary', name: model.modelName, action });
}

/** What the last "Check this device" measured for a model. */
function createSummaryDeviceCheckLine(model, checked, activeStorageFit) {
  const fit = checked.fit || {};
  const storageFit = activeStorageFit || {};
  const measuredDisk = (value) => value == null ? 'unknown' : formatBytes(value);
  const measuredMemory = (value) => value == null ? 'unknown' : window.formatters.formatMemoryBytes(value);
  const recommendation = (value) => value == null ? '' : `, ${measuredMemory(value)} recommended`;
  const unified = fit.memoryType === 'unified memory';
  const residentNote = !unified && fit.residentModelId && fit.availableMemoryBytes != null
    && fit.minimumRuntimeBytes != null && fit.availableMemoryBytes < fit.minimumRuntimeBytes
    ? ` (${fit.residentModelName || 'A local model'} is loaded. Unloading frees graphics memory.)`
    : '';
  const memory = `${unified ? 'Unified memory' : 'Graphics memory'} — ${measuredMemory(fit.totalMemoryBytes)} total, ${measuredMemory(unified ? fit.systemAvailableBytes : fit.availableMemoryBytes)} free${residentNote}${recommendation(fit.workingMemoryBytes)}`;
  const system = unified ? null : `System RAM — ${measuredMemory(fit.systemTotalBytes)} total, ${measuredMemory(fit.systemAvailableBytes)} free${fit.systemRecommendedBytes == null ? ', minimum unverified' : recommendation(fit.systemRecommendedBytes)}`;
  let storage = null;
  if (activeStorageFit) {
    storage = storageFit.requiredBytes === 0
      ? 'Setup needs no additional disk space'
      : `Storage — ${measuredDisk(storageFit.availableBytes)} available, ${storageFit.requiredBytes == null ? 'unknown' : window.formatters.formatBytesRoundedUp(storageFit.requiredBytes)} needed for setup`;
  }
  const deviceDetailsEl = document.createElement('p');
  deviceDetailsEl.className = 'setting-description summary-library-model-device';
  const fitLabel = fit.status ? summaryFitLabel(fit.status) : null;
  deviceDetailsEl.textContent = ['Last check of this computer', fitLabel, memory, system, storage, window.aiAddonErrorHelpers.describeFitReason(model.modelName, fit), storageFit.reason].filter(Boolean).join(' · ');
  return deviceDetailsEl;
}

/** Storage, memory and setup problems. Returns whether the memory note is shown. */
function appendSummaryModelProblems(card, model, { installed, isRestricted, removalIncomplete, checked, activeStorageFit, setupFailed }) {
  if (!isRestricted && model.storageFit?.blocked && model.storageFit.reason && model.storageFit.reason !== activeStorageFit?.reason) {
    const storageNote = document.createElement('p');
    storageNote.className = 'setting-description summary-library-card-error';
    storageNote.textContent = model.storageFit.reason;
    card.appendChild(storageNote);
  }

  const fitStatus = model.fit?.status;
  const showFitNote = Boolean(
    !isRestricted
    && model.fit?.reason
    && model.fit.reason !== checked?.fit?.reason
    && (
      model.fit?.blocked === true || fitStatus === 'tight'
      || (!installed && fitStatus === 'unknown')
    ),
  );
  if (showFitNote) {
    const deviceMemoryNote = fitStatus === 'needs_more_memory' && model.fit?.totalMemoryBytes != null
      ? `This computer: ${window.formatters.formatMemoryBytes(model.fit.totalMemoryBytes)} ${model.fit.memoryType || 'memory'}${model.fit.availableMemoryBytes != null ? ` (${window.formatters.formatMemoryBytes(model.fit.availableMemoryBytes)} free)` : ''}.`
      : null;
    const fitP = document.createElement('p');
    fitP.className = 'setting-description summary-library-model-fit';
    fitP.textContent = [window.aiAddonErrorHelpers.describeFitReason(model.modelName, model.fit), deviceMemoryNote].filter(Boolean).join(' ');
    card.appendChild(fitP);
  }

  const showError = Boolean(
    model.error
    && !setupFailed // The set-up that just failed says it on its own line.
    && !(removalIncomplete && /removal is incomplete/i.test(model.error))
    && model.error !== model.fit?.reason,
  );
  if (showError) {
    const errorP = document.createElement('p');
    errorP.className = 'setting-description summary-library-card-error';
    const { message, details } = describeSummaryModelReason(model, model.error, installed ? '' : 'setup');
    errorP.textContent = message;
    card.appendChild(errorP);
    setErrorDetailsAfter(errorP, details);
  }
  return showFitNote;
}

/** Whether the runtime of a model is outdated, and whether this device can repair it. */
function resolveSummaryModelRepair(model, { blockedOnlyByLoadedModel, fitBlocked }) {
  const isStoreBuild = isStoreSummaryModel(model);
  const outdatedRuntimeRepair = Boolean(!isStoreBuild && model.runtimeOutdated === true);
  const effectiveRepairFit = outdatedRuntimeRepair && model.repairFit ? model.repairFit : model.fit;
  const repairBlockedOnlyByLoadedModel = effectiveRepairFit === model.fit
    ? blockedOnlyByLoadedModel
    : isSummaryModelBlockedOnlyByLoadedModel({ fit: effectiveRepairFit });
  const repairFitBlocked = outdatedRuntimeRepair
    ? (model.repairAvailable === false || (effectiveRepairFit?.blocked === true && !repairBlockedOnlyByLoadedModel))
    : fitBlocked;
  const repairBlockedReason = repairFitBlocked
    ? (model.repairBlockedReason || effectiveRepairFit?.reason || null)
    : null;
  return { isStoreBuild, outdatedRuntimeRepair, repairFitBlocked, repairBlockedReason };
}

function appendSummaryModelRepairNote(card, model, { installed, removalIncomplete, showFitNote, outdatedRuntimeRepair, repairBlockedReason }) {
  const repairUnavailableNote = repairBlockedReason
    && repairBlockedReason !== model.error
    && (!showFitNote || repairBlockedReason !== model.fit?.reason)
    ? `Repair unavailable: ${window.aiAddonErrorHelpers.describeFitReason(model.modelName, { ...(model.repairFit || model.fit), reason: repairBlockedReason })}`
    : null;
  const repairNoteParts = [
    model.repairMessage && model.repairMessage !== model.error ? describeSummaryModelReason(model, model.repairMessage).message : null,
    repairUnavailableNote,
  ].filter(Boolean);
  const showRepairNote = Boolean(
    installed
    && !removalIncomplete
    && !model.retired
    && outdatedRuntimeRepair
    && repairNoteParts.length > 0,
  );
  if (showRepairNote) {
    const repairP = document.createElement('p');
    repairP.className = 'setting-description summary-library-model-repair';
    repairP.textContent = repairNoteParts.join(' ');
    card.appendChild(repairP);
  }
}

/** The buttons of a card. They read the chat and setup state again when they are clicked. */
function createSummaryModelActions(model, {
  installed, isRestricted, activeModel, removalIncomplete, blockedOnlyByLoadedModel, fitBlocked, isStoreBuild, outdatedRuntimeRepair, repairFitBlocked,
}, { library, progress, releaseModelId }) {
  const actions = document.createElement('div');
  actions.className = 'ai-addon-actions';
  if (activeModel && !progress.terminal) {
    const cancelBtn = createSummaryCardCancelButton();
    cancelBtn.disabled = Boolean(progress.cancelling);
    cancelBtn.textContent = progress.cancelling ? 'Stopping…' : 'Pause';
    actions.appendChild(cancelBtn);
  }
  // A failed setup stays visible (`active` with `error`), but nothing runs any more.
  const isSetupRunning = () => Boolean(aiAddonDownloadState.summary.active && !aiAddonDownloadState.summary.error);
  const addAction = (label, action, disabled = false, variant = 'secondary', operation = 'update') => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `btn btn-small btn-${variant}${variant === 'danger' ? ' summary-library-remove-btn' : ''}`;
    button.textContent = label;
    if (button.dataset && action === confirmSetup) button.dataset.startsDownload = 'true';
    if (button.dataset) button.dataset.baseDisabled = disabled ? 'true' : 'false';
    button.disabled = disabled || isSetupRunning();
    button.addEventListener('click', async () => {
      const wasFocused = document.activeElement === button;
      let canceled = false;
      button.disabled = true;
      try {
        if ((await action()) === false) {
          canceled = true;
          return;
        }
        // A status read that started before the action may still report the old state.
        aiAddonStatusRefreshPromise = null;
        await refreshAiAddonSettings();
        await refreshChatEligibility();
      }
      catch (error) { reportAiAddonFailure('summary', operation, error, model.modelName); aiAddonStatusRefreshPromise = null; await refreshAiAddonSettings(); }
      finally {
        button.disabled = (button.dataset?.baseDisabled === 'true') || isSetupRunning();
        if (canceled && wasFocused && button.isConnected && typeof button.focus === 'function') {
          button.focus();
        }
      }
    });
    actions.appendChild(button);
  };
  const resolveLibraryModelName = (id) => (
    library?.models?.find((item) => item.modelId === id)?.modelName || id || 'A local model'
  );
  const savedBytes = getSavedSummaryBytes(model);
  const confirmSetup = async () => {
    // A download that was paused was agreed to before.
    if (!savedBytes && !window.confirm(summaryDownloadConfirmation(model, library))) return false;
    const runtimeOnlyRepair = isSummaryRuntimeOnlyRepair(model, isStoreBuild)
      || isRetiredSummaryRuntimeRepairOffered(model, isStoreBuild);
    let unloadLoadedModel = false;
    if (chatState.modelState?.status === 'loaded' && chatState.modelState.modelId !== model.modelId) {
      const loadedModelName = chatState.modelState.modelName || resolveLibraryModelName(chatState.modelState.modelId);
      const confirmed = await confirmUnloadSummaryModel({
        loadedModelName,
        targetModelName: model.modelName,
      });
      if (!confirmed) return false;
      unloadLoadedModel = true;
    }
    const runSetup = async (shouldUnload) => {
      if (typeof beginDownloadsIndicatorAttempt === 'function') {
        beginDownloadsIndicatorAttempt('summary', model.modelId);
      }
      setAiAddonProgressState('summary', { active: true, terminal: false, error: false, cancelling: false, modelId: model.modelId, percent: 0, message: 'Preparing setup…' });
      try {
        requireAiAddonSetupSuccess('summary', await window.electronAPI.setupSummaryModel({
          modelId: model.modelId,
          ...(runtimeOnlyRepair ? { runtimeOnlyRepair: true } : {}),
          ...(shouldUnload ? { unloadLoadedModel: true } : {}),
        }), model.modelId);
        if (aiAddonDownloadState.summary.active && !aiAddonDownloadState.summary.terminal) {
          setAiAddonProgressState('summary', { terminal: true, cancelling: false });
          hideAiAddonProgressSoon('summary', 2500);
        }
      } catch (error) {
        const loadedConflict = !shouldUnload ? parseSummaryModelLoadedInMemoryError(error) : null;
        if (loadedConflict) {
          setAiAddonProgressState('summary', { active: false, terminal: false, cancelling: false, modelId: null, message: '' });
          if (typeof clearDownloadsIndicatorEntry === 'function') {
            clearDownloadsIndicatorEntry('summary');
          }
          const loadedModelName = loadedConflict.loadedModelName
            || (loadedConflict.loadedModelId ? resolveLibraryModelName(loadedConflict.loadedModelId) : null)
            || chatState.modelState?.modelName
            || 'A local model';
          const confirmed = await confirmUnloadSummaryModel({
            loadedModelName,
            targetModelName: model.modelName,
          });
          if (!confirmed) return false;
          return runSetup(true);
        }
        const wasCancelled = isSetupCancelError(error);
        const message = getIpcErrorMessage(error, wasCancelled ? 'Summaries & Chat setup was canceled.' : 'Setup failed.');
        if (wasCancelled) {
          if (typeof clearDownloadsIndicatorEntry === 'function') {
            clearDownloadsIndicatorEntry('summary');
          }
        } else if (typeof ensureDownloadsIndicatorError === 'function') {
          ensureDownloadsIndicatorError('summary', message, model.modelId);
        }
        setAiAddonProgressState('summary', {
          active: true,
          terminal: true,
          error: !wasCancelled,
          cancelling: false,
          percent: wasCancelled ? 0 : Math.max(aiAddonDownloadState.summary.percent || 0, 100),
          modelId: model.modelId,
          ...(wasCancelled ? { message } : describeAiAddonFailure('summary', 'setup', error, model.modelName)),
        });
        if (wasCancelled) {
          hideAiAddonProgressSoon('summary', 5000);
        }
        // A failure stays on the card, with its details, until the next try.
      }
      return true;
    };
    return runSetup(unloadLoadedModel);
  };
  const runWithUnloadPrompt = async ({ requireOtherModel, invoke }) => {
    let unloadLoadedModel = false;
    if (chatState.modelState?.status === 'loaded' && (!requireOtherModel || chatState.modelState.modelId !== model.modelId)) {
      const loadedModelName = chatState.modelState.modelName || resolveLibraryModelName(chatState.modelState.modelId);
      const confirmed = await confirmUnloadSummaryModel({
        loadedModelName,
        targetModelName: model.modelName,
      });
      if (!confirmed) return false;
      unloadLoadedModel = true;
    }
    try {
      await invoke(unloadLoadedModel);
      return true;
    } catch (error) {
      const loadedConflict = !unloadLoadedModel ? parseSummaryModelLoadedInMemoryError(error) : null;
      if (!loadedConflict) throw error;
      const loadedModelName = loadedConflict.loadedModelName
        || (loadedConflict.loadedModelId ? resolveLibraryModelName(loadedConflict.loadedModelId) : null)
        || chatState.modelState?.modelName
        || 'A local model';
      const confirmed = await confirmUnloadSummaryModel({
        loadedModelName,
        targetModelName: model.modelName,
      });
      if (!confirmed) return false;
      await invoke(true);
      return true;
    }
  };
  const storageBlocked = model.storageFit?.blocked === true || (!model.storageFit && library.availableBytes != null && model.peakFreeBytes != null && model.peakFreeBytes > library.availableBytes);
  const setupBlocked = fitBlocked || storageBlocked;
  const repairBlocked = repairFitBlocked || storageBlocked;
  // A retired model is never downloaded again: without its files it can only be removed.
  if (!installed && !isRestricted && !model.retired) {
    const retryLabel = model.status === 'error' ? 'Retry download' : 'Download';
    addAction(savedBytes ? 'Resume' : retryLabel, confirmSetup, setupBlocked, setupBlocked ? 'secondary' : 'primary');
    if (savedBytes) {
      addAction('Remove', async () => {
        if (!window.confirm(`Remove the saved part of ${model.modelName}? The next download starts from the beginning. Saved summaries and chats stay available.`)) return false;
        await removeSummaryModelHere(model.modelId, usableSummaryModels(library).find((item) => item.modelId !== model.modelId)?.modelId || null);
        return true;
      }, false, 'danger', 'remove');
    }
  } else if (installed || model.retired) {
    if (!removalIncomplete && installed) {
      if (model.modelId !== library.defaultModelId) {
        const canSetAsDefault = usableSummaryModels(library).includes(model)
          || (model.installed && model.setupComplete && model.status === 'ready' && blockedOnlyByLoadedModel);
        addAction('Use as main model', () => runWithUnloadPrompt({
          requireOtherModel: false,
          invoke: (unloadLoadedModel) => window.electronAPI.setDefaultSummaryModel({
            modelId: model.modelId,
            ...(unloadLoadedModel ? { unloadLoadedModel: true } : {}),
          }),
        }), !canSetAsDefault, 'secondary');
      }
      addAction('Check setup', () => runWithUnloadPrompt({
        requireOtherModel: true,
        invoke: async (unloadLoadedModel) => {
          try {
            await window.electronAPI.validateSummaryModel({
              modelId: model.modelId,
              ...(unloadLoadedModel ? { unloadLoadedModel: true } : {}),
            });
            if (aiAddonDownloadState.summary.active && !aiAddonDownloadState.summary.terminal) {
              setAiAddonProgressState('summary', { terminal: true, cancelling: false });
              hideAiAddonProgressSoon('summary', 2500);
            }
          } catch (error) {
            if (!unloadLoadedModel && parseSummaryModelLoadedInMemoryError(error)) {
              throw error;
            }
            if (aiAddonDownloadState.summary.active) {
              if (isSetupCancelError(error)) {
                setAiAddonProgressState('summary', {
                  active: true, terminal: true, cancelling: false, percent: 0, modelId: model.modelId, message: 'Setup check canceled.',
                });
                hideAiAddonProgressSoon('summary', 5000);
                return;
              }
              // Nothing was set up, so the card goes back to the state of the model. A message says why.
              setAiAddonProgressState('summary', { active: false, terminal: true, cancelling: false, message: '' });
            }
            throw error;
          }
        },
      }), false, 'secondary', 'validate');
      if (model.retired
        ? isRetiredSummaryRuntimeRepairOffered(model, isStoreBuild)
        : ((!model.setupComplete && model.status === 'error') || outdatedRuntimeRepair)) {
        addAction('Repair', confirmSetup, repairBlocked, repairBlocked ? 'secondary' : 'primary');
      }
    }
    if ((chatState.modelState.status === 'loaded' && chatState.modelState.modelId === model.modelId)
      || (chatState.modelState.status === 'release_error' && releaseModelId === model.modelId)) {
      addAction('Free memory', unloadSummaryModelFromUi, false, 'secondary', 'unload');
    }
    addAction(removalIncomplete ? 'Retry removal' : 'Remove model', async () => {
      const others = usableSummaryModels(library)
        .filter((item) => item.modelId !== model.modelId)
        .sort((a, b) => (b.modelId === model.replacedByModelId ? 1 : 0) - (a.modelId === model.replacedByModelId ? 1 : 0));
      let replacementModelId = null;
      if (model.modelId === library.defaultModelId && others.length > 1) {
        replacementModelId = await chooseSummaryReplacement(model, others);
        if (!replacementModelId) return false;
      } else {
        replacementModelId = others[0]?.modelId || null;
        const replacement = model.modelId !== library.defaultModelId ? ''
          : others.length ? `, and ${others[0].modelName} becomes your main model` : ', and no main model will be set';
        if (!window.confirm(`Remove ${model.modelName} and free about ${formatBytes(model.reclaimableBytes || 0)}? Saved summaries and chats stay available${replacement}.`)) return false;
      }
      await removeSummaryModelHere(model.modelId, replacementModelId);
      return true;
    }, false, 'danger', 'remove');
  }
  return actions;
}

function appendSummaryModelDetails(card, model, { isRestricted, cardFacts, capabilitiesText, deviceDetailsEl, downloadDetails, disclosureState }) {
  // The line of a model that needs more memory has no room for the language label.
  const descParts = [cardFacts.description, ...cardFacts.noteDetails, isRestricted && capabilitiesText].filter(Boolean);
  const hasMakerLink = Boolean(capabilitiesText && model.makerUrl);
  const hasDetailsContent = Boolean(descParts.length || hasMakerLink || deviceDetailsEl || downloadDetails.length);
  if (hasDetailsContent && (!isRestricted || deviceDetailsEl)) {
    const details = document.createElement('details');
    details.className = 'summary-library-details';
    details.open = disclosureState.openDetailsIds.has(model.modelId);
    details.addEventListener('toggle', () => {
      if (details.open) disclosureState.openDetailsIds.add(model.modelId);
      else disclosureState.openDetailsIds.delete(model.modelId);
    });
    const summary = document.createElement('summary');
    summary.className = 'summary-library-details-summary';
    const chevron = createDisclosureChevron();
    if (chevron) summary.appendChild(chevron);
    const summaryText = document.createElement('span');
    summaryText.textContent = 'Details';
    summary.setAttribute('aria-label', `Details, ${model.modelName}`);
    summary.appendChild(summaryText);
    details.appendChild(summary);
    const detailsBody = document.createElement('div');
    detailsBody.className = 'summary-library-details-body';
    for (const part of descParts) {
      const descP = document.createElement('p');
      descP.className = 'setting-description summary-library-model-desc';
      descP.textContent = part;
      detailsBody.appendChild(descP);
    }
    if (hasMakerLink) {
      const source = document.createElement('p');
      source.className = 'setting-description';
      source.textContent = 'Language info is from the model’s maker. ';
      const link = document.createElement('a');
      link.href = model.makerUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Model card';
      source.appendChild(link);
      detailsBody.appendChild(source);
    }
    downloadDetails.forEach((node) => detailsBody.appendChild(node));
    if (deviceDetailsEl) {
      detailsBody.appendChild(deviceDetailsEl);
    }
    details.appendChild(detailsBody);
    card.appendChild(details);
  }
}

function renderModelCard(model, sectionKey, parentEl, cardContext) {
  const { library, progress, disclosureState } = cardContext;
  const installed = sectionKey === 'installed';
  const isRestricted = sectionKey === 'restricted';
  const isAvailableRow = sectionKey === 'available';
  const card = document.createElement('div');
  const isDefault = model.modelId === library.defaultModelId;
  const isLoadedInMemory = chatState.modelState.modelId === model.modelId && chatState.modelState.status === 'loaded';
  const blockedOnlyByLoadedModel = isSummaryModelBlockedOnlyByLoadedModel(model);
  const fitBlocked = model.fit?.blocked === true && !blockedOnlyByLoadedModel;
  const isUnavailable = !installed && fitBlocked;
  card.className = `summary-library-model${isDefault ? ' is-default' : ''}${isUnavailable ? ' is-unavailable' : ''}${isAvailableRow ? ' is-available-row' : ''}${isRestricted ? ' is-restricted-row' : ''}`;
  if (card.dataset) {
    card.dataset.modelId = model.modelId;
    card.dataset.librarySection = sectionKey;
  }

  const removalIncomplete = Boolean(model.removalPending || /removal is incomplete/i.test(model.error || ''));
  const activeModel = Boolean(progress.active && progress.modelId === model.modelId);
  const stateBadgeInfo = typeof formatSummaryModelStateBadge === 'function'
    ? formatSummaryModelStateBadge(model, { activeModel, progress, removalIncomplete, installed })
    : { text: activeModel ? (progress.cancelling ? 'Stopping…' : (progress.message || 'Preparing setup…')) : removalIncomplete ? 'Removal incomplete' : model.status === 'ready' ? 'Ready' : model.status === 'error' ? 'Needs attention' : 'Available', tone: '' };

  const mainWrap = isAvailableRow ? document.createElement('div') : card;
  if (isAvailableRow) mainWrap.className = 'summary-library-row-main';

  const retiredNotice = getRetiredSummaryModelNotice(model);
  mainWrap.appendChild(createSummaryModelHeader(model, {
    isRestricted, isDefault, isLoadedInMemory, stateBadgeInfo, retiredNotice,
  }));

  const chosen = typeof loadSettings === 'function' ? loadSettings().recordingLanguages : [];
  const cardFacts = window.aiAddonUiHelpers.describeSummaryModelCard(model, chosen);
  if (cardFacts.reason) {
    const reason = document.createElement('p');
    reason.className = 'setting-description summary-library-model-reason';
    reason.textContent = cardFacts.reason;
    mainWrap.appendChild(reason);
  }

  const capabilitiesText = window.summaryLanguageHelpers.describeSummaryModelLanguages(model)?.text;
  const storageLine = createSummaryModelStorageLine(model, { installed, isRestricted, removalIncomplete, capabilitiesText });
  mainWrap.appendChild(storageLine);

  if (isAvailableRow) {
    card.appendChild(mainWrap);
  }

  const checked = summaryDeviceCheckSnapshot?.get(model.modelId);
  const activeStorageFit = checked ? (model.storageFit || checked.storageFit) : null;
  const deviceDetailsEl = checked ? createSummaryDeviceCheckLine(model, checked, activeStorageFit) : null;

  // Actionable warnings, failed checks, progress, and repair guidance stay outside Details.
  const showFitNote = appendSummaryModelProblems(card, model, { installed, isRestricted, removalIncomplete, checked, activeStorageFit, setupFailed: Boolean(activeModel && progress.error) });
  const { isStoreBuild, outdatedRuntimeRepair, repairFitBlocked, repairBlockedReason } = resolveSummaryModelRepair(model, { blockedOnlyByLoadedModel, fitBlocked });
  appendSummaryModelRepairNote(card, model, { installed, removalIncomplete, showFitNote, outdatedRuntimeRepair, repairBlockedReason });
  if (retiredNotice?.replacement) {
    const replacementP = document.createElement('p');
    replacementP.className = 'setting-description summary-library-model-replacement';
    replacementP.textContent = retiredNotice.replacement;
    card.appendChild(replacementP);
  }
  if (!installed && !isRestricted && !model.storageFit && library.availableBytes != null && model.peakFreeBytes != null && model.peakFreeBytes > library.availableBytes) {
    const warning = document.createElement('p');
    warning.className = 'setting-description summary-library-card-error';
    warning.textContent = `Free ${window.formatters.formatBytesRoundedUp(model.peakFreeBytes - library.availableBytes)} to download this model. Remove an installed model above to make room.`;
    card.appendChild(warning);
  }
  const savedBytes = installed ? 0 : getSavedSummaryBytes(model);
  if (activeModel) {
    card.appendChild(createSummaryCardProgressBox(progress, model.modelName));
  } else if (savedBytes > 0) {
    const savedP = document.createElement('p');
    savedP.className = 'setting-description summary-library-model-saved';
    savedP.textContent = window.formatters.describeSavedPart(savedBytes, model.downloadFacts.totalBytes);
    mainWrap.appendChild(savedP);
  }

  const actions = createSummaryModelActions(model, {
    installed, isRestricted, activeModel, removalIncomplete, blockedOnlyByLoadedModel, fitBlocked, isStoreBuild, outdatedRuntimeRepair, repairFitBlocked,
  }, cardContext);
  const downloadDetails = syncSummaryDownloadFacts(mainWrap, actions, model, { after: storageLine, downloading: activeModel });
  if (actions.children.length > 0) {
    card.appendChild(actions);
  }

  appendSummaryModelDetails(card, model, { isRestricted, cardFacts, capabilitiesText, deviceDetailsEl, downloadDetails, disclosureState });

  parentEl.appendChild(card);
}

function chooseSummaryReplacement(model, choices) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const overlay = document.createElement('div'); overlay.className = 'modal-overlay';
    const dialog = document.createElement('div'); dialog.className = 'modal-content';
    dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-labelledby', 'summary-replacement-title');
    const header = document.createElement('div'); header.className = 'modal-header';
    const heading = document.createElement('h2'); heading.id = 'summary-replacement-title'; heading.textContent = 'Remove model';
    header.appendChild(heading);
    const body = document.createElement('div'); body.className = 'modal-body';
    const text = document.createElement('p'); text.className = 'setting-description';
    text.textContent = `Remove ${model.modelName} and free about ${formatBytes(model.reclaimableBytes || 0)}? Saved summaries and chats stay available; choose a new main model.`;
    const field = document.createElement('div'); field.className = 'ai-addon-field';
    const label = document.createElement('label'); label.htmlFor = 'summary-replacement-select'; label.textContent = 'New main model';
    const select = document.createElement('select'); select.id = 'summary-replacement-select'; select.className = 'device-select';
    for (const choice of choices) select.add(new Option(choice.modelName, choice.modelId));
    field.append(label, select);
    body.append(text, field);
    const actions = document.createElement('div'); actions.className = 'modal-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn btn-secondary'; cancel.textContent = 'Cancel';
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'btn btn-danger'; remove.textContent = 'Remove model';
    actions.append(cancel, remove);
    const finish = (value) => { overlay.remove(); if (previousFocus?.isConnected) previousFocus.focus(); resolve(value); };
    cancel.onclick = () => finish(null); remove.onclick = () => finish(select.value);
    overlay.onkeydown = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); finish(null); return; }
      if (event.key !== 'Tab') return;
      const controls = [select, cancel, remove];
      const index = controls.indexOf(document.activeElement);
      if ((event.shiftKey && index <= 0) || (!event.shiftKey && index === controls.length - 1)) {
        event.preventDefault(); controls[event.shiftKey ? controls.length - 1 : 0].focus();
      }
    };
    dialog.append(header, body, actions); overlay.appendChild(dialog); document.body.appendChild(overlay); select.focus();
  });
}
