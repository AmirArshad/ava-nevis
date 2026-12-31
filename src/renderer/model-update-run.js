// "Update your models" after an update: reads what needs attention, and does what was ticked, one part after the other.
// Order for a better model: downloaded and checked, then the languages' choice, then the old model goes.
// Every step leaves something that works. The rules and words: modelUpdateHelpers.

const modelUpdate = {
  /** Keys of rows and of old models that a person unticked. */
  unticked: new Set(),
  /** Parakeet v3 for a device that is not the chosen one: adapter ID -> status, or null while it is not read. */
  otherParakeet: null,
  /** What runs or ran last: `{ rows, removals, results, isRunning, stopRequested, kept }`, or null. */
  run: null,
};

/** The row of a model by its status alone: what failed or runs in this window changes nothing about what it needs. */
function getModelUpdateRow(modelId) {
  const engine = window.languageModelHelpers.getModelEngine(modelId);
  const status = { [ENGINE_PARAKEET]: parakeetEngineStatus, [ENGINE_QWEN3_ASR]: qwenEngineStatus }[engine] ?? (engine === ENGINE_TINYASR ? tinyAsrEngineStatus : null);
  return window.languageModelRowHelpers.describeModelRow({ modelId, status });
}

const describeParakeetFor = (device) => (device === 'cuda' ? 'Parakeet v3 for the NVIDIA card' : 'Parakeet v3 for the processor');

/** Keeps what is known of the version in use, for when another one is chosen: it can be repaired or removed meanwhile. */
function rememberParakeetVersion() {
  const { adapterId, status } = parakeetEngineStatus || {};
  if (adapterId && !['checking', 'unknown'].includes(status)) modelUpdate.otherParakeet?.set(adapterId, parakeetEngineStatus);
}

/** Versions of Parakeet v3 that are set up beside the chosen one. An NVIDIA version is only offered where it can run. */
function listOtherParakeetRepairs() {
  return [...(modelUpdate.otherParakeet || new Map()).values()]
    .filter((status) => status?.status === 'repair-required' && status.adapterId !== parakeetEngineStatus?.adapterId
      && (status.device !== 'cuda' || window.onboardingWizardHelpers.isParakeetCudaEligible(getOnboardingHardwareContext())))
    .map((status) => ({
      key: `parakeet:${status.adapterId}`, kind: 'repair', engine: ENGINE_PARAKEET, target: { adapterId: status.adapterId, device: status.device },
      name: describeParakeetFor(status.device), operation: 'repair', canRemove: true,
      reason: `Repair transcription on the ${status.device === 'cuda' ? 'NVIDIA card' : 'processor'}.`,
      sizeBytes: status.downloadFacts?.totalBytes || 0, requiredFreeBytes: status.requiredFreeBytes || 0, facts: status.downloadFacts || null,
    }));
}

/** The repairs of the add-ons. Software that several Summaries & Chat models share is one row. */
function listAddonRepairs() {
  const speakers = aiAddonStatusSnapshot?.features?.diarization;
  const rows = [];
  const add = (row, facts, requiredFreeBytes) => rows.push({
    kind: 'repair', operation: 'repair', canRemove: true, facts: facts || null, sizeBytes: facts?.totalBytes || 0, requiredFreeBytes: requiredFreeBytes || 0, ...row,
  });
  // Without its program only a new install of the app helps.
  if (speakers?.status === 'error' && speakers.cliPresent !== false) {
    add({ key: 'speakers', engine: 'speakers', name: 'Speaker Identification', reason: 'Repair Speaker Identification.' }, speakers.storage?.downloadFacts);
  }
  const models = (summaryLibrary()?.models || []).filter((model) => model.installed && !model.removalPending && !model.retired && model.repairAvailable !== false);
  const outdated = models.filter((model) => isSummaryRuntimeOnlyRepair(model));
  const space = (model) => model.storageFit?.requiredBytes ?? model.peakFreeBytes;
  if (outdated.length) {
    add({
      key: 'summary-runtime', engine: 'summary', runtimeOnly: true, name: 'Summaries & Chat', modelIds: outdated.map((model) => model.modelId),
      reason: `Repair the software that runs ${new Intl.ListFormat('en').format(outdated.map((model) => model.modelName))}.`,
    }, outdated[0].downloadFacts, space(outdated[0]));
  }
  for (const model of models.filter((item) => !outdated.includes(item) && ((!item.setupComplete && item.status === 'error') || (item.runtimeOutdated && !isStoreSummaryModel(item))))) {
    add({ key: `summary:${model.modelId}`, engine: 'summary', name: model.modelName, modelIds: [model.modelId], reason: `Repair ${model.modelName} for summaries and Chat.` }, model.downloadFacts, space(model));
  }
  return rows;
}

