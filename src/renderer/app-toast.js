// Short messages in the corner of the window. An error stays until it is dismissed or another error comes. Every
// other message goes by itself, unless it has details to read, and one that comes while an error is open stands
// under it, so none is lost.

const appToastView = createAppToastView();

/** One message with its own live region. The regions are there from the start, because only a change in them is read out. */
function createToastCard(role) {
  const card = document.createElement('div');
  card.className = 'app-toast-card';
  const text = document.createElement('p');
  text.className = 'app-toast-text';
  text.setAttribute('role', role);
  const extras = document.createElement('div');
  extras.className = 'app-toast-extras';
  card.append(text, extras);
  // `cameFrom` is the control that had the focus before the message took it. `onReplaced` belongs to the message shown.
  return { card, text, extras, timer: null, shown: 0, cameFrom: null, onReplaced: null };
}

function createAppToastView() {
  const root = document.getElementById('app-toast');
  if (!root) return null;
  // Each message is announced by its own region. The frame around both must not read it a second time.
  root.removeAttribute('role');
  root.removeAttribute('aria-live');
  root.hidden = false;
  const error = createToastCard('alert');
  const other = createToastCard('status');
  root.append(error.card, other.card);
  for (const slot of [error, other]) {
    slot.card.addEventListener('focusin', (event) => {
      if (event.relatedTarget && !root.contains(event.relatedTarget)) slot.cameFrom = event.relatedTarget;
    });
  }
  return { root, error, other };
}

function closeToastCard(slot) {
  const { root, error } = appToastView;
  const hadFocus = slot.card.contains(document.activeElement);
  clearTimeout(slot.timer);
  slot.shown += 1;
  slot.text.textContent = '';
  clearElement(slot.extras);
  slot.card.className = 'app-toast-card';
  root.classList.toggle('is-visible', root.querySelector('.is-shown') !== null);
  if (slot === error) document.removeEventListener('keydown', dismissErrorToastOnEscape);
  if (hadFocus) focusBackFromAbove(slot.cameFrom);
  slot.cameFrom = null;
  slot.onReplaced = null;
}

/** Closes the message that has the focus. Says whether there was one. */
function closeFocusedToast() {
  const slot = appToastView && [appToastView.error, appToastView.other].find((item) => item.card.contains(document.activeElement));
  if (slot) closeToastCard(slot);
  return Boolean(slot);
}

/** Escape closes an open error from everywhere, except where the key already means something else. */
function dismissErrorToastOnEscape(event) {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  // Over a window, window-lock.js closes the message that has the focus, and an error stays otherwise.
  if (isWindowOpen() || event.target?.closest?.('input, textarea, select, .modal-overlay, [role="dialog"], [role="menu"]')) return;
  closeToastCard(appToastView.error);
}

function createToastDismissButton(slot) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'app-toast-dismiss';
  button.title = 'Dismiss';
  button.setAttribute('aria-label', 'Dismiss message');
  const icon = createSvgElement('svg', {
    width: '12', height: '12', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.4', 'stroke-linecap': 'round', 'aria-hidden': 'true',
  });
  icon.appendChild(createSvgElement('path', { d: 'M5 5l14 14M19 5L5 19' }));
  button.appendChild(icon);
  button.addEventListener('click', () => closeToastCard(slot));
  return button;
}

/**
 * Shows a message. `durationMs` counts for everything but an error, which stays, and so does a lesser message with
 * `details`: the raw text of an error, for the Details view. `onReplaced` is called when another error takes the
 * place of this one, so nobody closed it. Returns a function that closes this message if it is still the one shown.
 */
function showAppToast(message, variant = 'info', durationMs = 4000, { details = '', onReplaced = null } = {}) {
  const text = stripIpcErrorPrefix(message);
  if (!text || !appToastView) {
    return () => {};
  }
  const { root, error, other } = appToastView;
  const isError = variant === 'error';
  const slot = isError ? error : other;
  const hadFocus = slot.card.contains(document.activeElement);

  clearTimeout(slot.timer);
  slot.shown += 1;
  const { shown } = slot;
  const replaced = slot.onReplaced;
  slot.onReplaced = isError ? onReplaced : null;
  slot.card.className = `app-toast-card is-shown${['warning', 'error', 'success'].includes(variant) ? ` is-${variant}` : ''}`;
  root.classList.add('is-visible');
  clearElement(slot.extras);
  slot.text.textContent = text;

  const close = () => {
    if (slot.shown === shown) closeToastCard(slot);
  };
  const detailsView = createErrorDetails(details);
  if (!isError && !detailsView) {
    slot.timer = setTimeout(close, durationMs);
    if (hadFocus) focusBackFromAbove(slot.cameFrom);
    return close;
  }
  // An error takes the place of a message that would only take attention from it.
  if (isError) closeToastCard(other);
  if (detailsView) slot.extras.append(detailsView);
  const dismiss = createToastDismissButton(slot);
  slot.extras.append(dismiss);
  if (hadFocus) dismiss.focus({ preventScroll: true });
  if (!isError) return close;
  // The same listener is never added twice.
  document.addEventListener('keydown', dismissErrorToastOnEscape);
  replaced?.();
  return close;
}

/** The text of the error that is open now, or ''. */
function getOpenErrorText() {
  return appToastView?.error.text.textContent || '';
}
