// "Update your models": the window after an update, and its line on Home. When it opens, what it shows and its buttons.
// What needs attention and what a press does: model-update-run.js.

const modelUpdateWindow = {
  overlay: null,
  unlock: null,
  trigger: null,
  signature: '',
  shortage: '',
  availableBytes: -1,
  /** Set while the free space is read after a press. */
  isStarting: false,
  /** The window was open in this run of the app, or the first set-up was: then it does not open by itself. */
  wasShown: false,
  areStatesRead: false,
  timer: null,
};
/** How often the page looks for a quiet moment, and how often a running download is drawn. */
const MODEL_UPDATE_QUIET_MS = 1500;
const MODEL_UPDATE_PROGRESS_MS = 400;

const isModelUpdateRunning = () => modelUpdate.run?.isRunning === true;

/** Whether the running update still repairs, brings or replaces a model of this engine. */
function isUpdatingEngine(engine = ENGINE_PARAKEET) {
  if (!isModelUpdateRunning()) return false;
  const { rows, results } = modelUpdate.run;
  return rows.some((row) => results.get(row.key).state !== 'done'
    && (row.engine === engine || row.from?.some((id) => window.languageModelHelpers.getModelEngine(id) === engine)));
}

/** A first set-up that is not finished, or was put off and still has its own line, comes before this window. */
function isSetupBeforeModelUpdate() {
  return loadSettings().onboardingCompleted !== true || onboardingWizardOpen || document.getElementById('setup-resume-card')?.hidden === false;
}

/** After the start: stores the version that runs, and looks once for models that need attention after an update. */
async function startModelUpdateReview() {
  if (!document.getElementById('setup-resume-card')?.parentNode) return;
  createModelUpdateCard();
  const { app: version } = await window.electronAPI.getSystemInfo().catch(() => ({}));
  const settings = loadSettings();
  const usedBefore = settings.onboardingCompleted === true || settings.hasRecordedBefore === true || meetings.length > 0;
  const change = window.modelUpdateHelpers.decideUpdateReview({ settings, version, usedBefore });
  if (change) saveSettings(change);
  if (!loadSettings().modelUpdateReview && !window.modelUpdateHelpers.readRemovals(loadSettings()).length) return;
  await getCachedDistributionMode();
  await readModelUpdateStates();
  modelUpdateWindow.areStatesRead = true;
  syncModelUpdate();
  if (loadSettings().modelUpdateReview !== 'waiting') return;
  const timer = setInterval(() => {
    if (onboardingWizardOpen) modelUpdateWindow.wasShown = true;
    if (modelUpdateWindow.wasShown || loadSettings().modelUpdateReview !== 'waiting') clearInterval(timer);
    else if (isMomentForModelUpdate()) openModelUpdateWindow();
  }, MODEL_UPDATE_QUIET_MS);
  registerCleanup(() => clearInterval(timer));
}

/** An old model that only waits for another one is no work: nothing in the window could free it. */
const hasModelUpdateWork = (plan) => plan.rows.length > 0 || plan.removals.some((item) => !item.locked);

/** Nothing runs, nothing is open, nobody types, and every state is known. */
function isMomentForModelUpdate() {
  if (isSetupBeforeModelUpdate() || isPageLocked() || isWindowOpen() || recoveryPromptOpen || rendererQuitCommitted) return false;
  if (recordingState !== 'idle' || !recordingHydrated || transcriptionQueueState.busyCount > 0) return false;
  if (summaryGenerationMeetingId || chatState.sending || cudaMigrationUiState.busy || modelSetupRunner.list().length) return false;
  if (Object.values(downloadsIndicatorState.entries).some((entry) => ['active', 'cancelling'].includes(entry?.status))) return false;
  if (document.activeElement?.closest('input, textarea, select, [contenteditable]')) return false;
  const plan = planModelUpdateNow();
  return !plan.isChecking && hasModelUpdateWork(plan);
}