function areAddonStatesKnown() {
  return Boolean(aiAddonStatusSnapshot) && !(summaryLibrary()?.models || []).some((model) => model.fit?.status === 'runtime_checking');
}

/** What needs attention now, by the settings and states as they are at this moment. */
function planModelUpdateNow() {
  const facts = (modelId) => getSetupModelFacts(getModelUpdateRow(modelId));
  const installed = [...(qwenEngineStatus?.models || []), ...(tinyAsrEngineStatus?.models || [])]
    .filter((model) => model.installed || model.needsRepair).map((model) => model.id);
  const plan = window.modelUpdateHelpers.planModelUpdate({
    settings: getLanguagePreferences(), context: getLanguageContext(), getRow: getModelUpdateRow, getFacts: facts,
    candidates: [window.languageModelHelpers.PARAKEET_MODEL_ID, ...installed], parts: [...listOtherParakeetRepairs(), ...listAddonRepairs()],
    unticked: modelUpdate.unticked, languageCheck: tinyAsrEngineStatus?.languageCheck,
    hasOtherModel: [...(modelUpdate.otherParakeet || new Map()).values()].some((status) => status?.status === 'ready'),
  });
  const areRead = tinyAsrEngineStatus && modelUpdate.otherParakeet && (qwenEngineStatus || cachedDistributionMode?.isStoreBuild);
  return { ...plan, isChecking: plan.isChecking || !areRead || !areAddonStatesKnown() || !cachedDistributionMode };
}

/**
 * Reads the states that the window lists. Nothing is downloaded or changed. `isFresh` also reads the add-ons and the
 * Parakeet version in use again, which other parts of the page keep up to date.
 */
async function readModelUpdateStates({ isFresh = false } = {}) {
  await Promise.all([
    refreshTinyAsrEngineStatus(),
    parakeetEngineStatus ? null : refreshTranscriptionEngineStatus(),
    refreshQwen3AsrEngineStatus({ includeStorage: false, allowWhileBusy: qwenEngineStatus === null }),
    aiAddonStatusSnapshot && !isFresh ? null : refreshHomeAiAddonPrompt(),
  ]);
  const others = (parakeetEngineStatus?.availableAdapters || []).filter(({ adapterId }) => adapterId !== parakeetEngineStatus.adapterId);
  const read = await Promise.all(others.map(async ({ adapterId, device }) => {
    const status = await window.electronAPI.getTranscriptionEngineStatus({ engine: ENGINE_PARAKEET, adapterId, device, includeStorage: false }).catch(() => null);
    return [adapterId, status && { ...status, adapterId, device }];
  }));
  modelUpdate.otherParakeet = new Map(read);
}

/** Whether anything uses the models now: a recording, a transcription, a summary or an answer. The queue is asked anew. */
async function isModelWorkRunning() {
  const queue = await window.electronAPI.getTranscriptionQueueState().catch(() => null);
  if (queue) applyTranscriptionQueueState(queue);
  return recordingState !== 'idle' || transcriptionQueueState.busyCount > 0 || Boolean(summaryGenerationMeetingId) || chatState.sending === true;
}

const MODEL_IN_USE_MESSAGE = 'A recording, transcription, summary or Chat answer is running. Try again when it has finished.';

