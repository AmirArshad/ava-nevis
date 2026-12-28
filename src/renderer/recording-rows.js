// One recording, one line: the same row in the lists of Home and History, with its hint and its menu for touch.

/** The one hint and the one menu that all rows share. Both are drawn above the page, so that no list cuts them off. */
const recordingRowOverlay = { hint: null, hintRow: null, menu: null, menuButton: null };

const ROW_ICONS = Object.freeze({
  rename: ['M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'],
  delete: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
});

function createRowIcon(name) {
  const svg = createSvgElement('svg', {
    width: '14', height: '14', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': name === 'more' ? '3' : '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  });
  for (const d of ROW_ICONS[name]) svg.appendChild(createSvgElement('path', { d }));
  return svg;
}

function createRowSpan(className, text = '') {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = text;
  return span;
}

function createRowIconButton(name, className, title, label, onPress) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `recording-row-icon ${className}`;
  button.title = title;
  button.setAttribute('aria-label', label);
  button.appendChild(createRowIcon(name));
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    onPress(button);
  });
  return button;
}

/** What can be done about the transcription of a row, or null. */
function getRowTranscriptionAction(row, busy) {
  if (row.actions.includes('cancel')) {
    return { label: busy ? 'Cancelling…' : 'Cancel', name: 'Cancel transcription', run: () => void cancelActivityTranscription(row.meetingId) };
  }
  if (!row.actions.includes('retry')) return null;
  const first = row.status === 'waits_for_user' && !row.hasTranscript;
  return { label: first ? 'Transcribe' : 'Retry', name: first ? 'Transcribe' : 'Retry transcription', run: () => void retryActivityTranscription(row.meetingId) };
}

/** Opens the recording and its title for a new name. */
async function renameRecordingFromRow(meetingId, open) {
  await open();
  if (meetingIdsEqual(currentMeetingId, meetingId)) document.getElementById('meeting-title-edit').click();
}

/** The words of a row: what stands in it, and what a screen reader says. */
function describeRecordingRow(row, tag) {
  const { formatRecordingDate, formatRecordingTime, formatShortLength, formatSpokenLength } = window.formatters;
  const day = formatRecordingDate(row.dateIso);
  const time = formatRecordingTime(row.dateIso);
  const state = ['ready', 'completed'].includes(row.status) ? '' : row.chip.replace(' · ', ' ');
  const length = formatShortLength(row.recordingLength);
  return {
    time,
    facts: [row.status === 'active' || row.status === 'recording' ? '' : day, state || length].filter(Boolean),
    label: [row.title, tag?.shortLabel, state, [day, time].filter(Boolean).join(' '), formatSpokenLength(row.recordingLength)].filter(Boolean).join(', '),
    when: [[day, time].filter(Boolean).join(', '), length].filter(Boolean).join(' · '),
  };
}

/**
 * Fills `item` with the row. `open` shows the recording; a running capture has no recording yet, so its row opens
 * nothing. `names` are the classes that the two lists find the parts by.
 */
