// Setting up the models that languages need: one after the other, and the offer of a model that is missing.

/** The status of TinyASR as main gave it, or null before the first answer. */
let tinyAsrEngineStatus = null;
/** Models of TinyASR that this window sets up now, also while they wait: model id -> 'install' or 'repair'. */
const tinyAsrOperations = new Map();
/** What failed last for a model, until it is set up or removed again: model id -> `{ operation, failure }`. */
const modelSetupFailures = new Map();
/** Models whose set-up was stopped in this window: their saved part reads "Paused" and not as saved from before. */
const pausedModelSetups = new Set();
/** Models of TinyASR that are being removed now. */
const tinyAsrRemovals = new Set();

async function refreshTinyAsrEngineStatus() {
  refreshTinyAsrEngineStatus._epoch = (refreshTinyAsrEngineStatus._epoch || 0) + 1;
  const epoch = refreshTinyAsrEngineStatus._epoch;
  let status = null;
  try {
    status = await window.electronAPI.getTranscriptionEngineStatus({ engine: ENGINE_TINYASR, includeStorage: false });
  } catch (error) {
    console.warn('Could not read the status of TinyASR:', error);
  }
  if (epoch !== refreshTinyAsrEngineStatus._epoch) return tinyAsrEngineStatus;
  tinyAsrEngineStatus = Array.isArray(status?.models) ? status : { engine: ENGINE_TINYASR, status: 'unknown', models: [] };
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
  if (typeof refreshAudioImportDialogIfOpen === 'function') refreshAudioImportDialogIfOpen();
  return tinyAsrEngineStatus;
}

const SETUP_BLOCKED_MESSAGE = 'Another model is being set up or removed. Try again when it has finished.';

/** The code of a failure, and the numbers when the space on the device was too small. */
function readFailureNumbers(error) {
  return Object.fromEntries(['code', 'requiredBytes', 'availableBytes'].filter((key) => error?.[key]).map((key) => [key, error[key]]));
}

/** Runs one set-up and answers `{ state: 'done' | 'failed' | 'cancelled', message, details }`. */
async function setUpLanguageModel({ engine, modelId, operation = 'install' }) {
  if (engine === ENGINE_PARAKEET || engine === ENGINE_QWEN3_ASR) {
    const isParakeet = engine === ENGINE_PARAKEET;
    const state = isParakeet
      ? await setupParakeetEngine(operation, { skipConfirm: true })
      : await setupQwen3AsrModel(modelId, { repair: operation === 'repair' });
    if (state === 'blocked') return { state: 'failed', message: SETUP_BLOCKED_MESSAGE, details: '' };
    const error = isParakeet ? parakeetEngineOperationError : qwenEngineOperationError;
    const { message, details } = window.errorMessageHelpers.shownError(error);
    return { state, message, details, ...readFailureNumbers(error) };
  }
  ensureParakeetSetupProgressListener();
  let failure = null;
  try {
    const result = await window.electronAPI.setupTranscriptionEngine({ engine, modelId, operation });
    if (result?.ok === false) failure = result;
  } catch (error) {
    failure = error;
  }
  await refreshTinyAsrEngineStatus();
  if (!failure) return { state: 'done', message: '', details: '' };
  const { isCancelled, code, message, details } = window.transcriptionErrorHelpers.describeEngineError(failure, { engine, action: operation });
  return { state: isCancelled ? 'cancelled' : 'failed', message, details, ...readFailureNumbers({ ...failure, code }) };
}

async function cancelLanguageModelSetup({ engine }) {
  if (engine === ENGINE_PARAKEET) await cancelParakeetSetup();
  else if (engine === ENGINE_QWEN3_ASR) await cancelQwen3AsrSetup();
  else await window.electronAPI.cancelTranscriptionEngineSetup({ engine });
}

/**
 * Sets up models one after the other, because main runs one set-up at a time. A failure or a cancel does not stop the
 * rest. An item is `{ engine, modelId, operation }`; `onChange(item, result)` gets its state: 'waiting', 'running',
 * then the one of `setUp`. `add` resolves with that last result, and joins a set-up of the same model.
 */
