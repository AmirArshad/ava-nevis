// The view of Recently Deleted. It takes the place of the open recording in History and is made here when it opens.

/** On the pane of the open recording while the view stands there instead. */
const RECENTLY_DELETED_OPEN_CLASS = 'shows-recently-deleted';
/** For messages of two sentences. */
const RECENTLY_DELETED_LONG_TOAST_MS = 8000;

/**
 * `reply` is the last list of main, kept while the view is closed. `running` is the key of the button whose
 * action runs, and `historyRow` the way in under the list of History. `isHistoryKnown` is false until History
 * was read once: before that nothing says that a recording is not in it. `asking` is true while a question of the view
 * is open. `fromSettings` is the button in Settings
 * that opened the view.
 */
const recentlyDeleted = {
  reply: null, request: 0, running: null, parts: null, view: null, says: '', rowCache: new Map(), historyRow: null,
  isHistoryKnown: false, fromSettings: null, dismissError: null, asking: false,
};

function isRecentlyDeletedOpen() {
  return recentlyDeleted.parts !== null;
}

/** Opens the view, also from another tab, and asks main for the list. "Back" leads to `fromSettings`, if that opened it. */
function openRecentlyDeleted({ fromSettings = null } = {}) {
  if (!document.getElementById('history-tab')?.classList.contains('active')) activateTab('history');
  if (!isRecentlyDeletedOpen()) {
    // The player is out of sight from here on, so nothing may go on playing in it.
    stopSpeakerPreview?.();
    document.getElementById('audio-player')?.pause?.();
    // A failure from before says nothing about now.
    if (!window.recentlyDeletedHelpers.isList(recentlyDeleted.reply)) recentlyDeleted.reply = null;
    recentlyDeleted.parts = createRecentlyDeletedParts();
    const pane = document.querySelector('.history-content');
    pane.append(recentlyDeleted.parts.section);
    pane.classList.add(RECENTLY_DELETED_OPEN_CLASS);
    markRecordingBehindRecentlyDeleted(false);
    markRecentlyDeletedRow();
    renderRecentlyDeleted();
  }
  recentlyDeleted.fromSettings = fromSettings;
  const { section, heading, back } = recentlyDeleted.parts;
  back.textContent = fromSettings ? 'Back to Settings' : 'Back to History';
  back.classList.toggle('leads-to-settings', fromSettings !== null);
  heading.focus({ preventScroll: true });
  // In the narrow layout the view stands below the list.
  if (section.getBoundingClientRect().top >= meetingList.getBoundingClientRect().bottom) {
    section.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
  }
  return refreshRecentlyDeleted();
}

/** Closes the view, so that the open recording is in sight again. A focus in it goes to the search field. */
function closeRecentlyDeleted() {
  if (!isRecentlyDeletedOpen()) return;
  // Its question would stand over another page, and still delete.
  if (recentlyDeleted.asking) closeQuestionDialog();
  const hadFocus = recentlyDeleted.parts.section.contains(document.activeElement);
  recentlyDeleted.parts.section.remove();
  document.querySelector('.history-content').classList.remove(RECENTLY_DELETED_OPEN_CLASS);
  Object.assign(recentlyDeleted, { parts: null, view: null, says: '', fromSettings: null });
  recentlyDeleted.rowCache.clear();
  markRecordingBehindRecentlyDeleted(true);
  markRecentlyDeletedRow();
  if (hadFocus) document.getElementById('meeting-search')?.focus();
}

function leaveRecentlyDeleted() {
  const { fromSettings } = recentlyDeleted;
  closeRecentlyDeleted();
  if (!fromSettings) return;
  activateTab('settings');
  fromSettings.focus();
}

/** The recording whose details stand behind the view is not the one that is shown. */
function markRecordingBehindRecentlyDeleted(isShown) {
  for (const item of meetingList.querySelectorAll('.meeting-item')) {
    markOpenMeetingRow(item, isShown && currentMeetingId !== null && item.dataset.id === String(currentMeetingId));
  }
}

/** The row in History looks like an open recording while the view is open. */
function markRecentlyDeletedRow() {
  const { historyRow } = recentlyDeleted;
  if (!historyRow) return;
  historyRow.button.classList.toggle('selected', isRecentlyDeletedOpen());
  if (isRecentlyDeletedOpen()) historyRow.button.setAttribute('aria-current', 'true');
  else historyRow.button.removeAttribute('aria-current');
}