/** The line on Home and the open window follow each change of a state. Nothing left to do ends the review. */
function syncModelUpdate() {
  const card = document.getElementById('model-update-card');
  if (!card || !modelUpdateWindow.areStatesRead) return;
  rememberParakeetVersion();
  const isRunning = isModelUpdateRunning();
  const plan = planModelUpdateNow();
  if (!isRunning && !plan.isChecking && plan.doneRemovals.length) {
    saveSettings({ modelUpdateRemovals: window.modelUpdateHelpers.readRemovals(loadSettings()).filter((id) => !plan.doneRemovals.includes(id)) });
  }
  const isLeft = hasModelUpdateWork(plan);
  if (!isLeft && !isRunning && !plan.isChecking && !plan.unknown.length && loadSettings().modelUpdateReview) saveSettings({ modelUpdateReview: '' });
  card.hidden = !(isRunning || isLeft) || Boolean(modelUpdateWindow.overlay) || isSetupBeforeModelUpdate();
  document.getElementById('model-update-card-text').textContent = isRunning ? 'Updating your models…' : window.modelUpdateHelpers.describeHomeLine(plan);
  document.getElementById('model-update-card-btn').textContent = isRunning ? 'Show progress' : 'Review updates';
  renderModelUpdateWindow();
}

// ---- Opening and closing ----

function openModelUpdateWindow(trigger = null) {
  if (modelUpdateWindow.overlay) return;
  if (!isModelUpdateRunning()) {
    modelUpdate.run = null;
    modelUpdate.unticked.clear();
  }
  const overlay = createLanguageElement('div', 'modal-overlay model-update-window');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-labelledby', 'model-update-title');
  overlay.setAttribute('aria-describedby', 'model-update-intro');
  const content = createLanguageElement('div', 'modal-content');
  const header = createLanguageElement('div', 'modal-header');
  const title = createLanguageElement('h2');
  title.id = 'model-update-title';
  title.tabIndex = -1;
  const intro = createLanguageElement('p', 'setting-description');
  intro.id = 'model-update-intro';
  header.append(title, intro);
  const live = createLanguageElement('p', 'sr-only');
  live.id = 'model-update-live';
  live.setAttribute('role', 'status');
  const footer = createLanguageElement('div', 'model-update-buttons');
  footer.id = 'model-update-footer';
  const body = createLanguageElement('div', 'modal-body');
  body.id = 'model-update-body';
  const foot = createLanguageElement('div', 'model-update-total');
  foot.id = 'model-update-total';
  const actions = createLanguageElement('div', 'modal-actions');
  actions.append(foot, footer);
  content.append(header, live, body, actions);
  overlay.append(content);
  Object.assign(modelUpdateWindow, { overlay, trigger, signature: '', shortage: '', wasShown: true });
  document.body.append(overlay);
  modelUpdateWindow.unlock = lockBehindWindow(overlay);
  document.addEventListener('keydown', handleModelUpdateKey);
  modelUpdateWindow.timer = setInterval(() => { if (isModelUpdateRunning()) renderModelUpdateWindow(); }, MODEL_UPDATE_PROGRESS_MS);
  void window.electronAPI.getFreeDiskSpace().catch(() => null).then((space) => {
    modelUpdateWindow.availableBytes = space?.availableBytes ?? -1;
    renderModelUpdateWindow();
  });
  syncModelUpdate();
  // The states can be from the start of the app.
  if (!isModelUpdateRunning()) void readModelUpdateStates({ isFresh: true }).then(syncModelUpdate);
  title.focus({ preventScroll: true });
}

function handleModelUpdateKey(event) {
  if (event.key !== 'Escape' || modelUpdateWindow.overlay?.inert || event.defaultPrevented) return;
  event.preventDefault();
  closeModelUpdateWindow();
}

/** Takes the window away. Nothing is decided and a running update goes on. */
function hideModelUpdateWindow() {
  const { overlay, unlock, trigger, timer } = modelUpdateWindow;
  if (!overlay) return;
  clearInterval(timer);
  document.removeEventListener('keydown', handleModelUpdateKey);
  Object.assign(modelUpdateWindow, { overlay: null, unlock: null, trigger: null, timer: null });
  overlay.remove();
  unlock();
  syncModelUpdate();
  const card = document.getElementById('model-update-card-btn');
  focusBackFromAbove(card.getClientRects().length ? card : trigger);
}