function createModelSetupRunner({ setUp, cancel, onChange = () => {} }) {
  const items = new Map();
  let tail = Promise.resolve();
  const CANCELLED = Object.freeze({ state: 'cancelled', message: '', details: '' });

  async function run(entry) {
    const { item } = entry;
    // It was taken out of the list while it waited.
    if (items.get(item.modelId) !== entry) return;
    entry.state = 'running';
    onChange(item, { state: 'running' });
    let result;
    try {
      result = await setUp(item);
    } catch (error) {
      result = { state: 'failed', message: '', details: window.errorMessageHelpers.rawErrorText(error) };
    }
    items.delete(item.modelId);
    onChange(item, result);
    entry.settle(result);
  }

  function add(item) {
    const known = items.get(item.modelId);
    if (known) return known.promise;
    const entry = { item, state: 'waiting' };
    entry.promise = new Promise((resolve) => { entry.settle = resolve; });
    items.set(item.modelId, entry);
    tail = tail.then(() => run(entry));
    onChange(item, { state: 'waiting' });
    return entry.promise;
  }

  return {
    add,
    /** Stops a running set-up, or takes a waiting one out of the list. */
    async cancel(modelId) {
      const entry = items.get(modelId);
      if (!entry) return;
      if (entry.state === 'running') {
        await cancel(entry.item);
        return;
      }
      items.delete(modelId);
      onChange(entry.item, CANCELLED);
      entry.settle(CANCELLED);
    },
    list: () => [...items.values()].map(({ item, state }) => ({ ...item, state })),
  };
}

const modelSetupRunner = createModelSetupRunner({
  setUp: setUpLanguageModel,
  cancel: cancelLanguageModelSetup,
  onChange({ engine, modelId, operation }, { state, ...failure }) {
    if (state === 'cancelled') pausedModelSetups.add(modelId);
    else pausedModelSetups.delete(modelId);
    if (state === 'failed') modelSetupFailures.set(modelId, { operation, failure });
    else if (state !== 'cancelled') modelSetupFailures.delete(modelId);
    if (engine === ENGINE_TINYASR) {
      if (state === 'waiting' || state === 'running') tinyAsrOperations.set(modelId, operation);
      else tinyAsrOperations.delete(modelId);
    }
    updateHomeAiAddonCTA(aiAddonStatusSnapshot);
    renderLanguagePage();
    if (typeof renderOnboardingWizardIfOpen === 'function') renderOnboardingWizardIfOpen();
    if (typeof refreshAudioImportDialogIfOpen === 'function') refreshAudioImportDialogIfOpen();
  },
});

/** Stops the set-up of a model, also one that this window did not start. */
async function cancelModelSetup(modelId) {
  if (modelSetupRunner.list().some((item) => item.modelId === modelId)) await modelSetupRunner.cancel(modelId);
  else await cancelLanguageModelSetup({ engine: window.languageModelHelpers.getModelEngine(modelId) });
}

/** Forgets what failed for a model, so that its row shows its state again. */
function clearModelSetupFailure(modelId) {
  modelSetupFailures.delete(modelId);
  const engine = window.languageModelHelpers.getModelEngine(modelId);
  if (engine === ENGINE_PARAKEET) parakeetEngineOperationError = '';
  else if (engine === ENGINE_QWEN3_ASR && qwenEngineOperationErrorModelId === modelId) qwenEngineOperationError = '';
}

async function removeTinyAsrModel(modelId) {
  tinyAsrRemovals.add(modelId);
  renderLanguagePage();
  if (typeof refreshAudioImportDialogIfOpen === 'function') refreshAudioImportDialogIfOpen();
  let failure = null;
  try {
    const result = await window.electronAPI.removeTranscriptionEngine({ engine: ENGINE_TINYASR, modelId });
    if (result?.ok === false) failure = result;
  } catch (error) {
    failure = error;
  }
  tinyAsrRemovals.delete(modelId);
  await refreshTinyAsrEngineStatus();
  if (!failure) return { ok: true, message: '', details: '' };
  const { message, details } = window.transcriptionErrorHelpers.describeEngineError(failure, { engine: ENGINE_TINYASR, action: 'remove' });
  return { ok: false, message, details };
}