function fillRecordingRow(item, row, { open, tag = null, busy = false, names }) {
  const words = describeRecordingRow(row, tag);
  item.classList.add('recording-row');
  const button = document.createElement(row.meetingId ? 'button' : 'div');
  button.className = `recording-row-open ${row.meetingId ? names.open : ''}`.trim();
  const title = document.createElement('div');
  title.className = `recording-row-title ${names.title}`;
  title.setAttribute('dir', 'auto');
  title.textContent = row.title;
  button.append(title);

  const end = document.createElement('div');
  end.className = 'recording-row-end';
  const facts = createRowSpan('recording-row-facts');
  // The button says all of it.
  if (row.meetingId) facts.setAttribute('aria-hidden', 'true');
  if (tag) {
    const dot = createRowSpan('recording-tag-dot');
    dot.dataset.tag = tag.slug;
    facts.append(dot);
  }
  words.facts.forEach((text, index) => {
    const isLast = index === words.facts.length - 1;
    facts.append(createRowSpan(isLast ? `recording-row-state is-${row.status}` : 'recording-row-day', text));
  });
  end.append(facts);
  item.append(button, end);
  if (Number.isFinite(row.percent) && row.status === 'active') {
    const line = createRowSpan('recording-row-progress');
    line.setAttribute('aria-hidden', 'true');
    line.style.setProperty('--done', `${Math.max(0, Math.min(100, row.percent))}%`);
    item.append(line);
  }
  if (!row.meetingId) return { button, end };

  button.type = 'button';
  button.setAttribute('aria-label', words.label);
  button.addEventListener('click', () => { void open(); });
  if (row.pacingDetail) {
    button.setAttribute('aria-description', row.pacingDetail);
    item.dataset.hint = [words.when, row.pacingDetail].filter(Boolean).join('\n');
  } else {
    button.title = [row.title, [words.when, tag?.shortLabel].filter(Boolean).join(' · ')].filter(Boolean).join('\n');
  }

  const actions = document.createElement('div');
  actions.className = 'recording-row-actions';
  const job = getRowTranscriptionAction(row, busy);
  const isWork = row.actions.includes('cancel');
  if (job) {
    const act = document.createElement('button');
    act.type = 'button';
    act.className = `recording-row-action ${names.action}`;
    act.textContent = job.label;
    act.setAttribute('aria-label', `${busy ? job.label : job.name}: ${row.title}`);
    if (row.pacingDetail) act.setAttribute('aria-description', row.pacingDetail);
    act.disabled = busy;
    act.addEventListener('click', (event) => { event.stopPropagation(); job.run(); });
    actions.append(act);
  } else {
    actions.append(createRowSpan('recording-row-time', words.time));
  }
  const rename = () => void renameRecordingFromRow(row.meetingId, open);
  const remove = () => void deleteMeetingHandler(row.meetingId, row.title);
  if (!isWork) {
    actions.append(
      createRowIconButton('rename', 'recording-row-rename', 'Rename', `Rename "${row.title}"`, rename),
      createRowIconButton('delete', names.delete, 'Delete', `Delete "${row.title}"`, remove),
    );
  }
  end.append(actions);
  const more = createRowIconButton('more', 'recording-row-more', 'More actions', `More actions for "${row.title}"`, (from) => {
    openRecordingRowMenu(from, [
      job && { label: job.label, note: row.pacingDetail, run: job.run, disabled: busy },
      { label: 'Rename', run: rename },
      { label: 'Delete', run: remove, isDanger: true },
    ].filter(Boolean));
  });
  more.setAttribute('aria-haspopup', 'menu');
  item.append(more);
  return { button, end };
}

/** Under the anchor, or above it where that has more room, with its end at the end of the anchor. */
function placeRowOverlay(element, anchor) {
  const [gap, edge] = [4, 8];
  const place = anchor.getBoundingClientRect();
  element.style.maxHeight = '';
  const below = window.innerHeight - place.bottom - gap - edge;
  const above = place.top - gap - edge;
  const upwards = element.offsetHeight > below && above > below;
  element.style.maxHeight = `${upwards ? above : below}px`;
  element.style.top = `${upwards ? place.top - gap - element.offsetHeight : place.bottom + gap}px`;
  element.style.left = `${Math.max(edge, place.right - element.offsetWidth)}px`;
}

function hideRecordingRowHint() {
  if (!recordingRowOverlay.hintRow) return;
  recordingRowOverlay.hintRow = null;
  recordingRowOverlay.hint.hidePopover();
}

function showRecordingRowHint(row) {
  if (recordingRowOverlay.hintRow === row) return;
  hideRecordingRowHint();
  if (!row || recordingRowOverlay.menuButton) return;
  const { hint } = recordingRowOverlay;
  hint.textContent = row.dataset.hint;
  recordingRowOverlay.hintRow = row;
  hint.showPopover();
  placeRowOverlay(hint, row);
}

