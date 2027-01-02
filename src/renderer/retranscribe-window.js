// The window that transcribes a recording again in a language and with a model that the person chooses. The choice
// counts for this one recording. Main asks before edits or names are lost and keeps the old transcript until the new
// one is saved; a download goes on when the window closes.

/**
 * The open window, or null: `{ meetingId, shownAttemptId, hasTranscript, isPartlyReadable, language, modelId, starting,
 * refusal, said, listKey, rows, parts, trigger, unlock, onKey }`. `modelId` is what the person picked, '' for the first one that can run.
 */
let retranscribeWindow = null;
let retranscribeDrawWaits = false;

const RETRANSCRIBE_ACTIONS = ['download', 'repair', 'recheck'];

/** An element with a class and a text, or with the elements inside it. */
function createRetranscribePart(tag, className = '', content = '') {
  const element = document.createElement(tag);
  element.className = className;
  if (Array.isArray(content)) element.append(...content);
  else element.textContent = content;
  return element;
}

function createRetranscribeButton(className, label, run) {
  const button = createRetranscribePart('button', `btn ${className}`, label);
  button.type = 'button';
  button.addEventListener('click', run);
  return button;
}

/** Writes only what is new, so that a step of a download is not read out as a change of everything. */
function writeRetranscribeText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function setRetranscribeShown(element, isShown) {
  if (element.hidden === isShown) element.hidden = !isShown;
}

function buildRetranscribeWindow(meeting, { word, onClose }) {
  const overlay = createRetranscribePart('div', 'modal-overlay retranscribe-window');
  overlay.id = 'retranscribe-window';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-labelledby', 'retranscribe-title');
  overlay.setAttribute('aria-describedby', 'retranscribe-recording');

  const heading = createRetranscribePart('h2', '', word);
  heading.id = 'retranscribe-title';
  const name = createRetranscribePart('span', '', meeting.title || 'Untitled recording');
  name.setAttribute('dir', 'auto');
  const { formatRecordingLength, formatSpokenLength } = window.formatters;
  const length = formatRecordingLength(meeting.duration);
  const recording = createRetranscribePart('p', 'retranscribe-recording', [
    name, ...(length ? [' · ', ...createSeenAndHeard('span', length, formatSpokenLength(meeting.duration))] : []),
  ]);
  recording.id = 'retranscribe-recording';

  const label = createRetranscribePart('label', '', 'Language');
  label.setAttribute('for', 'retranscribe-language');
  const language = createRetranscribePart('select', 'device-select');
  language.id = 'retranscribe-language';
  language.setAttribute('aria-describedby', 'retranscribe-weak');
  const weak = createRetranscribePart('p', 'retranscribe-weak', 'Accuracy may be lower for this language.');
  weak.id = 'retranscribe-weak';

  const modelHeading = createRetranscribePart('h3', '', 'Model');
  modelHeading.id = 'retranscribe-model-heading';
  const models = createRetranscribePart('div', 'retranscribe-models');
  models.setAttribute('role', 'radiogroup');
  models.setAttribute('aria-labelledby', 'retranscribe-model-heading');
  const notes = createRetranscribePart('div', 'retranscribe-notes');
  notes.setAttribute('role', 'status');
  const refusal = createRetranscribePart('p', 'retranscribe-refusal');
  refusal.setAttribute('role', 'alert');
  const news = createRetranscribePart('p', 'sr-only');
  news.setAttribute('role', 'status');

  const close = createRetranscribeButton('btn-secondary', 'Cancel', onClose);
  close.id = 'retranscribe-close';
  const stop = createRetranscribeButton('btn-secondary', 'Stop download', () => { void modelSetupRunner.cancel(getRetranscribeChoice().modelId); });
  stop.id = 'retranscribe-stop';
  const start = createRetranscribeButton('btn-primary', word, () => { void startRetranscription(); });
  start.id = 'retranscribe-start';

  overlay.append(createRetranscribePart('div', 'modal-content', [
    createRetranscribePart('div', 'modal-header', [heading, recording]),
    createRetranscribePart('div', 'modal-body', [
      createRetranscribePart('div', 'retranscribe-language', [label, language]), weak, modelHeading, models, notes, refusal, news,
    ]),
    createRetranscribePart('div', 'modal-actions', [close, stop, start]),
  ]));
  return { overlay, language, weak, models, notes, refusal, news, close, stop, start };
}

