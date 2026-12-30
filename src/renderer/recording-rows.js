// One recording, one line: the same row in the lists of Home and History, with its hint and its menu for touch.

/** The same thing for the eye and for a screen reader, which would read "24:16" as a time of day. */
function createSeenAndHeard(tag, seen, heard) {
  const forTheEye = document.createElement(tag);
  forTheEye.textContent = seen;
  if (!heard) return [forTheEye];
  forTheEye.setAttribute('aria-hidden', 'true');
  const forTheEar = document.createElement('span');
  forTheEar.className = 'sr-only';
  forTheEar.textContent = heard;
  return [forTheEye, forTheEar];
}

/** The one hint and the one menu that all rows share. Both are drawn above the page, so that no list cuts them off. */
const recordingRowOverlay = { hint: null, hintRow: null, menu: null, menuButton: null, menuPlace: '' };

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

/** Opens the recording and its title for a new name. The title is there before the text, which can take long to read. */
async function renameRecordingFromRow(meetingId, open) {
  const isOpen = () => meetingIdsEqual(currentMeetingId, meetingId);
  const opened = open();
  if (!isOpen()) await opened;
  // A title that is already being typed stays.
  if (isOpen() && !isHistoryTitleEditorOpen()) document.getElementById('meeting-title-edit').click();
  await opened;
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

function setOrRemoveAttribute(element, name, value) {
  if (value) element.setAttribute(name, value);
  else element.removeAttribute(name);
}

/** Writes what a step of a running job changes: the state, the line under it, and what a retry or the pace says. */
function writeRecordingRowStep(item, row, tag) {
  const words = describeRecordingRow(row, tag);
  const state = item.querySelector('.recording-row-state');
  if (state) state.textContent = words.facts.at(-1);
  let line = item.querySelector('.recording-row-progress');
  if (Number.isFinite(row.percent) && row.status === 'active') {
    if (!line) {
      line = createRowSpan('recording-row-progress');
      line.setAttribute('aria-hidden', 'true');
      item.querySelector('.recording-row-end').after(line);
    }
    line.style.setProperty('--done', `${Math.max(0, Math.min(100, row.percent))}%`);
  } else {
    line?.remove();
  }
  if (!row.meetingId) return;
  const button = item.querySelector('.recording-row-open');
  button.setAttribute('aria-label', words.label);
  setOrRemoveAttribute(button, 'aria-description', row.pacingDetail);
  const action = item.querySelector('.recording-row-action');
  if (action) setOrRemoveAttribute(action, 'aria-description', row.pacingDetail);
  if (row.pacingDetail) {
    button.title = '';
    item.dataset.hint = [words.when, row.pacingDetail].filter(Boolean).join('\n');
  } else {
    button.title = [row.title, [words.when, tag?.shortLabel].filter(Boolean).join(' · ')].filter(Boolean).join('\n');
    delete item.dataset.hint;
  }
  if (recordingRowOverlay.hintRow !== item) return;
  if (item.dataset.hint) recordingRowOverlay.hint.textContent = item.dataset.hint;
  else hideRecordingRowHint();
}

/**
 * A running job says something new often, also between the press and the release of a button. Its row then stays the
 * same element, or the press would be lost. `before` and `now` are what a list keeps of a row: JSON with the row first.
 * Gives back false, and changes nothing, when anything else is different.
 */
function stepRecordingRow(item, before, now) {
  const [[rowBefore, ...restBefore], [row, ...rest]] = [before, now].map((says) => JSON.parse(says));
  if (rowBefore.status !== 'active' || row.status !== 'active') return false;
  const kept = (of, others) => JSON.stringify([{ ...of, chip: '', percent: null, phase: '', pacingDetail: '' }, others]);
  if (kept(rowBefore, restBefore) !== kept(row, rest)) return false;
  writeRecordingRowStep(item, row, getTagMeta(item.querySelector('.recording-tag-dot')?.dataset.tag));
  return true;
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
  if (!row.meetingId) return { button, end };

  button.type = 'button';
  button.addEventListener('click', () => { void open(); });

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
      job && { label: job.label, note: item.querySelector('.recording-row-action').getAttribute('aria-description'), run: job.run, disabled: busy },
      getRowRetranscribeEntry(row),
      !isWork && { label: 'Rename', run: rename },
      !isWork && { label: 'Delete', run: remove, isDanger: true },
    ].filter(Boolean));
  });
  more.setAttribute('aria-haspopup', 'menu');
  item.append(more);
  writeRecordingRowStep(item, row, tag);
  return { button, end };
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
  placeAtAnchor(hint, row);
}