/** "Later", "Done" or Escape. What was unticked is stored as turned down; what is left has its line on Home. */
function closeModelUpdateWindow() {
  if (!isModelUpdateRunning()) {
    if (!modelUpdate.run) storeUntickedModelUpdates(planModelUpdateNow());
    saveSettings({ modelUpdateReview: 'later' });
  }
  hideModelUpdateWindow();
}

/** A better model that was turned down is not offered again, and an old model that was unticked stays. */
function storeUntickedModelUpdates(plan) {
  const { declineRows, readRemovals } = window.modelUpdateHelpers;
  const kept = plan.removals.filter((item) => !item.locked && !item.checked).map((item) => item.modelId);
  const change = {
    ...declineRows(loadSettings(), plan.rows),
    ...(kept.length ? { modelUpdateRemovals: readRemovals(loadSettings()).filter((id) => !kept.includes(id)) } : {}),
  };
  if (Object.keys(change).length) saveSettings(change);
}

// ---- What a press does ----

const listTickedKeys = (plan) => [...plan.rows, ...plan.removals].filter((item) => item.checked).map((item) => item.key).join();

async function startModelUpdate() {
  if (modelUpdateWindow.isStarting || isModelUpdateRunning()) return;
  const { overlay } = modelUpdateWindow;
  const pressed = listTickedKeys(planModelUpdateNow());
  modelUpdateWindow.isStarting = true;
  try {
    const space = await window.electronAPI.getFreeDiskSpace().catch(() => null);
    const plan = planModelUpdateNow();
    // The window was closed, also when it is open again, or lists something else now: that needs a new press.
    if (modelUpdateWindow.overlay !== overlay || listTickedKeys(plan) !== pressed) return;
    const rows = plan.rows.filter((row) => row.checked);
    const { neededBytes } = window.modelUpdateHelpers.countUpdate(rows);
    modelUpdateWindow.availableBytes = space?.availableBytes ?? -1;
    modelUpdateWindow.shortage = window.onboardingDownloadsHelpers.describeShortage(neededBytes, modelUpdateWindow.availableBytes);
    if (modelUpdateWindow.shortage) return;
    storeUntickedModelUpdates(plan);
    // Until all is done a start after a crash opens the window again.
    saveSettings({ modelUpdateReview: 'waiting' });
    void finishModelUpdate(runModelUpdate(rows, plan.removals.filter((item) => item.checked).map((item) => item.modelId), onModelUpdateStep));
  } finally {
    modelUpdateWindow.isStarting = false;
    renderModelUpdateWindow();
  }
}

/** Tries what did not work again, and what was not started. What is done stays done. */
function retryModelUpdate() {
  const { run } = modelUpdate;
  const rows = run.rows.filter((row) => run.results.get(row.key).state !== 'done');
  void finishModelUpdate(runModelUpdate(rows, run.removals, onModelUpdateStep));
}

async function finishModelUpdate(running) {
  const run = await running;
  // Stopped by the person: the window lists what is left.
  if (run.stopRequested && ![...run.results.values()].some(({ state }) => state === 'failed')) modelUpdate.run = null;
  if (!modelUpdateWindow.overlay) saveSettings({ modelUpdateReview: 'later' });
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
  if (modelUpdateWindow.overlay && !modelUpdateWindow.overlay.inert && !modelUpdateWindow.overlay.contains(document.activeElement)) {
    document.getElementById('model-update-title').focus({ preventScroll: true });
  }
}

function onModelUpdateStep() {
  const live = document.getElementById('model-update-live');
  if (live) {
    const { rows, results } = modelUpdate.run;
    const words = { running: 'Updating', done: 'Finished', failed: 'Failed' };
    const say = ({ state, message }) => (state === 'done' && message ? 'Not needed' : words[state]);
    live.textContent = rows.map((row) => [say(results.get(row.key)), row.name]).filter(([word]) => word).map((item) => item.join(': ')).join('. ');
  }
  // Also draws the line and the window of the update.
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
}

