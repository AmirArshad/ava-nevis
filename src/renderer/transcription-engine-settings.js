// The transcription engines: status, set-up, repair and removal. The page that shows them is language-page.js.

let qwenEngineOperationErrorModelId = '';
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

/** Every change of an engine's state draws the languages page and the set-up again. */
function renderTranscriptionEngineSettings() {
  if (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode === null && typeof getCachedDistributionMode === 'function') {
    void getCachedDistributionMode().then(() => {
      if (cachedDistributionMode !== null) renderTranscriptionEngineSettings();
    });
  }
  if (typeof renderLanguagePage === 'function') renderLanguagePage();
  if (typeof syncCudaMigrationActivity === 'function') syncCudaMigrationActivity();
  if (typeof renderOnboardingWizardIfOpen === 'function') renderOnboardingWizardIfOpen();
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
      renderLanguagePage();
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
  renderLanguagePage();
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
  renderLanguagePage();
  if (typeof onboardingWizardOpen !== 'undefined' && onboardingWizardOpen) {
    if (!updateOnboardingQwenProgressInPlace() && typeof renderOnboardingWizard === 'function') {
      renderOnboardingWizard();
    }
  }
  await sendQwen3AsrSetupCancellation();
}

/** Removes one size of Qwen3-ASR: `{ ok, message, details }`, or 'blocked'. The page has asked before. */
async function removeQwen3AsrModel(modelId) {
  if (isQwenActionBlocked()) return 'blocked';
  const normalizedModelId = normalizeQwenModelId(modelId);
  qwenEngineSettingsBusy = true;
  qwenEngineOperation = 'remove';
  qwenEngineOperationModelId = normalizedModelId;
  qwenEngineOperationError = '';
  qwenEngineOperationErrorModelId = '';
  renderTranscriptionEngineSettings();
  let failure = '';
  try {
    const result = await window.electronAPI.removeTranscriptionEngine({ engine: 'qwen3-asr', modelId: normalizedModelId });
    if (result && result.ok === false) {
      failure = describeEngineFailure('qwen3-asr', 'remove', result);
    } else {
      const pinned = downloadsIndicatorState?.entries?.['qwen3-asr'];
      if (pinned?.status === 'error' && pinned.modelId === normalizedModelId) removeGlobalDownloadEntry('qwen3-asr');
      addLog(`Qwen3-ASR ${describeQwen3AsrModel(normalizedModelId).shortLabel} was removed from this device.`);
    }
  } catch (error) {
    failure = describeEngineFailure('qwen3-asr', 'remove', error);
  } finally {
    qwenEngineOperation = null;
    qwenEngineOperationModelId = '';
    await refreshQwen3AsrEngineStatus({ allowWhileBusy: true });
    qwenEngineSettingsBusy = false;
    renderTranscriptionEngineSettings();
    updateHomeAiAddonCTA(aiAddonStatusSnapshot);
  }
  return failure ? { ok: false, ...failure } : { ok: true, message: '', details: '' };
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
    if (typeof renderLanguagePage === 'function') renderLanguagePage();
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

/** Removes Parakeet v3: `{ ok, message, details }`, or 'blocked'. The page has asked before. */
async function removeParakeetEngine() {
  if (isParakeetActionBlocked()) return 'blocked';
  parakeetEngineSettingsBusy = true;
  parakeetEngineOperation = 'remove';
  parakeetEngineOperationError = '';
  renderTranscriptionEngineSettings();
  refreshCurrentMeetingAudioOnlyUI();
  let failure = '';
  try {
    const result = await window.electronAPI.removeTranscriptionEngine(buildParakeetIpcOptions());
    if (result && result.status) parakeetEngineStatus = result;
    if (result && result.ok === false) {
      failure = describeEngineFailure('parakeet', 'remove', result);
    } else {
      clearResolvedDownloadFailures('parakeet');
      addLog('Parakeet v3 was removed. Download the model again in Settings > Transcription to transcribe new recordings.');
    }
  } catch (error) {
    failure = describeEngineFailure('parakeet', 'remove', error);
  } finally {
    parakeetEngineOperation = null;
    await refreshTranscriptionEngineStatus(null, { allowWhileBusy: true });
    parakeetEngineSettingsBusy = false;
    renderTranscriptionEngineSettings();
    updateHomeAiAddonCTA(aiAddonStatusSnapshot);
    refreshCurrentMeetingAudioOnlyUI();
  }
  return failure ? { ok: false, ...failure } : { ok: true, message: '', details: '' };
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
  setupLanguagePage();
  ensureParakeetSetupProgressListener();
}