/** Repairs an add-on and answers like setUpLanguageModel. */
async function repairUpdateAddon(row) {
  const feature = row.engine === 'speakers' ? 'diarization' : 'summary';
  if (aiAddonDownloadState[feature].active && !aiAddonDownloadState[feature].terminal) return { state: 'failed', message: SETUP_BLOCKED_MESSAGE, details: '' };
  let result = { state: 'failed', message: '', details: '' };
  const attempt = async (modelId) => withAiAddonSetupAction(feature, null, 'Repairing…', `${row.name} repair`, async () => {
    setAiAddonProgressState(feature, { active: true, terminal: false, error: false, cancelling: false, percent: 0, message: 'Preparing repair…', ...(modelId ? { modelId } : {}) });
    try {
      const answer = feature === 'diarization'
        ? await window.electronAPI.setupDiarization({ engine: 'speakrs' })
        : await window.electronAPI.setupSummaryModel({ modelId, ...(row.runtimeOnly ? { runtimeOnlyRepair: true } : {}), unloadLoadedModel: true });
      const status = requireAiAddonSetupSuccess(feature, answer, modelId);
      result = { state: 'done', message: '', details: '' };
      setAiAddonProgressState(feature, { terminal: true, cancelling: false });
      hideAiAddonProgressSoon(feature, 2500);
      return status;
    } catch (error) {
      result = { state: isSetupCancelError(error) ? 'cancelled' : 'failed', ...describeAiAddonFailure(feature, 'setup', error, row.name) };
      throw error;
    }
  });
  if (feature === 'diarization') await attempt(null);
  // The software is shared, so the first repair can have been enough for the next model.
  else for (const modelId of row.modelIds) {
    const model = summaryLibrary()?.models?.find((item) => item.modelId === modelId);
    if (result.state === 'done' && model?.setupComplete && !model.runtimeOutdated) continue;
    await attempt(modelId);
    if (result.state !== 'done') break;
  }
  return result;
}

/** Main waits half a second for the disk. After this time it does not answer any more. */
const SETTINGS_WRITE_LIMIT_MS = 5000;

/** Has the settings written to the disk now. False when that failed or nobody answered: then nothing may be removed. */
async function writeSettingsToDisk() {
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, SETTINGS_WRITE_LIMIT_MS, null); });
  const answer = await Promise.race([window.electronAPI.writeSettingsNow().catch(() => null), late]);
  clearTimeout(timer);
  return answer?.ok === true;
}

/** Downloads and checks a better model, and only then gives it the languages. */
async function takeBetterModel(row, oldModels) {
  const change = () => window.modelUpdateHelpers.changeToBetter(getLanguagePreferences(), row, getLanguageContext(), oldModels);
  const isUsed = () => window.languageChoiceHelpers.listUsedModels(getLanguagePreferences(), getLanguageContext()).some(({ modelId }) => modelId === row.modelId);
  // The language can have been removed, or got its old model back, while an earlier row was downloaded.
  if (!change() && !isUsed()) return { state: 'done', message: 'Not needed any more, so it was not downloaded.', details: '' };
  if (!getModelUpdateRow(row.modelId).ready) {
    const setup = await modelSetupRunner.add({ engine: row.engine, modelId: row.modelId, operation: row.operation });
    if (setup.state !== 'done') return setup;
  }
  if (!getModelUpdateRow(row.modelId).ready) return { state: 'failed', message: `${row.name} could not be checked. Try again.`, details: '' };
  // Null: the person chose another model for the language, or removed it, while this one was downloaded.
  const wanted = change();
  // The person did not choose this now, so a language that they picked on Record stays.
  if (wanted) saveLanguageChange(wanted, { isByPerson: false });
  if (change()) return { state: 'failed', message: 'The choice could not be saved. Try again.', details: '' };
  if (await writeSettingsToDisk()) return { state: 'done', message: '', details: '' };
  const kept = row.from.filter((id) => getModelUpdateRow(id).installed).map(window.languageModelHelpers.getModelName);
  const why = kept.length ? `, so ${new Intl.ListFormat('en').format(kept)} ${kept.length > 1 ? 'were' : 'was'} kept` : '';
  return { state: 'failed', message: `${row.name} is ready, but the change may not be saved yet${why}. Try again.`, details: '' };
}

