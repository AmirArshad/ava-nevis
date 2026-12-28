// The "Needs attention" block above History. It is made here, and it is not in the page while there is nothing to say.

/** At this width History stands in one column, and the block starts closed when it has more rows than this. */
const ATTENTION_NARROW_QUERY = '(max-width: 900px)';
const ATTENTION_ROWS_OPEN_WHEN_NARROW = 2;

/** An answer that says nothing. */
const NO_ATTENTION = Object.freeze({ captures: [], damagedList: null, missingAudio: [], keptInDoubt: null, leftOut: [] });

/**
 * `reply` is the last answer of main. `failures` holds what this page was told about its own attempts, by folder
 * name. `collapsed` is null until the user opens or closes the block, and is forgotten with the window.
 */
const historyAttention = {
  reply: null, request: 0, failures: new Map(), recoveringName: null, openKinds: new Set(), collapsed: null,
  view: { count: 0, rows: [] }, parts: null, rowCache: new Map(),
};

const attentionNarrowMedia = window.matchMedia?.(ATTENTION_NARROW_QUERY);
attentionNarrowMedia?.addEventListener?.('change', () => updateRecordingRecoveryBanner());

function isHistoryAttentionCollapsed() {
  return historyAttention.collapsed
    ?? Boolean(attentionNarrowMedia?.matches && historyAttention.view.rows.length > ATTENTION_ROWS_OPEN_WHEN_NARROW);
}

/** Asks main again. Main changes nothing for it, and waits for a scan that runs. */
async function refreshHistoryAttention() {
  if (typeof window.electronAPI?.getLibraryAttention !== 'function') return;
  historyAttention.request += 1;
  const { request } = historyAttention;
  let reply;
  try {
    reply = { ...NO_ATTENTION, ...await window.electronAPI.getLibraryAttention() };
  } catch (error) {
    console.warn('Could not check what needs attention:', error);
    // What was known before is still the best answer about everything else.
    reply = {
      ...NO_ATTENTION, ...historyAttention.reply,
      folderUnreadable: true, scanFailure: { message: window.errorMessageHelpers.rawErrorText(error) },
    };
  }
  if (request !== historyAttention.request) return;
  historyAttention.reply = reply;
  updateRecordingRecoveryBanner();
  if (typeof noteRecordingsForChat === 'function') noteRecordingsForChat();
}

function getRecoveringCaptureName() {
  if (historyAttention.recoveringName) return historyAttention.recoveringName;
  return recoveryState?.status === 'recovering'
    ? recoveryState.candidates?.[recoveryState.activeCandidateIndex]?.captureName ?? null : null;
}

/** Brings the block up to date with what is known. Rows that say the same stay the same elements. */
function renderHistoryAttention() {
  const tab = document.getElementById('history-tab');
  if (!tab || !historyAttention.reply) return;
  const view = window.attentionHelpers.buildAttentionView({
    reply: historyAttention.reply,
    formatBytes,
    titles: new Map(meetings.map((meeting) => [String(meeting.id), meeting.title])),
    failures: historyAttention.failures,
    recoveringName: getRecoveringCaptureName(),
    recoveryBlocked: recoveryActionBusy || recoveryState?.status === 'recovering' || recordingState !== 'idle',
    recentlyDeleted: window.recentlyDeletedHelpers.describeForAttention(recentlyDeleted.reply),
  });
  historyAttention.view = view;
  const focus = getHistoryAttentionFocus();
  if (view.count === 0) {
    historyAttention.parts?.section.remove();
    historyAttention.parts = null;
    historyAttention.rowCache.clear();
  } else {
    if (!historyAttention.parts) {
      historyAttention.parts = createHistoryAttentionParts();
      tab.prepend(historyAttention.parts.section);
    }
    const { toggle, count, list } = historyAttention.parts;
    const collapsed = isHistoryAttentionCollapsed();
    toggle.setAttribute('aria-expanded', String(!collapsed));
    count.textContent = view.count === 1 ? '1 item' : `${view.count} items`;
    count.hidden = !collapsed;
    list.hidden = collapsed;
    const rows = view.rows.map(getHistoryAttentionRow);
    if (rows.length !== list.children.length || rows.some((row, index) => row !== list.children[index])) {
      list.replaceChildren(...rows);
    }
    const keys = new Set(view.rows.map((row) => row.key));
    for (const key of historyAttention.rowCache.keys()) if (!keys.has(key)) historyAttention.rowCache.delete(key);
  }
  restoreHistoryAttentionFocus(focus);
}