/** Shows the row in History while main says that Recently Deleted holds something. */
function renderRecentlyDeletedRow() {
  const says = window.recentlyDeletedHelpers.describeHistoryRow(recentlyDeleted.reply);
  if (!says) {
    const hadFocus = recentlyDeleted.historyRow?.button === document.activeElement;
    recentlyDeleted.historyRow?.button.remove();
    recentlyDeleted.historyRow = null;
    if (hadFocus) document.getElementById('meeting-search').focus();
    return;
  }
  if (!recentlyDeleted.historyRow) {
    recentlyDeleted.historyRow = createRecentlyDeletedLink();
    document.getElementById('meeting-list').after(recentlyDeleted.historyRow.button);
    markRecentlyDeletedRow();
  }
  recentlyDeleted.historyRow.title.textContent = says.title;
  recentlyDeleted.historyRow.count.textContent = says.count;
  // The size is inside too, with what it means.
  recentlyDeleted.historyRow.button.title = says.facts;
  recentlyDeleted.historyRow.button.setAttribute('aria-label', `${says.title}, ${says.facts}`);
}

function createRecentlyDeletedLink() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'recently-deleted-link';
  const title = createRecentlyDeletedLine('span', 'recently-deleted-link-title', '');
  const count = createRecentlyDeletedLine('span', 'recently-deleted-link-count', '');
  button.append(title, count, createRecentlyDeletedChevron());
  button.addEventListener('click', () => void openRecentlyDeleted());
  return { button, title, count };
}

function createRecentlyDeletedChevron() {
  const icon = createSvgElement('svg', {
    width: '12', height: '12', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: 'recently-deleted-chevron', 'aria-hidden': 'true',
  });
  icon.append(createSvgElement('polyline', { points: '9 6 15 12 9 18' }));
  return icon;
}

/**
 * Asks main for the list, also while the view is closed. Returns what main said, even when a newer request
 * overtook it.
 */
async function refreshRecentlyDeleted() {
  recentlyDeleted.request += 1;
  const { request } = recentlyDeleted;
  let reply;
  try {
    reply = await window.electronAPI.listRecentlyDeleted();
  } catch (error) {
    reply = { success: false, message: window.errorMessageHelpers.rawErrorText(error) };
  }
  if (!window.recentlyDeletedHelpers.isList(reply)) console.warn('Could not read Recently Deleted:', reply?.code, reply?.message);
  if (request === recentlyDeleted.request) {
    recentlyDeleted.reply = reply;
    renderRecentlyDeleted();
    renderRecentlyDeletedRow();
    markCitationsInRecentlyDeleted();
    // Needs attention names the recordings here that cannot be read.
    updateRecordingRecoveryBanner();
  }
  return reply;
}

/** After History was read. The same recording can have been cited, deleted and restored. */
function noteHistoryForRecentlyDeleted() {
  recentlyDeleted.isHistoryKnown = true;
  markCitationsInRecentlyDeleted();
}

/** Says in every citation of the open chat whether its recording is here and not in History. */
function markCitationsInRecentlyDeleted() {
  const { CITATION_LABEL, listOnlyHere } = window.recentlyDeletedHelpers;
  const ids = recentlyDeleted.isHistoryKnown ? listOnlyHere(recentlyDeleted.reply, meetings) : new Set();
  for (const pill of document.getElementById('chat-messages')?.querySelectorAll('.chat-citation-pill') || []) {
    const isHere = ids.has(pill.dataset.meetingId);
    const state = pill.querySelector('.chat-citation-state');
    if (isHere === Boolean(state)) continue;
    pill.classList.toggle('is-in-recently-deleted', isHere);
    // A name of its own says "Open", which such a citation does not do. Without one the text is the name.
    const hasName = pill.hasAttribute('aria-label');
    if (isHere) {
      const label = document.createElement('span');
      label.className = 'chat-citation-state';
      label.textContent = ` · ${CITATION_LABEL}`;
      if (hasName) label.dataset.nameBefore = pill.getAttribute('aria-label');
      pill.append(label);
    } else {
      state.remove();
    }
    if (hasName) {
      pill.title = isHere ? pill.textContent : state.dataset.nameBefore;
      pill.setAttribute('aria-label', pill.title);
    }
  }
}