/** Where the button of the menu stands, or '' when its row is gone or was drawn again. */
function getRowMenuPlace(button) {
  if (!button.isConnected) return '';
  const { left, top } = button.getBoundingClientRect();
  return `${left} ${top}`;
}

/** The same button in the row that took the place of the one the menu was opened from. */
function findRowMenuButton(button) {
  const idOf = (row) => row.dataset.meetingId || row.dataset.id;
  const id = idOf(button.closest('.recording-row'));
  return [...document.querySelectorAll('.recording-row')].find((row) => idOf(row) === id && row.checkVisibility())?.querySelector('.recording-row-more');
}

function closeRecordingRowMenu({ restoreFocus = false } = {}) {
  const { menu, menuButton } = recordingRowOverlay;
  if (!menuButton) return;
  recordingRowOverlay.menuButton = null;
  menuButton.setAttribute('aria-expanded', 'false');
  menu.hidePopover();
  if (restoreFocus) (menuButton.isConnected ? menuButton : findRowMenuButton(menuButton))?.focus({ preventScroll: true });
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
  Object.assign(recordingRowOverlay, { menuButton: button, menuPlace: getRowMenuPlace(button) });
  button.setAttribute('aria-expanded', 'true');
  menu.showPopover();
  placeAtAnchor(menu, button);
  // With nothing to choose, for example while a cancel runs, the menu itself takes the keys that close it.
  (menu.querySelector('button:not(:disabled)') || menu).focus();
}

function handleRecordingRowMenuKey(event) {
  const enabled = [...recordingRowOverlay.menu.querySelectorAll('button:not(:disabled)')];
  const items = enabled.length ? enabled : [recordingRowOverlay.menu];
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
  recordingRowOverlay.menu.tabIndex = -1;
  recordingRowOverlay.menu.addEventListener('keydown', handleRecordingRowMenuKey);

  const { menu } = recordingRowOverlay;
  const closeMenu = () => closeRecordingRowMenu({ restoreFocus: menu.contains(document.activeElement) });
  for (const list of [activityListEl, meetingList]) {
    list.addEventListener('pointerover', (event) => {
      if (event.pointerType !== 'touch') showRecordingRowHint(event.target.closest('[data-hint]'));
    });
    list.addEventListener('pointerleave', hideRecordingRowHint);
    list.addEventListener('focusin', (event) => {
      showRecordingRowHint(event.target.matches(':focus-visible') ? event.target.closest('[data-hint]') : null);
    });
    list.addEventListener('focusout', hideRecordingRowHint);
    // A list that is drawn again takes the row of the hint with it, and moves the button that the menu hangs at.
    new MutationObserver(() => {
      if (!recordingRowOverlay.hintRow?.isConnected) hideRecordingRowHint();
      const { menuButton, menuPlace } = recordingRowOverlay;
      if (menuButton && getRowMenuPlace(menuButton) !== menuPlace) closeMenu();
    }).observe(list, { childList: true });
  }
  const closeOutside = ({ target }) => {
    const { menuButton } = recordingRowOverlay;
    if (menuButton && !menu.contains(target) && !menuButton.contains(target)) closeRecordingRowMenu();
  };
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('focusin', closeOutside);
  const closeBoth = () => {
    hideRecordingRowHint();
    closeMenu();
  };
  window.addEventListener('scroll', (event) => { if (!menu.contains(event.target)) closeBoth(); }, true);
  window.addEventListener('resize', closeBoth);
}