function createHistoryAttentionParts() {
  const section = document.createElement('section');
  section.className = 'history-attention';
  const heading = document.createElement('h3');
  heading.className = 'history-attention-heading';
  heading.id = 'history-attention-heading';
  section.setAttribute('aria-labelledby', heading.id);
  const toggle = createAttentionToggle('heading', 'Needs attention', 'history-attention-list', () => {
    historyAttention.collapsed = !isHistoryAttentionCollapsed();
  });
  const count = document.createElement('span');
  count.className = 'history-attention-count';
  toggle.append(' ', count);
  heading.append(toggle);

  const folder = document.createElement('button');
  folder.type = 'button';
  folder.className = 'btn btn-secondary btn-small';
  folder.textContent = 'Open data folder';
  folder.dataset.attentionKey = 'open-folder';
  folder.addEventListener('click', openDataFolderFromAttention);

  const header = document.createElement('div');
  header.className = 'history-attention-header';
  header.append(heading, folder);
  const list = document.createElement('ul');
  list.className = 'history-attention-list';
  list.id = 'history-attention-list';
  // Read out once when a recovery fails. The row itself can be drawn again for other reasons.
  const live = document.createElement('p');
  live.className = 'sr-only';
  live.setAttribute('role', 'status');
  section.append(header, list, live);
  return { section, toggle, count, list, live };
}

function createAttentionToggle(key, label, controls, onToggle) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'history-attention-toggle';
  button.dataset.attentionKey = key;
  button.setAttribute('aria-controls', controls);
  button.textContent = label;
  button.addEventListener('click', () => {
    onToggle();
    // The banner of the page depends on what the block shows.
    updateRecordingRecoveryBanner();
  });
  return button;
}

/** The element of a row, made again only when it has something else to say. */
function getHistoryAttentionRow(row) {
  const open = row.items ? historyAttention.openKinds.has(row.kind) : null;
  const says = JSON.stringify([row, open]);
  const known = historyAttention.rowCache.get(row.key);
  if (known?.says === says) return known.element;
  const element = row.items ? createAttentionGroup(row, open) : createAttentionItem(row);
  historyAttention.rowCache.set(row.key, { says, element });
  return element;
}

function createAttentionGroup(row, open) {
  const element = document.createElement('li');
  element.className = 'history-attention-row';
  const list = document.createElement('ul');
  list.className = 'history-attention-group';
  list.id = `history-attention-${row.key}`;
  list.hidden = !open;
  if (open) list.append(...row.items.map(createAttentionItem));
  const toggle = createAttentionToggle(row.key, row.title, list.id, () => {
    if (open) historyAttention.openKinds.delete(row.kind);
    else historyAttention.openKinds.add(row.kind);
  });
  toggle.setAttribute('aria-expanded', String(open));
  element.append(toggle, list);
  return element;
}

function createAttentionItem(row) {
  const element = document.createElement('li');
  element.className = 'history-attention-row';
  element.classList.toggle('is-quiet', row.quiet);
  const words = document.createElement('div');
  words.className = 'history-attention-words';
  const addLine = (tag, className, text) => {
    const line = document.createElement(tag);
    line.className = className;
    line.textContent = text;
    words.append(line);
  };
  if (row.title) addLine('span', 'history-attention-title', row.title);
  if (row.facts.length > 0) addLine('span', 'history-attention-facts', row.facts.join(' · '));
  addLine('p', 'history-attention-text', row.text);
  if (row.failure) addLine('p', 'history-attention-failure', row.failure.message);
  const details = createErrorDetails(row.failure?.details || row.details);
  if (details) words.append(details);
  element.append(words);
  if (row.recover) element.append(createAttentionRecoverButton(row.recover));
  return element;
}

function createAttentionRecoverButton({ captureName, acceptMissingEnd, saveAgain = false, label, name, busy, disabled }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary btn-small history-attention-recover';
  button.dataset.attentionKey = `recover-${captureName}`;
  button.setAttribute('aria-label', name);
  if (busy) {
    // Not disabled: that would take the keyboard focus off the button of the running recovery.
    button.setAttribute('aria-disabled', 'true');
    const spinner = document.createElement('span');
    spinner.className = 'recording-recovery-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    button.append(spinner);
  }
  button.append(label);
  button.disabled = disabled;
  button.addEventListener('click', () => {
    if (!busy) void recoverFromAttention(captureName, acceptMissingEnd, saveAgain);
  });
  return button;
}

/** The control in the block that has the keyboard focus, or null when the focus is elsewhere. */
function getHistoryAttentionFocus() {
  const element = document.activeElement;
  if (!historyAttention.parts?.section.contains(element)) return null;
  return { element, key: element.dataset?.attentionKey };
}