/** Brings the view up to date with what is known. Rows that say the same stay the same elements. */
function renderRecentlyDeleted() {
  const { parts, reply, request } = recentlyDeleted;
  if (!parts) return;
  const focus = getRecentlyDeletedFocus();
  const view = window.recentlyDeletedHelpers.buildRecentlyDeletedView(reply);
  recentlyDeleted.view = view;
  // A failure is drawn again each time, so that it is also read out each time.
  const says = JSON.stringify([view, view.state === 'failed' ? request : null]);
  if (says !== recentlyDeleted.says) {
    recentlyDeleted.says = says;
    parts.intro.textContent = view.intro;
    parts.intro.hidden = !view.intro;
    parts.deleteAll.hidden = !view.canDeleteAll;
    parts.body.replaceChildren(...createRecentlyDeletedBody(view));
  }
  markRecentlyDeletedBusy();
  if (focus) focusInRecentlyDeleted(focus);
}

function createRecentlyDeletedBody(view) {
  if (view.state !== 'list') return [createRecentlyDeletedNote(view)];
  const rows = view.entries.map(getRecentlyDeletedRow);
  const tokens = new Set(view.entries.map(({ token }) => token));
  for (const token of recentlyDeleted.rowCache.keys()) if (!tokens.has(token)) recentlyDeleted.rowCache.delete(token);
  const parts = [];
  if (rows.length > 0) {
    const list = document.createElement('ul');
    list.className = 'recently-deleted-list';
    list.append(...rows);
    parts.push(list);
  }
  if (view.unreadable) parts.push(createRecentlyDeletedLine('p', 'recently-deleted-unreadable', view.unreadable, 'unreadable'));
  return parts;
}

/** A line of text. With a `key` it can take the focus, but Tab passes it. */
function createRecentlyDeletedLine(tag, className, text, key = '') {
  const line = document.createElement(tag);
  line.className = className;
  line.textContent = text;
  if (key) {
    line.tabIndex = -1;
    line.dataset.recentlyDeletedKey = key;
  }
  return line;
}

function createRecentlyDeletedButton(key, className, label, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `btn ${className} btn-small`;
  button.textContent = label;
  button.dataset.recentlyDeletedKey = key;
  button.addEventListener('click', () => void onClick());
  return button;
}

/** A button that changes something. It does nothing while such an action runs. */
function createRecentlyDeletedAction(key, className, label, onAction) {
  const button = createRecentlyDeletedButton(key, `${className} recently-deleted-action`, label, () => {
    if (recentlyDeleted.running === null) void onAction(button);
  });
  return button;
}

function createRecentlyDeletedParts() {
  const section = document.createElement('section');
  section.className = 'recently-deleted';
  const back = createRecentlyDeletedButton('back', 'recently-deleted-back', '', leaveRecentlyDeleted);
  const heading = createRecentlyDeletedLine('h2', 'recently-deleted-heading', 'Recently Deleted', 'heading');
  heading.id = 'recently-deleted-heading';
  section.setAttribute('aria-labelledby', heading.id);
  const deleteAll = createRecentlyDeletedAction('delete-all', 'btn-danger', 'Delete all', deleteAllFromRecentlyDeleted);
  const header = document.createElement('div');
  header.className = 'recently-deleted-header';
  header.append(heading, deleteAll);
  const intro = createRecentlyDeletedLine('p', 'recently-deleted-intro', '');
  const body = document.createElement('div');
  section.append(back, header, intro, body);
  return { section, back, heading, deleteAll, intro, body };
}

/** What stands in the place of the list while there is none: it loads, it failed or it is empty. */
function createRecentlyDeletedNote({ state, title, text, details }) {
  const note = document.createElement('div');
  note.className = `recently-deleted-note is-${state}`;
  const words = document.createElement('div');
  if (state === 'failed') words.setAttribute('role', 'alert');
  if (title) words.append(createRecentlyDeletedLine('h3', 'recently-deleted-note-title', title, 'note'));
  words.append(createRecentlyDeletedLine('p', 'recently-deleted-note-text', text));
  note.append(words);
  if (state === 'failed') {
    note.append(createRecentlyDeletedButton('retry', 'btn-secondary', 'Retry', refreshRecentlyDeleted));
    const detailsView = createErrorDetails(details);
    if (detailsView) note.append(detailsView);
  }
  return note;
}

