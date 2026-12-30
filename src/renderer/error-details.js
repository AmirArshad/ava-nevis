// The raw text of a failure, for a place that shows a plain sentence: "Details" opens it and "Copy" takes it along.

let errorDetailsCount = 0;

/**
 * Returns the view for a place to append under its sentence, or null when there is nothing to show. `details`
 * loses the home folder here too, so that no place can show or copy one.
 */
function createErrorDetails(details, label = 'Details') {
  const text = window.errorMessageHelpers.removePrivatePaths(details).trim();
  if (!text) return null;

  const view = document.createElement('div');
  view.className = 'error-details';

  const raw = document.createElement('pre');
  errorDetailsCount += 1;
  raw.id = `error-details-${errorDetailsCount}`;
  raw.className = 'error-details-text';
  // A long text scrolls, and the arrow keys only scroll what can have the focus.
  raw.tabIndex = 0;
  raw.setAttribute('role', 'region');
  raw.setAttribute('aria-label', 'Error details');
  raw.textContent = text;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'btn btn-small btn-secondary error-details-toggle';
  toggle.setAttribute('aria-controls', raw.id);
  const setOpen = (open) => {
    raw.hidden = !open;
    toggle.textContent = open ? `Hide ${label.toLowerCase()}` : label;
    toggle.setAttribute('aria-expanded', String(open));
  };
  setOpen(false);
  toggle.addEventListener('click', () => setOpen(raw.hidden));

  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'btn btn-small btn-secondary error-details-copy';
  copy.textContent = 'Copy';
  // The button is never disabled, because that would take the keyboard focus off it.
  const showResult = (label) => {
    setCopyButtonState(copy, label, false);
    setTimeout(() => setCopyButtonState(copy, 'Copy', false), COPY_SUCCESS_TIMEOUT_MS);
  };
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      showResult('Copied');
    } catch (error) {
      console.error('Failed to copy error details:', error);
      // The text can still be selected and copied by hand.
      setOpen(true);
      showResult('Could not copy');
    }
  });

  const actions = document.createElement('div');
  actions.className = 'error-details-actions';
  actions.append(toggle, copy);
  view.append(actions, raw);
  return view;
}

/** Puts the details under the element with the sentence, or takes them away. An open view stays open while its text stays. */
function setErrorDetailsAfter(el, details) {
  if (!el || !el.parentElement) return;
  const text = String(details || '');
  if (el.errorDetails?.text === text && el.errorDetails.view.parentElement) return;
  el.errorDetails?.view.remove();
  el.errorDetails = null;
  const view = createErrorDetails(text);
  if (!view) return;
  el.after(view);
  el.errorDetails = { text, view };
}

/** The line for the log: the sentence, and the raw text when the sentence leaves it out. */
function joinErrorDetails(message, details) {
  return details ? `${message} (${details})` : message;
}