function describePartRemoval(row) {
  if (row.engine === 'speakers') return { title: 'Remove Speaker Identification from this computer?', lines: ['New transcripts have no speaker names until you set it up again.', 'Saved recordings, transcripts and speaker names stay in Library.'] };
  if (row.engine === 'summary') {
    const names = new Intl.ListFormat('en').format(row.modelIds.map((id) => summaryModelName(id)));
    return { title: `Remove ${names} from this computer?`, lines: [`You can’t make summaries or use Chat with ${row.modelIds.length > 1 ? 'these models' : 'this model'} until you download ${row.modelIds.length > 1 ? 'them' : 'it'} again.`, 'Saved summaries and chats stay in Library.'] };
  }
  if (row.target) {
    const place = row.target.device === 'cuda' ? 'NVIDIA GPU' : 'CPU';
    return {
      title: `Remove ${row.name} from this computer?`,
      lines: [
        `${row.name} will be removed from this computer. You can’t transcribe on the ${place} with Parakeet v3 until you download it again.`,
        ...(parakeetEngineStatus?.installed || parakeetEngineStatus?.status === 'ready' ? [`${describeParakeetFor(parakeetEngineStatus.device)} stays.`] : []),
        'Saved recordings and transcripts stay in Library.',
      ],
    };
  }
  return window.languagePageHelpers.describeModelRemoval(getLanguagePreferences(), getLanguageContext(), row.modelId, {
    isStoreBuild: Boolean(cachedDistributionMode?.isStoreBuild || parakeetEngineStatus?.bundledRuntime), device: parakeetEngineStatus?.device,
  });
}

/**
 * Removes these summary models. Main asks for a replacement when the main model goes and several others are left, so it
 * goes last, and one that stays is named: a usable one, or else one that is installed.
 */
async function removeSummaryModels(modelIds) {
  const { defaultModelId, models } = summaryLibrary();
  const isStaying = (model) => !modelIds.includes(model.modelId);
  const next = usableSummaryModels().find(isStaying) || models.find((model) => isStaying(model) && model.setupComplete && !model.removalPending);
  const inOrder = [...modelIds.filter((id) => id !== defaultModelId), ...modelIds.filter((id) => id === defaultModelId)];
  for (const modelId of inOrder) await removeSummaryModelHere(modelId, next?.modelId || null);
}

/** Removes the part of a row: `{ ok, message, details }`. */
async function removeModelUpdatePart(row) {
  if (row.target) {
    const result = await removeParakeetEngine(row.target);
    if (result.ok) forgetStartedDownload(`${ENGINE_PARAKEET}:${row.target.adapterId}`);
    return result === 'blocked' ? { ok: false, message: SETUP_BLOCKED_MESSAGE } : result;
  }
  if (row.modelId) return removeLanguageModel(row.modelId);
  const feature = row.engine === 'speakers' ? 'diarization' : 'summary';
  // Main would keep the removal waiting behind the whole set-up of either add-on, and do it much later.
  if (Object.values(aiAddonDownloadState).some((setup) => setup.active && !setup.terminal)) return { ok: false, message: SETUP_BLOCKED_MESSAGE };
  try {
    if (feature === 'diarization') {
      await window.electronAPI.removeDiarizationSetup();
      forgetStartedDownload('diarization');
    } else await removeSummaryModels(row.modelIds);
    return { ok: true };
  } catch (error) {
    return { ok: false, ...describeAiAddonFailure(feature, 'remove', error, row.name) };
  } finally {
    aiAddonStatusRefreshPromise = null;
    await refreshAiAddonSettings();
  }
}