/**
 * Opens the window for a recording of the list. A second call for an open window does nothing. The focus goes back to
 * the element that has it now.
 */
function openRetranscribeWindow(meeting) {
  const recording = findMeetingById(meeting?.id) || meeting;
  if (!recording?.id || retranscribeWindow) return;
  const { hasTranscript, isPartlyReadable, getFirstLanguage } = window.retranscribeHelpers;
  const { errorCodeOf } = window.errorMessageHelpers;
  const hasText = hasTranscript(recording, errorCodeOf);
  const word = hasText ? 'Retranscribe' : 'Transcribe';
  const parts = buildRetranscribeWindow(recording, { word, onClose: () => closeRetranscribeWindow() });
  const onKey = (event) => {
    // A question above this window reads the key itself.
    if (event.key !== 'Escape' || isQuestionDialogOpen()) return;
    event.preventDefault();
    event.stopPropagation();
    closeRetranscribeWindow();
  };
  retranscribeWindow = {
    meetingId: String(recording.id),
    // The list can have a newer transcript than the page that opened the window.
    shownAttemptId: getShownAttemptId(meeting),
    hasTranscript: hasText,
    isPartlyReadable: isPartlyReadable(recording, errorCodeOf),
    language: getFirstLanguage(recording, getTranscriptionRetryContext()),
    modelId: '', word, starting: false, refusal: '', said: null, listKey: '', rows: new Map(), parts, onKey,
    trigger: document.activeElement,
    unlock: lockBehindWindow(parts.overlay),
  };
  parts.language.addEventListener('change', () => {
    // Another language has its own recommended model.
    Object.assign(retranscribeWindow, { language: parts.language.value, modelId: '', refusal: '' });
    drawRetranscribeWindow();
  });
  parts.overlay.addEventListener('click', (event) => { if (event.target === parts.overlay) closeRetranscribeWindow(); });
  document.addEventListener('keydown', onKey, true);
  document.body.append(parts.overlay);
  drawRetranscribeWindow();
  parts.language.focus();
  void checkRetranscribeEngines([ENGINE_PARAKEET, ENGINE_QWEN3_ASR, ENGINE_TINYASR]);
}

/** Reads the engines, and says it when one cannot be read: its row then has "Re-check". */
async function checkRetranscribeEngines(engines) {
  await Promise.all([getCachedDistributionMode(), checkRetryEngines(engines)]).catch((error) => {
    console.warn('Could not read the transcription engines:', error);
  });
  drawRetranscribeWindow();
}

/** While main decides about a start, the window stays: nobody could tell whether it was started. */
function closeRetranscribeWindow({ isStarted = false } = {}) {
  const open = retranscribeWindow;
  if (!open || (open.starting && !isStarted)) return;
  retranscribeWindow = null;
  document.removeEventListener('keydown', open.onKey, true);
  open.parts.overlay.remove();
  open.unlock();
  focusAfterRetranscribe(open);
}

/** The button that opened the window can be gone: its row was drawn again, or a transcription that runs hides it. */
function focusAfterRetranscribe({ trigger, meetingId }) {
  const canTake = (element) => Boolean(element?.isConnected && !element.disabled && element !== document.body && element.checkVisibility?.() !== false);
  const row = trigger?.closest?.('.recording-row');
  if (canTake(trigger)) trigger.focus({ preventScroll: true });
  else if (row) focusRetranscribedRow(trigger, meetingId);
  else if (meetingIdsEqual(currentMeetingId, meetingId) && isRecordingViewShown()) focusOpenRecordingTitle();
}

function focusRetranscribedRow(trigger, meetingId) {
  const button = findRowMenuButton(trigger);
  if (button) button.focus({ preventScroll: true });
  else focusHomeRow(meetingId);
}

/** Every status, download and choice of the page that can change the window ends here. One draw for all of them. */
function drawRetranscribeWindowSoon() {
  if (!retranscribeWindow || retranscribeDrawWaits) return;
  retranscribeDrawWaits = true;
  queueMicrotask(() => {
    retranscribeDrawWaits = false;
    drawRetranscribeWindow();
  });
}