/** The element of an entry, made again only when it has something else to say. */
function getRecentlyDeletedRow(entry) {
  const says = JSON.stringify(entry);
  const known = recentlyDeleted.rowCache.get(entry.token);
  if (known?.says === says) return known.element;
  const element = createRecentlyDeletedRow(entry);
  recentlyDeleted.rowCache.set(entry.token, { says, element });
  return element;
}

function createRecentlyDeletedRow(entry) {
  const { token, title, facts, spokenFacts, restoreName, deleteName } = entry;
  const row = document.createElement('li');
  row.className = 'recently-deleted-row';
  const words = document.createElement('div');
  words.className = 'recently-deleted-words';
  const name = createRecentlyDeletedLine('h3', 'recently-deleted-title', title, `title-${token}`);
  name.setAttribute('dir', 'auto');
  const line = createRecentlyDeletedLine('p', 'recently-deleted-facts', '');
  line.append(...createSeenAndHeard('span', facts, spokenFacts));
  words.append(name, line);
  const restore = createRecentlyDeletedAction(`restore-${token}`, 'btn-secondary', 'Restore',
    (button) => restoreFromRecentlyDeleted(entry, button));
  restore.setAttribute('aria-label', restoreName);
  const remove = createRecentlyDeletedAction(`delete-${token}`, 'btn-danger', 'Delete now',
    (button) => deleteFromRecentlyDeleted(entry, button));
  remove.setAttribute('aria-label', deleteName);
  const actions = document.createElement('div');
  actions.className = 'recently-deleted-actions';
  actions.append(restore, remove);
  row.append(words, actions);
  for (const element of [name, restore, remove]) element.dataset.token = token;
  return row;
}

/** While an action runs no other can start. Its own button only looks disabled, because it keeps the focus. */
function markRecentlyDeletedBusy() {
  const { parts, running } = recentlyDeleted;
  for (const button of parts.section.querySelectorAll('.recently-deleted-action')) {
    const isOwn = button.dataset.recentlyDeletedKey === running;
    button.disabled = running !== null && !isOwn;
    if (isOwn) button.setAttribute('aria-disabled', 'true');
    else button.removeAttribute('aria-disabled');
  }
}

/** Where the focus is in the view, or null when it is elsewhere. `order` is the order of the entries at this time. */
function getRecentlyDeletedFocus(element = document.activeElement) {
  if (!recentlyDeleted.parts?.section.contains(element)) return null;
  const { recentlyDeletedKey: key, token } = element.dataset;
  return { element, key, token, order: (recentlyDeleted.view?.entries || []).map((entry) => entry.token) };
}

/**
 * Puts the focus back on the same item. An entry that is gone hands it to the title of the next one, or of the
 * one before it: Enter must not delete the neighbour.
 */
function focusInRecentlyDeleted({ element, key, token, order }) {
  const { parts, view } = recentlyDeleted;
  if (!parts) return;
  const { section, heading } = parts;
  const withKey = (wanted) => [...section.querySelectorAll('[data-recently-deleted-key]')]
    .find((item) => item.dataset.recentlyDeletedKey === wanted && !item.hidden && !item.disabled);
  let target = section.contains(element) && !element.hidden && !element.disabled ? element : key && withKey(key);
  if (!target && token) {
    const next = window.recentlyDeletedHelpers.findNextEntry(order, token, view.entries.map((entry) => entry.token));
    target = next && withKey(`title-${next}`);
  }
  // Without entries the line that says so.
  target ||= view.entries.length === 0 && (withKey('note') || withKey('unreadable'));
  target ||= heading;
  if (target !== document.activeElement) target.focus({ preventScroll: section.contains(element) });
}

/** Asks before something is deleted. A no gives the focus back, also when the row was drawn again meanwhile. */
async function askInRecentlyDeleted({ title, message, confirm }, button) {
  const focus = getRecentlyDeletedFocus(button);
  recentlyDeleted.asking = true;
  const answer = await showQuestionDialog({
    title,
    message,
    actions: [{ id: 'cancel', label: 'Cancel', kind: 'secondary' }, { id: 'delete', label: confirm, kind: 'danger' }],
    cancelId: 'cancel',
  });
  recentlyDeleted.asking = false;
  // Another question may have taken the place of this one.
  if (!isQuestionDialogOpen() && focus) focusInRecentlyDeleted(focus);
  return answer === 'delete' && recentlyDeleted.running === null;
}