async function askModelUpdateRemoval(row) {
  const question = describePartRemoval(row);
  const answer = await showQuestionDialog({
    title: question.title, message: question.lines, cancelId: 'cancel',
    actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'remove', label: 'Remove', kind: 'danger' }],
  });
  if (answer !== 'remove') return;
  // The answer can come much later than the question.
  let result = { ok: false, message: MODEL_IN_USE_MESSAGE };
  await readModelUpdateStates({ isFresh: true });
  const isStillListed = planModelUpdateNow().rows.some((item) => item.key === row.key);
  if (isStillListed && !isModelUpdateRunning() && !(await isModelWorkRunning())) result = await removeModelUpdatePart(row);
  if (!result.ok && isStillListed) showAppToast(result.message || `${row.name} could not be removed. Try again.`, 'error', undefined, { details: result.details });
  await readModelUpdateStates();
  syncModelUpdate();
  if (modelUpdateWindow.overlay && !modelUpdateWindow.overlay.contains(document.activeElement)) document.getElementById('model-update-title').focus({ preventScroll: true });
}

// ---- Drawing ----

function createModelUpdateCheck(item, isDisabled) {
  const box = createLanguageElement('input');
  box.type = 'checkbox';
  box.checked = item.checked;
  box.disabled = isDisabled;
  box.dataset.focusKey = `tick:${item.key}`;
  box.addEventListener('change', () => {
    if (box.checked) modelUpdate.unticked.delete(item.key);
    else modelUpdate.unticked.add(item.key);
    modelUpdateWindow.shortage = '';
    renderModelUpdateWindow();
  });
  return box;
}

/** The running step of a row: `{ text, percent }`. */
function readModelUpdateProgress(row) {
  if (row.engine === 'speakers' || row.engine === 'summary') {
    const progress = aiAddonDownloadState[row.engine === 'speakers' ? 'diarization' : 'summary'];
    return { text: formatSummaryCardProgressText(progress), percent: progress.percent > 0 ? Math.round(progress.percent) : null };
  }
  const { text, percent, state } = getModelRow(row.modelId || window.languageModelHelpers.PARAKEET_MODEL_ID);
  return { text: ['downloading', 'waiting'].includes(state) ? text : 'Preparing…', percent };
}

function createModelUpdateResult(row, result) {
  if (!result) return row.result ? [createLanguageElement('p', 'setup-model-reason', row.result)] : [];
  // Stopped before its turn: nothing waits any more.
  if (result.state === 'waiting') return [createLanguageElement('p', 'setup-model-reason', isModelUpdateRunning() ? 'Waiting' : 'Not started')];
  if (result.state === 'done') return [createLanguageElement('p', result.message ? 'setup-model-reason' : 'model-update-done', result.message || '✓ Finished')];
  if (result.state === 'cancelled') return [createLanguageElement('p', 'language-status-line is-warning', 'Paused. Your current setup is unchanged.')];
  if (result.state === 'failed') return [createLanguageElement('p', 'language-status-line is-error', result.message || 'Download failed. Check your connection and try again.')];
  const line = createLanguageElement('p', 'setup-model-reason model-update-progress-text');
  const track = createLanguageElement('div', 'progress-bar-container');
  for (const [name, value] of [['role', 'progressbar'], ['aria-label', `${row.name} progress`], ['aria-valuemin', '0'], ['aria-valuemax', '100']]) track.setAttribute(name, value);
  track.append(createLanguageElement('div', 'progress-bar'));
  return [line, track];
}

/** "up to 4.09 GB", as before every other download that may keep files on the disk. */
const formatUpdateSize = (bytes, isUpTo) => `${isUpTo ? 'up to ' : ''}${window.downloadFactsHelpers.formatDownloadSize(bytes)}`;