/** The models of the language with what this window knows about each, and the one that is chosen. */
function getRetranscribeChoice() {
  const { language, modelId } = retranscribeWindow;
  const models = window.retranscribeHelpers.listModels(language, getTranscriptionRetryContext())
    .map((model) => ({ ...model, row: getModelRow(model.modelId) }));
  const chosen = models.find((model) => model.modelId === modelId)
    || models.find(({ row }) => row.state !== 'unavailable') || models[0];
  return { models, modelId: chosen.modelId, row: chosen.row };
}

/** What the button of a model does, or null: there is one for a model that cannot be used yet. */
function getRetranscribeRowAction({ row, name }) {
  if (['installed', 'checking', 'waiting', 'downloading', 'removing'].includes(row.state)) return null;
  const action = row.actions.find(({ id }) => RETRANSCRIBE_ACTIONS.includes(id));
  if (!action) return null;
  // Nothing else asks before this download, so the button always says how large it is.
  const size = action.id === 'download' && row.state === 'not-installed' ? ` · ${row.sizeText || 'size unknown'}` : '';
  return { id: action.id, label: `${action.label}${size}`, name: `${action.label} ${name}${size}` };
}

function buildRetranscribeRow({ modelId, name, reason, isRecommended }) {
  const radio = createRetranscribePart('input');
  Object.assign(radio, { type: 'radio', name: 'retranscribe-model', value: modelId });
  radio.addEventListener('change', () => {
    Object.assign(retranscribeWindow, { modelId, refusal: '' });
    drawRetranscribeWindow();
  });
  const title = createRetranscribePart('span', 'retranscribe-model-title', [
    createRetranscribePart('span', 'retranscribe-model-name', name),
    ...(isRecommended ? [' ', createRetranscribePart('span', 'retranscribe-recommended', 'Recommended')] : []),
  ]);
  const pick = createRetranscribePart('label', 'retranscribe-pick', [
    radio, createRetranscribePart('span', 'retranscribe-model-words', [title, ' ', createRetranscribePart('span', 'retranscribe-reason', reason)]),
  ]);
  const mark = createRetranscribePart('span', 'retranscribe-mark');
  const action = createRetranscribeButton('btn-small', '', () => { void runRetranscribeRowAction(modelId); });
  const text = createRetranscribePart('p', 'retranscribe-model-text');
  text.id = `retranscribe-text-${modelId}`;
  radio.setAttribute('aria-describedby', text.id);
  const bar = createRetranscribePart('progress');
  bar.max = 100;
  bar.setAttribute('aria-label', `Download of ${name}`);
  const root = createRetranscribePart('div', 'retranscribe-model', [pick, mark, action, text, bar]);
  root.dataset.model = modelId;
  return { root, radio, mark, action, text, bar };
}

function drawRetranscribeRow(parts, model, isChosen) {
  const { row } = model;
  parts.root.classList.toggle('is-chosen', isChosen);
  parts.radio.checked = isChosen;
  parts.radio.disabled = row.state === 'unavailable';
  const isMark = ['installed', 'checking'].includes(row.state);
  parts.mark.classList.toggle('is-installed', row.state === 'installed');
  writeRetranscribeText(parts.mark, isMark ? row.mark : '');
  setRetranscribeShown(parts.mark, isMark);
  const action = getRetranscribeRowAction(model);
  setRetranscribeShown(parts.action, Boolean(action));
  if (action) {
    writeRetranscribeText(parts.action, action.label);
    parts.action.setAttribute('aria-label', action.name);
  }
  parts.action.classList.toggle('btn-primary', isChosen);
  parts.action.classList.toggle('btn-secondary', !isChosen);
  const text = isMark ? row.note : row.text;
  writeRetranscribeText(parts.text, text);
  setRetranscribeShown(parts.text, Boolean(text));
  parts.text.classList.toggle('is-problem', ['failed', 'no-space', 'needs-repair', 'unavailable', 'unknown'].includes(row.state));
  parts.text.title = row.details;
  const isLoading = row.state === 'downloading';
  setRetranscribeShown(parts.bar, isLoading);
  if (!isLoading) return;
  if (row.percent === null) parts.bar.removeAttribute('value');
  else parts.bar.value = row.percent;
}

