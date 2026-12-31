/**
 * A question in the page, for answers that lose something. Unlike window.confirm it names both
 * answers on its buttons, starts on the safe one and leaves the page running, so a caller must
 * read its state again after the answer. One question is open at a time.
 */

/** The open question: `{ closedId, finish }`, or null. */
let openQuestionDialog = null;

function isQuestionDialogOpen() {
  return openQuestionDialog !== null;
}

/** Closes the open question with its safe answer. Does nothing when none is open. */
function closeQuestionDialog() {
  if (openQuestionDialog) openQuestionDialog.finish(openQuestionDialog.closedId);
}

function buildQuestionDialog({ title, subject, message, body: extra, actions }) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay question-dialog';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-labelledby', 'question-dialog-title');
  overlay.setAttribute('aria-describedby', 'question-dialog-text');

  const content = document.createElement('div');
  content.className = 'modal-content';
  const header = document.createElement('div');
  header.className = 'modal-header';
  const heading = document.createElement('h2');
  heading.id = 'question-dialog-title';
  heading.textContent = title;
  header.append(heading);

  const body = document.createElement('div');
  body.className = 'modal-body';
  body.id = 'question-dialog-text';
  const lines = [message].flat().filter(Boolean).map((text) => ['setting-description', text]);
  for (const [className, text] of [...(subject ? [['question-subject', subject]] : []), ...lines]) {
    const paragraph = document.createElement('p');
    paragraph.className = className;
    paragraph.append(text);
    body.append(paragraph);
  }
  if (extra) body.append(extra);

  const row = document.createElement('div');
  row.className = 'modal-actions';
  const buttons = actions.map((action) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `btn btn-${['primary', 'danger'].includes(action.kind) ? action.kind : 'secondary'}`;
    button.dataset.answer = action.id;
    button.textContent = action.label;
    row.append(button);
    return button;
  });

  content.append(header, body, row);
  overlay.append(content);
  return { overlay, buttons };
}

/**
 * Asks and resolves with the id of the chosen action. Escape, a click beside the dialog and
 * closeQuestionDialog() answer with `cancelId`, which must be the answer that loses nothing.
 * `actions` is `[{ id, label, kind }]` in the order shown; `kind` is 'secondary', 'primary' or
 * 'danger'. An action with `onPress` keeps the question open and gets its button. `message` is one text or a list of
 * paragraphs, each a text or an element. `subject` names what the question is
 * about, such as a recording, and stands above the message. `body` is an element of the caller below the
 * message, such as a box to tick. The focus starts on `focusId`. `closedId` is
 * for a caller that must tell closeQuestionDialog() from an answer of the person.
 */
function showQuestionDialog({ title, subject, message, body, actions, cancelId, focusId = cancelId, closedId = cancelId }) {
  closeQuestionDialog();
  const { overlay, buttons } = buildQuestionDialog({ title, subject, message, body, actions });
  const trigger = document.activeElement;
  if ([...document.body.children].some((el) => el.classList.contains('modal-overlay') && !el.classList.contains('hidden'))) {
    overlay.classList.add('over-modal');
  }
  const unlockBackground = lockBehindWindow(overlay);
  document.body.append(overlay);
  (buttons.find((button) => button.dataset.answer === focusId) || buttons[0])?.focus();

  return new Promise((resolve) => {
    // Read at the document: a click on the text takes the focus off the buttons, and no window
    // under the question may see the key.
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      entry.finish(cancelId);
    };
    const entry = {
      closedId,
      finish(answer) {
        if (openQuestionDialog !== entry) return;
        openQuestionDialog = null;
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        unlockBackground();
        if ((answer === cancelId || answer === closedId) && trigger?.isConnected && typeof trigger.focus === 'function' && !trigger.disabled) {
          trigger.focus();
        }
        resolve(answer);
      },
    };
    openQuestionDialog = entry;

    buttons.forEach((button) => {
      const { onPress } = actions.find((action) => action.id === button.dataset.answer);
      button.addEventListener('click', () => (onPress ? onPress(button) : entry.finish(button.dataset.answer)));
    });
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) entry.finish(cancelId);
    });
    document.addEventListener('keydown', onKey, true);
  });
}