function createModelUpdateItem(item, { result = null, isLocked, isRemoval = false }) {
  const element = createLanguageElement('li', 'model-update-row');
  element.dataset.key = item.key;
  const label = createLanguageElement('label', 'model-update-label');
  const head = createLanguageElement('span', 'setup-model-head');
  const bytes = isRemoval ? item.sizeBytes : item.countedBytes;
  const size = bytes ? formatUpdateSize(bytes, !isRemoval && window.modelUpdateHelpers.isUpTo(item)) : (isRemoval ? '' : 'No download');
  head.append(createLanguageElement('span', 'setup-model-name', item.name), createLanguageElement('span', 'setup-model-size', size));
  const words = createLanguageElement('span', 'model-update-words');
  words.append(head, createLanguageElement('span', 'setup-model-reason', isRemoval ? item.note : item.reason));
  for (const note of [item.startNote, item.vocabularyNote].filter(Boolean)) words.append(createLanguageElement('span', 'model-update-note', note));
  label.append(createModelUpdateCheck(item, isLocked || item.locked === true), words);
  element.append(label);

  const more = createLanguageElement('div', 'model-update-more');
  more.append(...createModelUpdateResult(item, result));
  const lines = [createErrorDetails(result?.details), ...(item.facts ? buildDownloadDetailNodes(item.facts, { name: item.name }) : [])].filter(Boolean);
  const line = createLanguageElement('div', 'model-update-actions');
  if (lines.length) line.append(createSetupDisclosure(`update-details:${item.key}`, 'Details', item.name, lines));
  if (item.canRemove && !isLocked) {
    const remove = createLanguageButton('Remove', 'btn btn-small btn-danger', `remove:${item.key}`, () => void askModelUpdateRemoval(item));
    remove.setAttribute('aria-label', `Remove, ${item.name}`);
    line.append(remove);
  }
  if (line.children.length) more.append(line);
  if (more.children.length) element.append(more);
  return element;
}

function createModelUpdateSection(title, items) {
  const section = createLanguageElement('section', 'model-update-section');
  const list = createLanguageElement('ul', 'setup-models');
  list.setAttribute('aria-label', title);
  list.append(...items);
  section.append(createLanguageElement('h3', '', title), list);
  return section;
}

/** The title at the end. A run without updates only removed old models, or tried to. */
function describeFinishedUpdate(run) {
  if (run.rows.length) return run.kept.length ? 'Models updated' : 'Updates complete';
  const left = run.removals.filter((id) => getModelUpdateRow(id).installed).length;
  if (left) return left > 1 ? 'Some models couldn’t be removed' : 'Model couldn’t be removed';
  return run.removals.length > 1 ? 'Models removed' : 'Model removed';
}

/** How much of the download of a row is saved, as it was read last. Models share files, so the largest counts. */
function getSavedUpdateBytes(row) {
  if (row.engine === 'speakers') return aiAddonStatusSnapshot?.features?.diarization?.storage?.downloadFacts?.savedBytes || 0;
  if (row.engine === 'summary') {
    return Math.max(0, ...(summaryLibrary()?.models || []).filter((model) => row.modelIds.includes(model.modelId)).map((model) => model.downloadFacts?.savedBytes || 0));
  }
  if (row.target) return modelUpdate.otherParakeet?.get(row.target.adapterId)?.downloadFacts?.savedBytes || 0;
  return getModelRow(row.modelId).savedBytes || 0;
}

/** What the rows that are not done still fetch. */
function countRemainingUpdate(rows) {
  const count = window.modelUpdateHelpers.countUpdate(rows);
  const saved = rows.reduce((sum, row) => sum + getSavedUpdateBytes(row), 0);
  return { ...count, downloadBytes: Math.max(0, count.downloadBytes - saved) };
}