function listRetranscribeNotes({ language, isPartlyReadable, meetingId }, modelId) {
  return window.retranscribeHelpers.listNotes({
    meeting: findMeetingById(meetingId) || { id: meetingId }, modelId, language, context: getTranscriptionRetryContext(), isPartlyReadable,
    canFindSpeakers: aiAddonStatusSnapshot?.features?.diarization?.status !== 'unsupported',
  });
}

function drawRetranscribeWindow() {
  const open = retranscribeWindow;
  if (!open) return;
  const { parts, word } = open;
  const context = getTranscriptionRetryContext();
  populateTranscriptionLanguageSelect(parts.language, open.language);
  // The list can lose a language while the window is open, when the kind of the app is read late.
  if (parts.language.value && parts.language.value !== open.language) Object.assign(open, { language: parts.language.value, modelId: '' });
  setRetranscribeShown(parts.weak, window.languageModelHelpers.isWeakLanguage(open.language));

  const { models, modelId, row } = getRetranscribeChoice();
  const listKey = JSON.stringify([open.language, models.map((model) => [model.modelId, model.isRecommended])]);
  if (listKey !== open.listKey) {
    open.listKey = listKey;
    open.rows = new Map(models.map((model) => [model.modelId, buildRetranscribeRow(model)]));
    parts.models.replaceChildren(...[...open.rows.values()].map(({ root }) => root));
  }
  for (const model of models) drawRetranscribeRow(open.rows.get(model.modelId), model, model.modelId === modelId);

  const notes = window.retranscribeHelpers.listModels(open.language, context).length ? listRetranscribeNotes(open, modelId) : [];
  if (JSON.stringify(notes) !== parts.notes.dataset.notes) {
    parts.notes.dataset.notes = JSON.stringify(notes);
    parts.notes.replaceChildren(...notes.map((text) => createRetranscribePart('p', '', text)));
  }
  const isRunning = !open.starting && isTranscriptionRunning({ id: open.meetingId });
  const refusal = isRunning ? window.transcriptionErrorHelpers.describeTranscriptionError({ code: 'TRANSCRIPTION_ALREADY_IN_FLIGHT' }).message : open.refusal;
  writeRetranscribeText(parts.refusal, refusal);
  setRetranscribeShown(parts.refusal, Boolean(refusal));

  const isLoading = ['downloading', 'waiting'].includes(row.state);
  setRetranscribeShown(parts.stop, isLoading);
  parts.stop.disabled = row.actions.some((action) => action.id === 'cancel' && action.disabled);
  setRetranscribeShown(parts.start, row.state === 'installed' && !isRunning);
  // It keeps the focus while main decides, so that a "no" to the question comes back to it.
  parts.start.setAttribute('aria-disabled', String(open.starting));
  parts.close.setAttribute('aria-disabled', String(open.starting));
  parts.language.disabled = open.starting;
  for (const { radio } of open.rows.values()) if (open.starting) radio.disabled = true;
  writeRetranscribeText(parts.start, open.starting ? 'Starting…' : word);
  const isStuck = row.state === 'failed' || row.state === 'no-space';
  writeRetranscribeText(parts.close, isLoading ? 'Close' : (isStuck && open.hasTranscript ? 'Keep current transcript' : 'Cancel'));

  announceRetranscribeModel(open, row);
  keepRetranscribeFocus(open);
}

/** Says a change of the chosen model once, and never a step of its download. */
function announceRetranscribeModel(open, row) {
  const says = JSON.stringify([row.modelId, row.state]);
  const [modelBefore, stateBefore] = JSON.parse(open.said || '[]');
  if (says === open.said) return;
  open.said = says;
  if (modelBefore !== row.modelId || stateBefore === 'checking') return;
  const words = row.state === 'downloading' ? `Downloading ${row.name}. You can close this window while it downloads.`
    : (row.state === 'installed' ? `${row.name} is ready.` : row.text);
  writeRetranscribeText(open.parts.news, words);
}

