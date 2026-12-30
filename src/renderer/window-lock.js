/**
 * One way for every window of the page to hold the rest of it still. Messages and the downloads
 * list carry data-over-windows in the HTML: they stand over windows and are never locked.
 */

/** Locks everything behind `windowElement`. Returns the function that unlocks exactly what this call locked. */
function lockBehindWindow(windowElement) {
  const locked = [...document.body.children]
    .filter((el) => el !== windowElement && !el.inert && !el.hasAttribute('data-over-windows'));
  locked.forEach((el) => { el.inert = true; });
  return () => { locked.splice(0).forEach((el) => { el.inert = false; }); };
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
