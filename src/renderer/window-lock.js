/**
 * One way for every window of the page to hold the rest of it still. Messages and the downloads
 * list carry data-over-windows in the HTML: they stand over windows and are never locked.
 */

/** The windows that hold the page, the newest last. Only that one can be used, and it lies on top. */
const pageLockWindows = [];
const elementsLockedByWindows = new Set();

/** Whether a window holds the page now. A question that comes by itself waits meanwhile, so that it interrupts nothing. */
function isPageLocked() {
  return pageLockWindows.length > 0;
}

function applyPageLock() {
  const newest = pageLockWindows.at(-1);
  // 10000 is the place of .modal-overlay. Messages begin at 10010.
  pageLockWindows.forEach((el, index) => { el.style.zIndex = String(10000 + Math.min(index, 9)); });
  for (const el of document.body.children) {
    const isLocked = Boolean(newest) && el !== newest && !el.hasAttribute('data-over-windows');
    if (isLocked && !el.inert) {
      el.inert = true;
      elementsLockedByWindows.add(el);
    } else if (!isLocked && elementsLockedByWindows.delete(el)) {
      el.inert = false;
    }
  }
}

/** After a window closed and gave the focus back: what it gave it to can be locked by the window that is left. */
function focusNewestWindow() {
  const newest = pageLockWindows.at(-1);
  if (newest && !newest.contains(document.activeElement) && !document.activeElement?.closest('[data-over-windows]')) focusBackFromAbove(null);
}

/**
 * Locks everything behind `windowElement`, another window too, until a newer one opens. Returns its unlock: whatever
 * the order in which windows close, the newest that is left can be used, and the page once none is.
 */
function lockBehindWindow(windowElement) {
  pageLockWindows.push(windowElement);
  applyPageLock();
  let isOpen = true;
  return () => {
    if (!isOpen) return;
    isOpen = false;
    pageLockWindows.splice(pageLockWindows.lastIndexOf(windowElement), 1);
    windowElement.style.zIndex = '';
    applyPageLock();
    if (isPageLocked()) queueMicrotask(focusNewestWindow);
    askWaitingRecoveryQuestion();
  };
}

function getOpenWindows() {
  return [...document.querySelectorAll('.modal-overlay')].filter((el) => !el.classList.contains('hidden'));
}

function isWindowOpen() {
  return getOpenWindows().length > 0;
}

/** Gives the focus back to `target`, or into the open window where that cannot be: never to something locked. */
function focusBackFromAbove(target) {
  if (target?.isConnected && !target.disabled && !target.closest('[inert], [hidden], .hidden')) {
    target.focus({ preventScroll: true });
    return;
  }
  const openWindow = getOpenWindows().filter((el) => !el.inert).pop();
  if (!openWindow) return;
  [...openWindow.querySelectorAll('button, select, input, summary, [tabindex]')]
    .find((el) => !el.disabled && el.getClientRects().length > 0)
    ?.focus({ preventScroll: true });
}

// Over a window, an Escape for the downloads list or for a message closes that, and not the window too.
// An open list goes first, wherever the focus is.
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !isWindowOpen()) return;
  if (downloadsIndicatorPopoverOpen) closeDownloadsPopover({ restoreFocus: true });
  else if (!closeFocusedToast()) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);