/** Removes a model from this computer: `{ ok, message, details }`. Main refuses while a job uses it. */
async function removeLanguageModel(modelId) {
  const engine = window.languageModelHelpers.getModelEngine(modelId);
  let result;
  if (engine === ENGINE_PARAKEET) result = await removeParakeetEngine();
  else if (engine === ENGINE_QWEN3_ASR) result = await removeQwen3AsrModel(modelId);
  else result = await removeTinyAsrModel(modelId);
  if (result === 'blocked') return { ok: false, message: SETUP_BLOCKED_MESSAGE, details: '' };
  if (result.ok) {
    forgetStartedDownload(getStartedDownloadKey(engine, modelId));
    modelSetupFailures.delete(modelId);
    // The note that an update left about an old model. Kept, it would offer a later download of the same model for removal.
    const left = window.modelUpdateHelpers.readRemovals(loadSettings());
    if (left.includes(modelId)) saveSettings({ modelUpdateRemovals: left.filter((id) => id !== modelId) });
  }
  return result;
}

/** The set-up or removal that runs for a model now, as describeModelRow reads it, or null. */
function readRunningModelSetup(engine, modelId) {
  const running = (operation, progress, cancelRequested) => (operation === 'remove'
    ? { state: 'removing', operation }
    : { state: 'running', operation, progress: operation === 'validate' ? { phase: 'validating', ...progress } : progress, cancelRequested });
  if (engine === ENGINE_PARAKEET) {
    const { operation, progress, cancelRequested } = getParakeetSetupActivity();
    return operation ? running(operation, progress, cancelRequested) : null;
  }
  if (engine === ENGINE_TINYASR && tinyAsrRemovals.has(modelId)) return running('remove');
  if (engine === ENGINE_QWEN3_ASR) {
    return qwenEngineOperation && qwenEngineOperationModelId === modelId
      ? running(qwenEngineOperation, qwenSetupProgress, qwenSetupCancelRequested)
      : null;
  }
  const entry = downloadsIndicatorState.entries[`tinyasr:${modelId}`];
  return ['active', 'cancelling'].includes(entry?.status) ? running(entry.operation, entry, entry.status === 'cancelling') : null;
}

/** What failed for a model and was not tried again. A failed check of the status is no failure of the model. */
function readModelSetupFailure(engine, modelId, status) {
  const known = modelSetupFailures.get(modelId);
  if (known) return known;
  const error = engine === ENGINE_PARAKEET ? parakeetEngineOperationError
    : (engine === ENGINE_QWEN3_ASR && qwenEngineOperationErrorModelId === modelId ? qwenEngineOperationError : '');
  return error && status?.status !== 'unknown' ? { operation: 'install', failure: error } : null;
}

/** The row of a model as this window knows it now: see languageModelRowHelpers.describeModelRow. */
function getModelRow(modelId) {
  const engine = window.languageModelHelpers.getModelEngine(modelId);
  const status = { [ENGINE_PARAKEET]: parakeetEngineStatus, [ENGINE_QWEN3_ASR]: qwenEngineStatus }[engine] ?? (engine === ENGINE_TINYASR ? tinyAsrEngineStatus : null);
  const describe = (setup) => window.languageModelRowHelpers.describeModelRow({
    modelId, status, setup, isStarted: isDownloadStarted(getStartedDownloadKey(engine, modelId)), wasPaused: pausedModelSetups.has(modelId),
  });
  const waiting = modelSetupRunner.list().find((item) => item.modelId === modelId);
  if (waiting?.state === 'waiting') return describe({ state: 'waiting', operation: waiting.operation });
  const running = readRunningModelSetup(engine, modelId) || (waiting ? { state: 'running', operation: waiting.operation } : null);
  if (running) return describe(running);
  const failed = readModelSetupFailure(engine, modelId, status);
  const view = describe(failed ? { state: 'failed', ...failed } : null);
  // A check that did not answer has its own text in Details.
  if (view.state === 'unknown') {
    const error = engine === ENGINE_QWEN3_ASR ? qwenEngineOperationError : parakeetEngineOperationError;
    return { ...view, details: window.errorMessageHelpers.shownError(error).details };
  }
  // It was set up another way meanwhile.
  return failed?.operation === 'install' && view.ready ? describe(null) : view;
}