/** Puts the focus back on the same item. One that is gone hands it to the heading, never to its neighbour. */
function restoreHistoryAttentionFocus(focus) {
  if (!focus) return;
  const { section, toggle } = historyAttention.parts || {};
  if (!section) {
    refreshHistory.focus({ preventScroll: true });
    return;
  }
  const same = section.contains(focus.element) ? focus.element
    : [...section.querySelectorAll('button')].find((button) => focus.key && button.dataset.attentionKey === focus.key && !button.disabled);
  const target = same || toggle;
  if (target !== document.activeElement) target.focus({ preventScroll: true });
}

/** Whether the rows of the block show every recording that the recovery banner speaks of. */
function doesHistoryAttentionShowRecovery() {
  const { candidates = [], failed = [], scanImportPending } = recoveryState || {};
  if (!historyAttention.parts || isHistoryAttentionCollapsed() || candidates.length === 0 || scanImportPending
    || failed.some((entry) => entry?.code === 'DISCOVERY_FAILED')
    || !document.getElementById('history-tab')?.classList.contains('active')) return false;
  const shown = window.attentionHelpers.listShownCaptures(historyAttention.view, historyAttention.openKinds);
  return candidates.every((candidate) => shown.has(candidate?.captureName));
}

/** Takes the outcome of a recovery into the block, before main is asked again. Without a name it was one of all. */
function noteAttentionRecovery(captureName, result) {
  if (captureName === null) {
    // Main says what became of each. What a row was told before is older than that.
    historyAttention.failures.clear();
  } else if (result?.success) {
    const { reply } = historyAttention;
    if (reply) historyAttention.reply = { ...reply, captures: reply.captures.filter((capture) => capture.folderName !== captureName) };
  } else {
    historyAttention.failures.set(captureName, { code: result?.code, message: result?.message });
  }
}

/** Whether the row of the recording is in sight, which says its failure. */
function isAttentionFailureShown(captureName) {
  return Boolean(historyAttention.parts) && !isHistoryAttentionCollapsed()
    && Boolean(document.getElementById('history-tab')?.classList.contains('active'))
    && window.attentionHelpers.listShownCaptures(historyAttention.view, historyAttention.openKinds).has(captureName);
}

/**
 * Recovers the one recording of a row, or of the banner when it offers to save one without its missing end.
 * With `saveAgain` it makes the lost file of a saved recording anew.
 */
async function recoverFromAttention(captureName, acceptMissingEnd = null, saveAgain = false) {
  if (recoveryActionBusy || recordingState !== 'idle') return;
  historyAttention.failures.delete(captureName);
  // The same sentence is spoken again only when it was gone in between.
  if (historyAttention.parts) historyAttention.parts.live.textContent = '';
  historyAttention.recoveringName = captureName;
  let result;
  try {
    result = await handleRecoverRecordingAction(captureName, acceptMissingEnd, saveAgain);
  } finally {
    historyAttention.recoveringName = null;
    updateRecordingRecoveryBanner();
  }
  if (!result) return;
  if (result.success) {
    showRecoveredRecording(result.audioPath, saveAgain);
    return;
  }
  const { message, details } = window.attentionHelpers.describeRecoveryFailure(result);
  // Without its row there is no other place that says it.
  if (!isAttentionFailureShown(captureName)) showAppToast(message, 'error', undefined, { details });
  else historyAttention.parts.live.textContent = message;
}

/** Opens the recording in the list, unless the user is doing something else by now. */
function showRecoveredRecording(audioPath, savedAgain) {
  showAppToast(savedAgain ? 'The recording was saved again.' : 'The recording was recovered. It is in History now.', 'success');
  const meeting = findMeetingByAudioFile(audioPath);
  const { activeElement } = document;
  const isWaiting = !activeElement || activeElement === document.body || activeElement === refreshHistory
    || historyAttention.parts?.section.contains(activeElement);
  if (!meeting || !isWaiting || !document.getElementById('history-tab')?.classList.contains('active')) return;
  void selectMeeting(meeting.id);
  [...meetingList.querySelectorAll('.meeting-item')]
    .find((item) => item.dataset.id === String(meeting.id))?.querySelector('.meeting-info')?.focus();
}

async function openDataFolderFromAttention() {
  let failure = null;
  try {
    const result = await window.electronAPI.openDataFolder();
    if (result?.success === false) failure = result;
  } catch (error) {
    failure = error;
  }
  if (!failure) return;
  const { message, details } = window.errorMessageHelpers.describeError(failure, {
    fallback: 'The data folder could not be opened. Try again.',
  });
  showAppToast(message, 'error', undefined, { details });
}
