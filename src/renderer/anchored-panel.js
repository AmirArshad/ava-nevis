// What opens over the page beside its button: where it stands, and how a panel opens and closes.

/**
 * Under the anchor, or above it where that has more room. It is drawn above everything, so no pane cuts it off, and it
 * scrolls inside itself where neither side has enough. `align: 'start'` begins at the start of the anchor, else it ends
 * at the end of it, or of `endAt`. It stays inside `within`, where that is given and wide enough. An anchor that is
 * scrolled out of the window counts as standing at its edge. In a window so low that too little would be left on either
 * side, it covers the anchor. It is never higher than its style allows.
 */
function placeAtAnchor(element, anchor, { align = 'end', endAt = anchor, within = null, gap = 4 } = {}) {
  const [edge, enough] = [8, 160];
  const anchorBox = anchor.getBoundingClientRect();
  const inWindow = (y) => Math.max(edge, Math.min(y, window.innerHeight - edge));
  const { scrollTop } = element;
  element.style.maxHeight = '';
  const height = element.offsetHeight;
  const width = element.offsetWidth;
  const pane = within?.getBoundingClientRect();
  const bounds = pane && pane.right - pane.left >= width + 2 * edge ? pane : { left: 0, right: window.innerWidth };
  const below = window.innerHeight - inWindow(anchorBox.bottom) - gap - edge;
  const above = inWindow(anchorBox.top) - gap - edge;
  const upwards = height > below && above > below;
  const covers = Math.max(above, below) < Math.min(height, enough);
  const room = Math.max(0, covers ? window.innerHeight - 2 * edge : (upwards ? above : below));
  const shown = Math.min(height, room);
  const top = upwards ? inWindow(anchorBox.top) - gap - shown : inWindow(anchorBox.bottom) + gap;
  const wanted = align === 'start' ? anchorBox.left : endAt.getBoundingClientRect().right - width;
  const last = Math.min(bounds.right, window.innerWidth) - edge - width;
  if (shown < height) element.style.maxHeight = `${room}px`;
  element.scrollTop = scrollTop;
  element.style.top = `${covers ? Math.max(edge, Math.min(top, window.innerHeight - edge - shown)) : top}px`;
  element.style.left = `${Math.max(edge, bounds.left + edge, Math.min(wanted, last))}px`;
}

/**
 * A panel over the page that `button` opens. It closes by the button, Escape, a press or a focus outside it, and when
 * its button moves or goes. Escape and the button give the focus back, to `endAt` where a narrow window hides the
 * button. `onClose` runs while the panel is still there.
 */
function createAnchoredPanel({ button, panel, align, endAt, within, onOpen = () => {}, onClose = () => {} }) {
  const state = { open: false, anchor: button, opener: button };
  panel.setAttribute('popover', 'manual');
  panel.classList.add('anchored-panel');
  // A click on its text keeps the focus here, so that Escape still closes it.
  panel.tabIndex = -1;
  panel.hidden = true;
  button.setAttribute('aria-controls', panel.id);
  button.setAttribute('aria-expanded', 'false');

  const isShown = (element) => element && element.isConnected !== false && element.checkVisibility?.() !== false;
  const place = () => {
    if (!state.open) return;
    placeAtAnchor(panel, state.anchor, { align, endAt, within: within?.() });
    // What is cut off can be scrolled by the keyboard: Tab goes into the panel first, and the arrow keys move it.
    panel.tabIndex = panel.scrollHeight > panel.clientHeight ? 0 : -1;
  };
  const close = ({ restoreFocus = false } = {}) => {
    if (!state.open) return;
    onClose();
    const { anchor, opener } = state;
    state.open = false;
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) [opener, anchor, endAt].find(isShown)?.focus({ preventScroll: true });
    panel.hidePopover?.();
    panel.hidden = true;
  };
  /**
   * `anchor` is another button that stands for the one of the panel, where that one is not shown. `opener` gets the
   * focus back when it is something else.
   */
  const open = ({ anchor = button, opener = anchor } = {}) => {
    if (state.open) return;
    Object.assign(state, { open: true, anchor, opener });
    button.setAttribute('aria-expanded', 'true');
    panel.hidden = false;
    panel.showPopover?.();
    place();
    onOpen();
  };
  const closeOnEscape = (event) => {
    if (event.key !== 'Escape' || !state.open || event.defaultPrevented) return;
    event.preventDefault();
    // The next Escape closes the recording on Home; this one is the panel's.
    event.stopPropagation();
    close({ restoreFocus: true });
  };
  button.addEventListener('click', () => { if (state.open) close({ restoreFocus: true }); else open(); });
  button.addEventListener('keydown', closeOnEscape);
  panel.addEventListener('keydown', closeOnEscape);

  const closeOutside = ({ target }) => {
    if (state.open && !panel.contains(target) && !button.contains(target) && !state.anchor.contains(target)) close();
  };
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('focusin', closeOutside);
  window.addEventListener('resize', () => {
    if (state.open && !isShown(state.anchor)) close({ restoreFocus: panel.contains(document.activeElement) });
    else place();
  });
  // It does not move with its button.
  window.addEventListener('scroll', (event) => {
    if (state.open && event.target.contains?.(state.anchor) && !panel.contains(event.target)) close({ restoreFocus: panel.contains(document.activeElement) });
  }, true);
  return { open, close, place, isOpen: () => state.open };
}