/** The question before a download of a model of TinyASR or Qwen3-ASR. It names the size and the source. */
function getModelConsentMessage(model, operation) {
  const view = window.downloadFactsHelpers.describeDownloadFacts(model.downloadFacts);
  const isRepair = operation === 'repair';
  return [
    `${isRepair ? 'Repair' : 'Download'} ${model.displayName}${isRepair ? '' : ' to this computer'}?`,
    '',
    view.total.text,
    ...view.sources,
    ...(model.requiredFreeBytes ? [`Free disk space needed: ${window.formatters.formatBytesRoundedUp(model.requiredFreeBytes)}`] : []),
    'Audio stays on this computer.',
    'You can pause at any time and resume later. Saved recordings are kept.',
  ].join('\n');
}

/** The models whose offer still waits for the state of their engine. */
const speechOffersReading = new Set();

/** The status of the engine of a model as this window has it, or null before the first answer. */
function readEngineStatusOf(engine) {
  if (engine === ENGINE_PARAKEET) return parakeetEngineStatus;
  return engine === ENGINE_QWEN3_ASR ? qwenEngineStatus : tinyAsrEngineStatus;
}

/**
 * What an offer to set up a model says: its state as every card has it, what a press does, and what is fetched.
 * `sizeText` is '' while the size is not known.
 */
function getSpeechSetupOffer(modelId) {
  const engine = window.languageModelHelpers.getModelEngine(modelId);
  const row = getModelRow(modelId);
  const status = readEngineStatusOf(engine);
  const own = engine === ENGINE_PARAKEET ? status : status?.models?.find((entry) => entry?.id === modelId);
  const operation = row.actions.find((item) => item.id === 'download' || item.id === 'repair')?.id === 'repair' ? 'repair' : 'install';
  // A model that works fetches only what its Repair needs.
  const repairFacts = operation === 'repair' ? own?.repairFacts : null;
  const facts = repairFacts || own?.downloadFacts || null;
  return {
    modelId,
    engine,
    operation,
    facts,
    row,
    state: row.state,
    text: row.text,
    canResume: row.actions.some((item) => item.label === 'Resume'),
    isPaused: row.isPaused,
    sizeText: window.downloadFactsHelpers.formatDownloadSize(facts?.totalBytes) || '',
    requiredBytes: repairFacts ? repairFacts.totalBytes || 0 : row.requiredFreeBytes || facts?.totalBytes || 0,
  };
}

/** The model name, its version and licence, and the text of a failure: behind "Download details". */
function createSpeechSetupDetails(offer) {
  const name = window.languageModelHelpers.getModelName(offer.modelId);
  const details = createLanguageElement('details', 'setup-details');
  const summary = createLanguageElement('summary');
  summary.append(createDisclosureChevron() || '', createLanguageElement('span', '', 'Download details'));
  const body = createLanguageElement('div', 'setup-details-body');
  body.append(...[
    createLanguageElement('p', '', `Model: ${name}`),
    createErrorDetails(offer.row.details),
    ...buildDownloadDetailNodes(offer.facts, { name }),
  ].filter(Boolean));
  details.append(summary, body);
  return details;
}

/** The small window before a download: what it is for, the size, the source and the free space. True for yes. */
async function askSpeechSetup(offer, language) {
  const space = await window.electronAPI.getFreeDiskSpace().catch(() => null);
  const available = space?.availableBytes;
  const view = window.downloadFactsHelpers.describeDownloadFacts(offer.facts);
  const { formatBytes, formatBytesRoundedUp } = window.formatters;
  const needed = offer.requiredBytes;
  const isShort = available >= 0 && needed > available;
  const repair = offer.operation === 'repair';
  const spaceLine = [
    needed ? `${formatBytesRoundedUp(needed)} needed` : '',
    available >= 0 ? `${formatBytes(available)} free` : '',
  ].filter(Boolean).join(' · ');
  const answer = await showQuestionDialog({
    title: `${repair ? 'Repair' : 'Set up'} ${language || 'transcription'}?`,
    message: [
      'Audio stays on this computer.',
      view.total.label,
      ...view.sources.map((source) => `Source: ${source}`),
      isShort ? `Not enough free space on this computer. ${spaceLine}. Free up space, then try again.` : spaceLine && `Disk space: ${spaceLine}`,
      'You can pause at any time and resume later. Saved recordings are kept.',
    ].filter(Boolean),
    body: createSpeechSetupDetails(offer),
    cancelId: 'cancel',
    actions: [
      { id: 'cancel', label: 'Cancel' },
      ...(isShort ? [] : [{ id: 'yes', label: repair ? 'Repair' : 'Download', kind: 'primary' }]),
    ],
  });
  return answer === 'yes';
}