function showRecentlyDeletedFailure({ message, details }) {
  addLog(joinErrorDetails(message, details), 'error');
  recentlyDeleted.dismissError = showAppToast(message, 'error', undefined, { details });
}

/** Takes entries that main no longer has out of the list, before main is asked again. */
function dropFromRecentlyDeleted(tokens) {
  const { reply } = recentlyDeleted;
  if (!window.recentlyDeletedHelpers.isList(reply)) return;
  recentlyDeleted.reply = { ...reply, entries: reply.entries.filter(({ token }) => !tokens.includes(token)) };
}

/**
 * Runs one action of the view. `action` is 'restore', 'delete' or 'deleteAll', `entries` what it is about.
 * `onDone(reply)` tells what happened and returns the tokens that are gone.
 */
async function runInRecentlyDeleted({ action, entries, button, call, onDone }) {
  recentlyDeleted.dismissError?.();
  recentlyDeleted.dismissError = null;
  recentlyDeleted.running = button.dataset.recentlyDeletedKey;
  renderRecentlyDeleted();
  let reply;
  let failure = null;
  let isListRead = false;
  try {
    reply = await call();
    if (reply?.success !== true) failure = window.recentlyDeletedHelpers.describeRefusal(action, entries, reply);
  } catch (error) {
    // Main gave no answer. Only the list can say whether the entries are still there.
    failure = window.recentlyDeletedHelpers.describeBrokenCall(action, entries, error, await refreshRecentlyDeleted());
    isListRead = true;
  }
  recentlyDeleted.running = null;
  if (failure) showRecentlyDeletedFailure(failure);
  else dropFromRecentlyDeleted(onDone(reply));
  renderRecentlyDeleted();
  if (!isListRead) await refreshRecentlyDeleted();
}

async function restoreFromRecentlyDeleted(entry, button) {
  await runInRecentlyDeleted({
    action: 'restore',
    entries: [entry],
    button,
    call: async () => {
      try {
        return await window.electronAPI.restoreRecentlyDeleted({ token: entry.token });
      } finally {
        // Also after a failure, because a call that broke off can have restored it. A list that was asked for
        // before is older than this change.
        clearInFlightQueueHistoryRefresh();
        void loadMeetingHistory();
      }
    },
    onDone: (reply) => {
      const said = window.recentlyDeletedHelpers.describeRestored({ ...reply, title: reply.title ?? entry.title });
      showAppToast(said, 'success', reply.filesRenamed ? RECENTLY_DELETED_LONG_TOAST_MS : undefined);
      return [entry.token];
    },
  });
}

async function deleteFromRecentlyDeleted(entry, button) {
  const question = window.recentlyDeletedHelpers.buildDeleteQuestion(entry);
  if (!await askInRecentlyDeleted(question, button)) return;
  await runInRecentlyDeleted({
    action: 'delete',
    entries: [entry],
    button,
    call: () => window.electronAPI.deleteRecentlyDeleted({ token: entry.token }),
    onDone: (reply) => {
      const said = window.recentlyDeletedHelpers.describeDeleted(entry.title, reply);
      showAppToast(said, 'info', reply.filesLeft > 0 ? RECENTLY_DELETED_LONG_TOAST_MS : undefined);
      return [entry.token];
    },
  });
}

async function deleteAllFromRecentlyDeleted(button) {
  // The entries of the question. The list can be another one by the time of the answer.
  const { entries, unreadable } = recentlyDeleted.reply;
  const question = window.recentlyDeletedHelpers.buildDeleteAllQuestion({ entries, unreadable });
  if (!await askInRecentlyDeleted(question, button)) return;
  await runInRecentlyDeleted({
    action: 'deleteAll',
    entries,
    button,
    call: () => window.electronAPI.deleteAllRecentlyDeleted({ tokens: question.tokens }),
    onDone: (reply) => {
      const said = window.recentlyDeletedHelpers.describeDeletedAll(reply, entries);
      if (said?.failed) showRecentlyDeletedFailure(said);
      else if (said) showAppToast(said.message, 'info', reply.filesLeft > 0 ? RECENTLY_DELETED_LONG_TOAST_MS : undefined);
      return [...reply.deleted, ...reply.missing];
    },
  });
}