function closeRecordingRowMenu({ restoreFocus = false } = {}) {
  const { menu, menuButton } = recordingRowOverlay;
  if (!menuButton) return;
  recordingRowOverlay.menuButton = null;
  menuButton.setAttribute('aria-expanded', 'false');
  menu.hidePopover();
  if (restoreFocus && menuButton.isConnected) menuButton.focus({ preventScroll: true });
}

function openRecordingRowMenu(button, entries) {
  const isOpen = recordingRowOverlay.menuButton === button;
  closeRecordingRowMenu({ restoreFocus: isOpen });
  if (isOpen) return;
  hideRecordingRowHint();
  const { menu } = recordingRowOverlay;
  menu.setAttribute('aria-label', button.getAttribute('aria-label'));
  menu.replaceChildren(...entries.map(({ label, note, run, disabled, isDanger }) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.tabIndex = -1;
    item.setAttribute('role', 'menuitem');
    item.disabled = Boolean(disabled);
    if (isDanger) item.className = 'is-danger';
    item.append(createRowSpan('', label));
    if (note) item.append(createRowSpan('recording-row-menu-note', note));
    item.addEventListener('click', () => {
      closeRecordingRowMenu({ restoreFocus: true });
      run();
    });
    return item;
  }));
  recordingRowOverlay.menuButton = button;
  button.setAttribute('aria-expanded', 'true');
  menu.showPopover();
  placeRowOverlay(menu, button);
  menu.querySelector('button:not(:disabled)')?.focus();
}

function handleRecordingRowMenuKey(event) {
  const items = [...recordingRowOverlay.menu.querySelectorAll('button:not(:disabled)')];
  const decision = window.recordingStateHelpers.resolveRecordModeMenuKeyAction({
    key: event.key, itemCount: items.length, activeIndex: items.indexOf(document.activeElement), isOpen: true,
  });
  if (decision.preventDefault) {
    event.preventDefault();
    // An Escape closes the menu and not the recording as well.
    event.stopPropagation();
  }
  if (decision.action === 'close') closeRecordingRowMenu({ restoreFocus: decision.restoreFocus });
  else if (decision.action === 'focus') items[decision.focusIndex].focus();
}

function setupRecordingRows() {
  const make = (id, role) => {
    const element = document.createElement('div');
    element.id = id;
    element.setAttribute('role', role);
    element.setAttribute('popover', 'manual');
    document.body.append(element);
    return element;
  };
  // The button of the row describes the same, so a screen reader is not told twice.
  recordingRowOverlay.hint = make('recording-row-hint', 'presentation');
  recordingRowOverlay.hint.setAttribute('aria-hidden', 'true');
  recordingRowOverlay.menu = make('recording-row-menu', 'menu');
  recordingRowOverlay.menu.addEventListener('keydown', handleRecordingRowMenuKey);

  for (const list of [activityListEl, meetingList]) {
    list.addEventListener('pointerover', (event) => {
      if (event.pointerType !== 'touch') showRecordingRowHint(event.target.closest('[data-hint]'));
    });
    list.addEventListener('pointerleave', hideRecordingRowHint);
    list.addEventListener('focusin', (event) => {
      showRecordingRowHint(event.target.matches(':focus-visible') ? event.target.closest('[data-hint]') : null);
    });
    list.addEventListener('focusout', hideRecordingRowHint);
    // A list that is drawn again takes the row of the hint with it.
    new MutationObserver(() => { if (!recordingRowOverlay.hintRow?.isConnected) hideRecordingRowHint(); }).observe(list, { childList: true });
  }
  const { menu } = recordingRowOverlay;
  const closeOutside = ({ target }) => {
    const { menuButton } = recordingRowOverlay;
    if (menuButton && !menu.contains(target) && !menuButton.contains(target)) closeRecordingRowMenu();
  };
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('focusin', closeOutside);
  const closeBoth = (event) => {
    if (menu.contains(event.target)) return;
    hideRecordingRowHint();
    closeRecordingRowMenu();
  };
  window.addEventListener('scroll', closeBoth, true);
  window.addEventListener('resize', closeBoth);
}