function runModelUpdateRow(row, oldModels) {
  if (row.kind === 'better') return takeBetterModel(row, oldModels);
  if (row.engine === 'speakers' || row.engine === 'summary') return repairUpdateAddon(row);
  if (row.target) {
    return setupParakeetEngine('repair', { skipConfirm: true, shownFacts: row.facts, target: row.target }).then((state) => (
      state === 'blocked' ? { state: 'failed', message: SETUP_BLOCKED_MESSAGE, details: '' }
        : { state, message: '', details: '', ...window.errorMessageHelpers.shownError(parakeetEngineOperationError) }));
  }
  clearModelSetupFailure(row.modelId);
  return modelSetupRunner.add({ engine: row.engine, modelId: row.modelId, operation: row.operation });
}

/** Reads the models in use again: one can be damaged or gone since the start of a run, or since an earlier run. */
async function readUsedModelsAgain() {
  const used = window.languageChoiceHelpers.listUsedModels(getLanguagePreferences(), getLanguageContext());
  await Promise.all([
    refreshTinyAsrEngineStatus(),
    refreshQwen3AsrEngineStatus({ includeStorage: false }),
    used.some(({ engine }) => engine === ENGINE_PARAKEET) ? refreshTranscriptionEngineStatus() : null,
  ]);
}

/** Removes an old model, when nothing needs it at this moment. Answers why it stays, or ''. */
async function removeOldModel(modelId) {
  const name = window.languageModelHelpers.getModelName(modelId);
  await readUsedModelsAgain();
  if (await isModelWorkRunning()) return `${name} was kept. ${MODEL_IN_USE_MESSAGE}`;
  if (!window.modelUpdateHelpers.canRemoveOld(getLanguagePreferences(), getLanguageContext(), modelId)) return `${name} was kept. A language still uses it.`;
  const missing = window.modelUpdateHelpers.listNotReady(getLanguagePreferences(), getLanguageContext(), modelId, (id) => getModelUpdateRow(id).ready);
  if (missing.length) return `${name} was kept. ${window.modelUpdateHelpers.describeReady(missing, 'not ready')}.`;
  const { ok, message } = await removeLanguageModel(modelId);
  return ok ? '' : message || `${name} was kept. It could not be removed.`;
}

/** The last step of a run. The old models of an update that did not finish stay, and its row says why. */
async function removeOldModels(run) {
  const unfinished = run.rows.filter((row) => row.kind === 'better' && run.results.get(row.key).state !== 'done');
  const isFree = (id) => window.modelUpdateHelpers.canRemoveOld(getLanguagePreferences(), getLanguageContext(), id);
  const oldModels = run.removals.filter((id) => !unfinished.some((row) => row.from.includes(id)) && (!unfinished.length || isFree(id)));
  if (run.stopRequested || !oldModels.length) return;
  // The choice can be of an earlier run whose write failed, or have changed since the last write.
  const isSaved = await writeSettingsToDisk();
  for (const modelId of oldModels) {
    if (run.stopRequested) break;
    const reason = isSaved ? await removeOldModel(modelId)
      : `${window.languageModelHelpers.getModelName(modelId)} was kept. Your settings could not be saved. Try again.`;
    if (reason) run.kept.push(reason);
  }
}

/** Runs these rows, then removes the old models. A failure does not stop the rest. `onChange` is called after each step. */
async function runModelUpdate(rows, oldModels, onChange) {
  const shownRemovals = planModelUpdateNow().removals;
  const run = {
    rows, removals: oldModels, shownRemovals, results: new Map(rows.map((row) => [row.key, { state: 'waiting' }])), kept: [], isRunning: true, stopRequested: false,
  };
  modelUpdate.run = run;
  onChange();
  for (const row of rows) {
    if (run.stopRequested) break;
    run.results.set(row.key, { state: 'running' });
    onChange();
    let result;
    try {
      result = await runModelUpdateRow(row, oldModels);
    } catch (error) {
      result = { state: 'failed', message: '', details: window.errorMessageHelpers.rawErrorText(error) };
    }
    run.results.set(row.key, result);
    onChange();
  }
  await removeOldModels(run);
  await readModelUpdateStates();
  run.isRunning = false;
  onChange();
  return run;
}