/** Everything the window shows now, as data. */
function describeModelUpdateWindow() {
  const { run } = modelUpdate;
  const helpers = window.modelUpdateHelpers;
  const plan = planModelUpdateNow();
  const failed = run ? run.rows.filter((row) => ['failed', 'cancelled'].includes(run.results.get(row.key).state)) : [];
  if (run && !run.isRunning && !failed.length) {
    return { state: 'finished', title: describeFinishedUpdate(run), intro: 'Your recordings and transcripts are unchanged.', kept: run.kept, buttons: [{ id: 'close', label: 'Done', kind: 'primary' }] };
  }
  if (run) {
    const open = run.rows.filter((row) => run.results.get(row.key).state !== 'done');
    const current = failed.find((row) => row.kind === 'better' && row.from?.some((id) => getModelUpdateRow(id).ready));
    const names = current && new Intl.ListFormat('en').format(current.languages.map(window.languageModelHelpers.getLanguageName));
    const waiting = open.filter((row) => run.results.get(row.key).state === 'waiting');
    const isRest = waiting.length === 0 && run.rows.length > failed.length;
    const notStarted = waiting.length ? `${new Intl.ListFormat('en').format(waiting.map((row) => row.name))} ${waiting.length > 1 ? 'were' : 'was'} not started.` : '';
    const broken = failed.filter((row) => run.results.get(row.key).state === 'failed').length;
    // Only paused rows are left: nothing failed, and they go on where they stopped.
    const again = broken ? 'Retry' : 'Resume';
    let failedTitle = failed.length > 1 ? 'Updates paused' : 'Update paused';
    if (broken) failedTitle = broken > 1 ? `${broken} updates failed` : 'One update failed';
    return {
      state: run.isRunning ? 'running' : 'failed',
      title: run.isRunning ? 'Update your models' : failedTitle,
      intro: run.isRunning || !current ? 'Your recordings stay on this computer.' : `Your current model still works for ${names}.`,
      rows: run.rows.map((row) => ({ ...row, startNote: '', vocabularyNote: '' })), results: run.results, removals: run.isRunning ? run.shownRemovals : plan.removals, kept: run.kept,
      ...countRemainingUpdate(open), totalLabel: 'Remaining download',
      message: run.isRunning ? '' : [isRest ? 'All other selected updates finished.' : notStarted, `${again} ${open.length > 1 ? 'them' : failed[0].name} to finish.`].filter(Boolean).join(' '),
      buttons: run.isRunning
        ? [{ id: 'hide', label: 'Hide', kind: 'quiet' }, { id: 'stop', label: run.stopRequested ? 'Stopping after this update…' : 'Stop after this update', disabled: run.stopRequested }]
        : [{ id: 'close', label: 'Later', kind: 'quiet' }, { id: 'retry', label: `${again} ${open.length > 1 ? 'updates' : failed[0].name}`, kind: 'primary' }],
    };
  }
  if (plan.rows.length + plan.removals.length === 0) {
    const title = plan.isChecking ? 'Checking your models…' : 'Everything is up to date';
    return { state: 'empty', title, intro: 'Your recordings and transcripts are unchanged.', kept: [], buttons: [{ id: 'close', label: 'Done', kind: 'primary' }] };
  }
  const { shortage } = modelUpdateWindow;
  const button = helpers.describeUpdateButton({ ...plan, isShort: Boolean(shortage) });
  const { downloadBytes, neededBytes, isUpTo } = helpers.countUpdate(plan.rows.filter((row) => row.checked));
  const free = modelUpdateWindow.availableBytes >= 0 ? ` · ${formatBytes(modelUpdateWindow.availableBytes)} available` : '';
  const space = neededBytes ? `${window.formatters.formatBytesRoundedUp(neededBytes)} free space needed${free}` : '';
  return {
    state: 'review', title: 'Update your models', intro: 'Your recordings stay on this computer.', rows: plan.rows, removals: plan.removals, kept: [],
    downloadBytes, isUpTo, totalLabel: 'Total download', shortage,
    message: button.disabled && plan.rows.length ? 'Select at least one update to continue.' : space,
    buttons: [{ id: 'close', label: 'Later', kind: 'quiet' }, { id: 'start', label: button.label, kind: 'primary', disabled: button.disabled }],
  };
}

const MODEL_UPDATE_ACTIONS = {
  close: () => closeModelUpdateWindow(),
  hide: () => hideModelUpdateWindow(),
  start: () => void startModelUpdate(),
  retry: () => retryModelUpdate(),
  stop: () => {
    modelUpdate.run.stopRequested = true;
    renderModelUpdateWindow();
  },
};