/** A button that went away hands the focus to the one that took its place. */
function keepRetranscribeFocus({ parts, rows, starting }) {
  const { activeElement } = document;
  if (starting || isQuestionDialogOpen() || !(activeElement === document.body || (parts.overlay.contains(activeElement) && (activeElement.hidden || activeElement.disabled)))) return;
  const chosen = [...rows.values()].find(({ radio }) => radio.checked);
  [parts.start, parts.stop, chosen?.action, chosen?.radio, parts.language].find((element) => element && !element.hidden && !element.disabled)?.focus();
}

async function runRetranscribeRowAction(modelId) {
  const { models } = getRetranscribeChoice();
  const model = models.find((entry) => entry.modelId === modelId);
  const action = getRetranscribeRowAction(model);
  if (!action) return;
  const { engine, name } = model.row;
  if (action.id === 'recheck') {
    // The short check keeps an answer that it has, and here that answer is what the person doubts.
    if (engine === ENGINE_PARAKEET) await refreshTranscriptionEngineStatus();
    else await checkRetranscribeEngines([engine]);
    drawRetranscribeWindow();
    return;
  }
  Object.assign(retranscribeWindow, { modelId, refusal: '' });
  const setUp = modelSetupRunner.add({ engine, modelId, operation: action.id === 'repair' ? 'repair' : 'install' });
  drawRetranscribeWindow();
  const { state, message, details } = await setUp;
  drawRetranscribeWindow();
  // The window says it itself, as long as it shows this model.
  if (retranscribeWindow?.rows.has(modelId) || state === 'cancelled') return;
  if (state === 'done') showAppToast(`${name} is ready.`, 'success');
  else showAppToast(message || `${name} could not be set up. Try again.`, 'error', undefined, { details });
}

/** Hands the choice to main. The window closes once the recording is in the queue, and stays when nothing was started. */
async function startRetranscription() {
  const open = retranscribeWindow;
  if (!open || open.starting) return;
  const { modelId, row } = getRetranscribeChoice();
  const meeting = findMeetingById(open.meetingId);
  if (row.state !== 'installed' || isTranscriptionRunning({ id: open.meetingId })) return;
  if (!meeting) {
    closeRetranscribeWindow();
    return;
  }
  const { selection, note } = window.transcriptionRetryHelpers.describeNewChoice(meeting, getTranscriptionRetryContext(), { modelId, language: open.language });
  Object.assign(open, { starting: true, refusal: '' });
  drawRetranscribeWindow();
  const isOpen = () => retranscribeWindow === open;
  try {
    const result = await runMeetingTranscription(meeting, {
      available: true, selection, note, runLabel: row.name, isNewChoice: true, isPartAccepted: open.isPartlyReadable,
    }, {
      shownAttemptId: open.shownAttemptId,
      takesFailure(error) {
        if (!isOpen()) return false;
        logFailedTranscription(error);
        open.refusal = window.transcriptionErrorHelpers.describeTranscriptionError(error, { lead: 'Couldn’t start transcription.', runLabel: row.name, inWindow: true }).message;
        return true;
      },
      // The window for the copy stands behind this one.
      saveCopy() {
        closeRetranscribeWindow({ isStarted: true });
        return openTranscriptExportForMeeting(open.meetingId);
      },
    });
    // Main refuses for a transcript that came meanwhile, and its message says to look at it first.
    const isNewer = getShownAttemptId(findMeetingById(open.meetingId)) !== open.shownAttemptId;
    if (isOpen() && (result || isNewer)) closeRetranscribeWindow({ isStarted: true });
  } finally {
    open.starting = false;
    if (isOpen()) drawRetranscribeWindow();
  }
}

/** The queue changed. The recording is in it now, so the page behind the window shows the rest. */
function followRetranscribedRecording() {
  const open = retranscribeWindow;
  if (!open) return;
  const job = transcriptionQueueState.jobs.find((item) => String(item.meetingId) === open.meetingId);
  if (open.starting && ['queued', 'active'].includes(job?.status)) closeRetranscribeWindow({ isStarted: true });
  else drawRetranscribeWindowSoon();
}
