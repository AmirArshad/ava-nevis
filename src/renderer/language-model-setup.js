// Setting up the models that languages need: one after the other, and the offer of a model that is missing.

/** The status of TinyASR as main gave it, or null before the first answer. */
let tinyAsrEngineStatus = null;
/** Models of TinyASR that this window sets up now, also while they wait: model id -> 'install' or 'repair'. */
const tinyAsrOperations = new Map();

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
  return tinyAsrEngineStatus;
}

const SETUP_BLOCKED_MESSAGE = 'Another model is being set up or removed. Try again when it has finished.';

/** Runs one set-up and answers `{ state: 'done' | 'failed' | 'cancelled', message, details }`. */
async function setUpLanguageModel({ engine, modelId, operation = 'install' }) {
  if (engine === ENGINE_PARAKEET || engine === ENGINE_QWEN3_ASR) {
    const isParakeet = engine === ENGINE_PARAKEET;
    const state = isParakeet
      ? await setupParakeetEngine(operation, { skipConfirm: true })
      : await setupQwen3AsrModel(modelId, { repair: operation === 'repair' });
    if (state === 'blocked') return { state: 'failed', message: SETUP_BLOCKED_MESSAGE, details: '' };
    const { message, details } = window.errorMessageHelpers.shownError(isParakeet ? parakeetEngineOperationError : qwenEngineOperationError);
    return { state, message, details };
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
  const { isCancelled, message, details } = window.transcriptionErrorHelpers.describeEngineError(failure, { engine, action: operation });
  return { state: isCancelled ? 'cancelled' : 'failed', message, details };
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
  onChange({ engine, modelId, operation }, { state }) {
    if (engine === ENGINE_TINYASR) {
      if (state === 'waiting' || state === 'running') tinyAsrOperations.set(modelId, operation);
      else tinyAsrOperations.delete(modelId);
    }
    updateHomeAiAddonCTA(aiAddonStatusSnapshot);
  },
});

/** The question before a download of TinyASR. It names the size and the source. */
function getTinyAsrConsentMessage(model, operation) {
  const view = window.downloadFactsHelpers.describeDownloadFacts(model.downloadFacts);
  const isRepair = operation === 'repair';
  return [
    `${isRepair ? 'Repair' : 'Download'} ${model.displayName}${isRepair ? '' : ' to this device'}?`,
    '',
    view.total.text,
    ...view.sources,
    ...(model.requiredFreeBytes ? [`Free disk space needed: ${window.formatters.formatBytesRoundedUp(model.requiredFreeBytes)}`] : []),
    'Audio stays on this device.',
    'You can cancel at any time in Downloads. Saved recordings are kept.',
  ].join('\n');
}

/** The models whose offer still waits for the state of TinyASR. */
const tinyAsrOffersReading = new Set();

/**
 * Offers a TinyASR model that a recording needs, and sets it up when the person agrees. It resolves when the set-up
 * has ended, with whether the model is ready. `language` is the name of the language for the news at the end.
 */
async function offerTinyAsrModel(modelId, { language = '' } = {}) {
  if (tinyAsrOperations.has(modelId)) {
    openDownloadsPopover();
    return false;
  }
  if (!tinyAsrEngineStatus || tinyAsrEngineStatus.status === 'unknown') {
    // A second call meanwhile would put the same question again after the first answer.
    if (tinyAsrOffersReading.has(modelId)) return false;
    tinyAsrOffersReading.add(modelId);
    try {
      await refreshTinyAsrEngineStatus();
    } finally {
      tinyAsrOffersReading.delete(modelId);
    }
  }
  const model = tinyAsrEngineStatus.models.find((entry) => entry.id === modelId);
  if (model?.ready) return true;
  if (!model || tinyAsrEngineStatus.supported === false) {
    const { message, details } = window.transcriptionErrorHelpers.describeEngineError(tinyAsrEngineStatus, { engine: ENGINE_TINYASR, action: '' });
    showAppToast(message, 'error', undefined, { details });
    return false;
  }
  const operation = model.needsRepair ? 'repair' : 'install';
  if (tinyAsrOperations.has(modelId) || !confirm(getTinyAsrConsentMessage(model, operation))) return false;
  const { state, message, details } = await modelSetupRunner.add({ engine: ENGINE_TINYASR, modelId, operation });
  if (state === 'done') {
    const news = `${model.displayName} is ready.${language ? ` You can now transcribe ${language}.` : ''}`;
    addLog(news);
    showAppToast(news, 'success');
  } else if (state === 'failed') {
    addLog([message, details].filter(Boolean).join(' '), 'error');
    showAppToast(message || `${model.displayName} could not be set up. Try again.`, 'error', undefined, { details });
  }
  return state === 'done';
}

/** For a Retry whose TinyASR model is missing: offers the model and says that nothing was started. */
function offersRetryModel(retry) {
  if (retry?.engine !== ENGINE_TINYASR || !['setup', 'repair', 'setting-up'].includes(retry.state)) return false;
  void offerTinyAsrModel(retry.modelId, { language: getTranscriptionLanguageLabel(retry.language) });
  return true;
}