function renderModelUpdateProgress() {
  const { run } = modelUpdate;
  const row = run?.rows.find((item) => run.results.get(item.key).state === 'running');
  const element = row && [...modelUpdateWindow.overlay.querySelectorAll('.model-update-row')].find((item) => item.dataset.key === row.key);
  const track = element?.querySelector('.progress-bar-container');
  if (!track) return;
  const { text, percent } = readModelUpdateProgress(row);
  const line = element.querySelector('.model-update-progress-text');
  if (line.textContent !== text) line.textContent = text;
  const bar = track.querySelector('.progress-bar');
  bar.classList.toggle('is-indeterminate', percent === null);
  bar.style.width = percent === null ? '28%' : `${percent}%`;
  if (percent === null) track.removeAttribute('aria-valuenow');
  else track.setAttribute('aria-valuenow', String(percent));
}

function renderModelUpdateWindow() {
  const { overlay } = modelUpdateWindow;
  if (!overlay) return;
  const view = describeModelUpdateWindow();
  const signature = JSON.stringify([view, view.results ? [...view.results] : null]);
  if (signature !== modelUpdateWindow.signature) {
    modelUpdateWindow.signature = signature;
    const focusKey = overlay.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
    drawModelUpdateWindow(view);
    if (focusKey) {
      const next = [...overlay.querySelectorAll('[data-focus-key]')].find((item) => item.dataset.focusKey === focusKey && !item.disabled);
      (next || document.getElementById('model-update-title')).focus({ preventScroll: true });
    }
  }
  renderModelUpdateProgress();
}

function drawModelUpdateWindow(view) {
  const isLocked = view.state !== 'review';
  document.getElementById('model-update-title').textContent = view.title;
  document.getElementById('model-update-intro').textContent = view.intro;
  const sections = [];
  if (view.rows?.length) {
    sections.push(createModelUpdateSection('Updates', view.rows.map((row) => createModelUpdateItem(row, { isLocked, result: view.results?.get(row.key) }))));
  }
  if (view.removals?.length) {
    const title = view.rows.length ? 'Remove after updating' : 'No longer needed';
    sections.push(createModelUpdateSection(title, view.removals.map((item) => createModelUpdateItem(item, { isLocked, isRemoval: true }))));
  }
  for (const text of view.kept) sections.push(createLanguageElement('p', 'language-status-line is-warning', text));
  const body = document.getElementById('model-update-body');
  body.replaceChildren(...sections);
  body.hidden = sections.length === 0;

  const foot = document.getElementById('model-update-total');
  const total = createLanguageElement('p', 'model-update-total-line');
  total.append(createLanguageElement('span', '', view.totalLabel || ''), createLanguageElement('span', 'setup-model-size', view.downloadBytes ? formatUpdateSize(view.downloadBytes, view.isUpTo) : '0 MB'));
  const message = createLanguageElement('p', view.shortage ? 'language-status-line is-warning' : 'setup-model-reason', view.shortage || view.message || '');
  if (view.shortage) message.setAttribute('role', 'alert');
  foot.replaceChildren(...(view.rows?.length ? [total] : []), ...(message.textContent ? [message] : []));
  foot.hidden = foot.children.length === 0;

  document.getElementById('model-update-footer').replaceChildren(...view.buttons.map((item) => {
    const button = createLanguageButton(item.label, `btn btn-${item.kind || 'secondary'}`, `button:${item.id}`, MODEL_UPDATE_ACTIONS[item.id]);
    button.disabled = Boolean(item.disabled);
    return button;
  }));
}

/** The line on Home, below the one of a set-up that was put off. */
function createModelUpdateCard() {
  const card = createLanguageElement('div', 'setup-resume');
  card.id = 'model-update-card';
  card.hidden = true;
  const text = createLanguageElement('p');
  text.id = 'model-update-card-text';
  const button = createLanguageElement('button', 'btn btn-primary btn-small');
  button.type = 'button';
  button.id = 'model-update-card-btn';
  button.addEventListener('click', () => openModelUpdateWindow(button));
  card.append(text, button);
  document.getElementById('setup-resume-card').after(card);
}