/** Whether the model is being set up or removed now, or waits for it. */
const isModelBusy = (modelId) => ['waiting', 'downloading', 'removing'].includes(getModelRow(modelId).state);

/**
 * Offers a model that a recording needs, and sets it up when the person agrees in a small window. Nothing is fetched
 * without that yes; a stopped download goes on without a second question. It resolves when the set-up has ended, with
 * whether the model is ready. `language` is the name of the language, or '' with Auto-detect. `onStarted` is called
 * once the set-up stands in the queue.
 */
async function offerSpeechSetup(modelId, { language = '', onStarted = () => {} } = {}) {
  const engine = window.languageModelHelpers.getModelEngine(modelId);
  if (isModelBusy(modelId)) {
    openDownloadsPopover();
    return false;
  }
  const status = readEngineStatusOf(engine);
  if (!status || status.status === 'unknown') {
    // A second call meanwhile would put the same question again after the first answer.
    if (speechOffersReading.has(modelId)) return false;
    speechOffersReading.add(modelId);
    try {
      if (engine === ENGINE_PARAKEET) await refreshTranscriptionEngineStatus();
      else if (engine === ENGINE_QWEN3_ASR) await refreshQwen3AsrEngineStatus();
      else await refreshTinyAsrEngineStatus();
    } finally {
      speechOffersReading.delete(modelId);
    }
  }
  const offer = getSpeechSetupOffer(modelId);
  if (offer.row.ready) return true;
  if (offer.state === 'unavailable' || offer.state === 'unknown') {
    showAppToast(offer.text, 'error', undefined, { details: offer.row.details });
    return false;
  }
  if (!offer.canResume && !await askSpeechSetup(offer, language)) return false;
  // It may have started elsewhere while the window was open.
  if (isModelBusy(modelId)) return false;
  const run = modelSetupRunner.add({ engine, modelId, operation: offer.operation });
  onStarted();
  const { state, message, details } = await run;
  if (state === 'done') {
    const news = language ? `${language} is ready to transcribe.` : 'Transcription is ready.';
    addLog(news);
    showAppToast(news, 'success');
  } else if (state === 'failed') {
    addLog([message, details].filter(Boolean).join(' '), 'error');
    // What did not happen is said with the language; the model stands in Details and in Settings.
    const failed = offer.operation === 'repair' ? 'Couldn’t repair' : 'Couldn’t set up';
    const reason = message.replace(/^.*? was not (?:set up|repaired)\.\s*/, '') || 'Try again.';
    showAppToast(`${failed} ${language || 'transcription'}. ${reason}`, 'error', undefined, { details });
  }
  return state === 'done';
}

/**
 * For a Transcribe or Retry whose model is missing or damaged: offers it in the small window and says that nothing was
 * started. A model that cannot be set up here, or whose state is not known, is left to the caller.
 */
function offersRetryModel(retry) {
  const { engine, state } = retry || {};
  // Parakeet and Qwen3-ASR can be at work while their files are repaired, so main answers a Retry then.
  const states = engine === ENGINE_TINYASR ? ['setup', 'repair', 'setting-up'] : ['setup', 'repair'];
  if (!states.includes(state)) return false;
  const modelId = engine === ENGINE_PARAKEET ? window.languageModelHelpers.PARAKEET_MODEL_ID : retry.modelId;
  if (engine !== ENGINE_TINYASR && ['unavailable', 'unknown'].includes(getModelRow(modelId).state)) return false;
  void offerSpeechSetup(modelId, { language: retry.language === 'auto' ? '' : getTranscriptionLanguageLabel(retry.language) });
  return true;
}
