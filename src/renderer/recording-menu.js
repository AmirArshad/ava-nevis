// The "⋯" menu of the open recording. Its items are the buttons that do the work, so their state is nowhere twice:
// one that is disabled or hidden is not shown. This opens and closes the menu, and moves in it.

const recordingMenu = { button: null, list: null, open: false };

function getRecordingMenuItems() {
  return [...recordingMenu.list.querySelectorAll('[role="menuitem"]')].filter((item) => item.checkVisibility());
}

/** Under the button, or above it where that has more room. It is drawn above everything, so no pane cuts it off. */
function placeRecordingMenu() {
  const { button, list } = recordingMenu;
  const gap = 4;
  const edge = 8;
  const anchor = button.getBoundingClientRect();
  list.style.maxHeight = '';
  const height = list.offsetHeight;
  const below = window.innerHeight - anchor.bottom - gap - edge;
  const above = anchor.top - gap - edge;
  const upwards = height > below && above > below;
  const room = upwards ? above : below;
  list.style.maxHeight = `${room}px`;
  list.style.top = `${upwards ? anchor.top - gap - Math.min(height, room) : anchor.bottom + gap}px`;
  list.style.left = `${Math.max(edge, anchor.right - list.offsetWidth)}px`;
}

function openRecordingMenu() {
  const { button, list } = recordingMenu;
  closeActiveTagPopover();
  const tagged = Boolean(document.getElementById('meeting-tag-btn').dataset.tag);
  document.getElementById('recording-menu-tag').textContent = tagged ? 'Change tag' : 'Add tag';
  recordingMenu.open = true;
  button.setAttribute('aria-expanded', 'true');
  list.showPopover();
  placeRecordingMenu();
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
  if (item.id === 'recording-menu-rename') document.getElementById('meeting-title-edit').click();
  if (item.id === 'recording-menu-tag') openTagsFromTheMenu();
  // What these two start is shown, and stopped, on their own tab.
  if (item.id === 'retry-transcription-btn') activateHistoryDetailTab('transcript');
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

/** An item can go while the menu is open, for example when a summary ends. The focus does not go with it. */
function keepRecordingMenuFocus() {
  if (!recordingMenu.open) return;
  const items = getRecordingMenuItems();
  const { activeElement } = document;
  if (items.includes(activeElement)) return;
  if (activeElement === document.body || recordingMenu.list.contains(activeElement)) items[0]?.focus();
}

/**
 * "Retry transcription" is an item of the menu when the recording has a transcript, and stands where the transcript
 * will be when it has none.
 */
function placeRetryButton(button, inMenu) {
  const strip = document.getElementById('transcript-retry');
  const list = document.getElementById('recording-menu');
  if (!button || !strip || !list) return;
  strip.classList.toggle('is-kept', inMenu);
  strip.parentElement?.classList.toggle('is-missing-transcript', !inMenu);
  if (inMenu === (button.parentElement === list)) return;
  if (inMenu) {
    list.insertBefore(button, list.querySelector('[role="separator"]'));
    button.setAttribute('role', 'menuitem');
    button.tabIndex = -1;
  } else {
    strip.prepend(button);
    button.removeAttribute('role');
    button.removeAttribute('tabindex');
  }
}

function setupRecordingMenu() {
  const button = document.getElementById('recording-menu-btn');
  const list = document.getElementById('recording-menu');
  Object.assign(recordingMenu, { button, list });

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
  new MutationObserver(keepRecordingMenuFocus)
    .observe(list, { subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden', 'style'] });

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
