// The "⋯" menu of the open recording. Its items are the buttons that do the work, so their state is nowhere twice:
// one that is disabled or hidden is not shown. This opens and closes the menu, and moves in it.

const recordingMenu = { button: null, list: null, open: false };

function getRecordingMenuItems() {
  return [...recordingMenu.list.querySelectorAll('[role="menuitem"]')].filter((item) => item.checkVisibility());
}

/** What stands beside the tabs or the title, and has no room there in a narrow pane. The style shows it only then. */
function createNarrowMenuItem(text) {
  const item = document.createElement('button');
  Object.assign(item, { type: 'button', className: 'recording-menu-narrow', tabIndex: -1, textContent: text });
  item.setAttribute('role', 'menuitem');
  return item;
}

/** Writes the items that stand for a button elsewhere: what that button says, and whether it is there. */
function writeRecordingMenuItems() {
  const tagged = Boolean(document.getElementById('meeting-tag-btn').dataset.tag);
  document.getElementById('recording-menu-tag').textContent = tagged ? 'Change tag' : 'Add tag';
  const speakers = document.getElementById('recording-menu-speakers');
  speakers.hidden = document.getElementById('history-speaker-toggle').hidden;
  speakers.textContent = `${document.getElementById('history-speaker-count').textContent}…`;
}

function openRecordingMenu() {
  const { button, list } = recordingMenu;
  closeActiveTagPopover();
  writeRecordingMenuItems();
  recordingMenu.open = true;
  button.setAttribute('aria-expanded', 'true');
  list.showPopover();
  placeAtAnchor(list, button);
  getRecordingMenuItems()[0]?.focus();
}

function closeRecordingMenu({ restoreFocus = false } = {}) {
  if (!recordingMenu.open) return;
  recordingMenu.open = false;
  recordingMenu.button.setAttribute('aria-expanded', 'false');
  recordingMenu.list.hidePopover();
  if (restoreFocus) recordingMenu.button.focus({ preventScroll: true });
}

/** The tags open at their button in the facts row, which can be scrolled out of sight. A scroll closes them. */
function openTagsFromTheMenu() {
  const pill = document.getElementById('meeting-tag-btn');
  pill.scrollIntoView({ block: 'nearest' });
  requestAnimationFrame(() => requestAnimationFrame(() => pill.click()));
}

/** Runs before the item's own listener: the menu closes first, and the focus is on something that stays. */
function chooseRecordingMenuItem(event) {
  const item = event.target.closest('[role="menuitem"]');
  if (!item) return;
  closeRecordingMenu({ restoreFocus: true });
  if (item.id === 'recording-menu-speakers') openHistorySpeakerPanel({ takeFocus: true });
  if (item.id === 'recording-menu-history') showOpenRecordingInHistory();
  if (item.id === 'recording-menu-rename') document.getElementById('meeting-title-edit').click();
  if (item.id === 'recording-menu-tag') openTagsFromTheMenu();
  // What this starts is shown, and stopped, on its own tab.
  if (item.id === 'regenerate-summary-btn') activateHistoryDetailTab('summary');
}

function handleRecordingMenuKey(event) {
  const items = getRecordingMenuItems();
  const decision = window.recordingStateHelpers.resolveRecordModeMenuKeyAction({
    key: event.key, itemCount: items.length, activeIndex: items.indexOf(document.activeElement), isOpen: recordingMenu.open,
  });
  if (decision.preventDefault) {
    event.preventDefault();
    // The next Escape closes the recording on Home; this one is the menu's.
    event.stopPropagation();
  }
  if (decision.action === 'close') closeRecordingMenu({ restoreFocus: decision.restoreFocus });
  else if (decision.action === 'focus') items[decision.focusIndex].focus();
}

/**
 * An item can come or go while the menu is open, for example when a text is read or a summary ends. The menu gets as high
 * as it needs to be, and the focus stays inside.
 */
function followRecordingButtons() {
  if (!recordingMenu.open) return;
  placeAtAnchor(recordingMenu.list, recordingMenu.button);
  const items = getRecordingMenuItems();
  const { activeElement } = document;
  if (items.includes(activeElement)) {
    activeElement.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (activeElement === document.body || recordingMenu.list.contains(activeElement)) items[0]?.focus();
}

function setupRecordingMenu() {
  const button = document.getElementById('recording-menu-btn');
  const list = document.getElementById('recording-menu');
  Object.assign(recordingMenu, { button, list });
  const speakers = createNarrowMenuItem('');
  speakers.id = 'recording-menu-speakers';
  const history = createNarrowMenuItem('Open in Library');
  history.id = 'recording-menu-history';
  list.prepend(speakers, history);

  button.addEventListener('click', () => {
    if (recordingMenu.open) closeRecordingMenu({ restoreFocus: true });
    else openRecordingMenu();
  });
  button.addEventListener('keydown', (event) => {
    if (recordingMenu.open) {
      handleRecordingMenuKey(event);
    } else if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      // A key that is still held after an item was chosen does not open the menu again.
      if (!event.repeat) openRecordingMenu();
    }
  });
  list.addEventListener('keydown', handleRecordingMenuKey);
  list.addEventListener('click', chooseRecordingMenuItem, true);
  // Not 'style' of the menu itself, which its place changes.
  const ownItems = new MutationObserver(followRecordingButtons);
  for (const item of list.children) ownItems.observe(item, { attributes: true, attributeFilter: ['disabled', 'hidden', 'style'] });
  const others = new MutationObserver(() => {
    if (!recordingMenu.open) return;
    writeRecordingMenuItems();
    followRecordingButtons();
  });
  others.observe(document.getElementById('history-speaker-toggle'), { attributes: true, attributeFilter: ['hidden'], childList: true, subtree: true });
  others.observe(document.getElementById('meeting-tag-btn'), { attributes: true, attributeFilter: ['data-tag'] });

  // A closed menu costs nothing: a scroll of any list in the window comes here.
  const closeOutside = (event) => {
    if (recordingMenu.open && !list.contains(event.target) && !button.contains(event.target)) closeRecordingMenu();
  };
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('focusin', closeOutside);
  // The menu does not move with its button.
  window.addEventListener('resize', () => {
    if (recordingMenu.open) closeRecordingMenu({ restoreFocus: list.contains(document.activeElement) });
  });
  window.addEventListener('scroll', (event) => {
    if (recordingMenu.open && event.target.contains?.(button)) closeRecordingMenu({ restoreFocus: list.contains(document.activeElement) });
  }, true);
  window.addEventListener('blur', () => closeRecordingMenu());
}
