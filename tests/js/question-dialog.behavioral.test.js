'use strict';

/**
 * The question that replaces window.confirm where an answer loses something: what it shows, which
 * answer each way out gives, and that it leaves the page as it found it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const DISCARD = {
  title: 'Discard this recording?',
  message: 'The audio will be deleted. It cannot be recovered.',
  actions: [{ id: 'keep', label: 'Keep recording' }, { id: 'discard', label: 'Discard recording', kind: 'danger' }],
  cancelId: 'keep',
};

/** A page with one screen and, when asked for, an open window on it. */
function open({ openWindow = false } = {}) {
  const loaded = loadRendererPage();
  const { document, page } = loaded;
  const screen = document.createElement('div');
  const trigger = document.createElement('button');
  screen.append(trigger);
  document.body.append(screen);
  const other = document.createElement('div');
  other.className = openWindow ? 'modal-overlay' : 'modal-overlay hidden';
  document.body.append(other);
  trigger.focus();
  const ask = (options = DISCARD) => {
    const answer = page.showQuestionDialog(options);
    const dialog = document.body.children.at(-1);
    return { answer, dialog, buttons: dialog.querySelectorAll('button') };
  };
  return { ...loaded, screen, trigger, other, ask };
}

test('the question names both answers, starts on the safe one and holds the rest of the page still', async () => {
  const { document, page, screen, other, ask } = open();
  const { dialog, buttons } = ask();
  assert.equal(page.isQuestionDialogOpen(), true);
  assert.deepEqual([dialog.getAttribute('role'), dialog.getAttribute('aria-modal')], ['dialog', 'true']);
  assert.equal(document.body.querySelector(`#${dialog.getAttribute('aria-labelledby')}`).textContent, 'Discard this recording?');
  assert.equal(dialog.querySelector(`#${dialog.getAttribute('aria-describedby')}`).textContent, 'The audio will be deleted. It cannot be recovered.');
  assert.deepEqual(buttons.map((button) => [button.textContent, button.className]), [
    ['Keep recording', 'btn btn-secondary'], ['Discard recording', 'btn btn-danger'],
  ]);
  assert.equal(document.activeElement, buttons[0]);
  assert.deepEqual([screen.inert, other.inert, dialog.classList.contains('over-modal')], [true, true, false]);
});

test('each button answers with its own id, and the page is as it was', async () => {
  for (const [index, id] of [[0, 'keep'], [1, 'discard']]) {
    const { document, page, screen, other, trigger, ask } = open();
    const { answer, dialog, buttons } = ask();
    buttons[index].click();
    assert.equal(await answer, id);
    assert.equal(page.isQuestionDialogOpen(), false);
    assert.equal(document.body.children.includes(dialog), false);
    assert.deepEqual([screen.inert, other.inert], [false, false]);
    // The safe answer goes back to where the person was. The other one leaves the focus to the caller.
    assert.equal(document.activeElement === trigger, id === 'keep');
  }
});

test('Escape, a click beside the dialog and a close from the page all give the safe answer', async () => {
  // A click on the text of the question takes the focus off its buttons, so keys are read at the document.
  const ways = [
    (_, __, document) => { assert.equal(document.fire('keydown', { key: 'Escape' }).stopped, true); },
    ({ dialog }) => { dialog.fire('click'); },
    (_, page) => { page.closeQuestionDialog(); },
  ];
  for (const leave of ways) {
    const { page, document, ask } = open();
    const keys = () => document.listeners.filter((entry) => entry.type === 'keydown').length;
    const before = keys();
    const question = ask();
    leave(question, page, document);
    assert.equal(await question.answer, 'keep');
    assert.equal(page.isQuestionDialogOpen(), false);
    assert.equal(keys(), before, 'the question stops reading keys');
  }
});

test('a click inside the dialog that hits no button answers nothing', async () => {
  const { page, ask } = open();
  const { answer, dialog } = ask();
  let answered = false;
  answer.then(() => { answered = true; });
  dialog.fire('click', { target: dialog.children[0] });
  await settle();
  assert.deepEqual([answered, page.isQuestionDialogOpen()], [false, true]);
});

test('Tab stays inside the question, in both directions', () => {
  const { document, ask } = open();
  const { dialog, buttons } = ask({
    ...DISCARD,
    actions: [{ id: 'keep', label: 'Cancel' }, { id: 'copy', label: 'Save a copy first' }, { id: 'go', label: 'Replace transcript', kind: 'danger' }],
  });
  assert.equal(document.fire('keydown', { key: 'Tab', shiftKey: true }).defaultPrevented, true);
  assert.equal(document.activeElement, buttons[2]);
  assert.equal(document.fire('keydown', { key: 'Tab' }).defaultPrevented, true);
  assert.equal(document.activeElement, buttons[0]);
  // In the middle the browser moves the focus itself.
  assert.equal(document.fire('keydown', { key: 'Tab' }).defaultPrevented, false);
  // From outside the buttons, as after a click on the text, Tab goes to the first one.
  document.body.focus?.();
  dialog.focus();
  assert.equal(document.fire('keydown', { key: 'Tab' }).defaultPrevented, true);
  assert.equal(document.activeElement, buttons[0]);
});

test('what the question is about stands out above the text', () => {
  const { ask } = open();
  const { dialog } = ask({ ...DISCARD, subject: 'Standup', message: 'Your text edits will be lost.' });
  assert.deepEqual(dialog.querySelectorAll('p').map((line) => [line.textContent, line.className]), [
    ['Standup', 'question-subject'], ['Your text edits will be lost.', 'setting-description'],
  ]);
  assert.deepEqual(ask(DISCARD).dialog.querySelectorAll('p').map((line) => line.className), ['setting-description']);
});

test('several paragraphs are shown one by one, and the focus can start on another button', () => {
  const { document, ask } = open();
  const { dialog, buttons } = ask({ ...DISCARD, message: ['First.', '', 'Second.'], focusId: 'discard' });
  assert.deepEqual(dialog.querySelectorAll('p').map((paragraph) => paragraph.textContent), ['First.', 'Second.']);
  assert.equal(document.activeElement, buttons[1]);
});

test('over an open window the question is marked, and that window is not left inert', async () => {
  const { other, ask } = open({ openWindow: true });
  const { answer, dialog, buttons } = ask();
  assert.deepEqual([dialog.classList.contains('over-modal'), other.inert], [true, true]);
  buttons[0].click();
  await answer;
  assert.equal(other.inert, false);
});

test('a part of the page that was inert before stays inert afterwards', async () => {
  const { page, screen, ask } = open();
  screen.inert = true;
  const { answer } = ask();
  page.closeQuestionDialog();
  await answer;
  assert.equal(screen.inert, true);
});

test('a second question closes the first with its safe answer', async () => {
  const { document, page, ask } = open();
  const first = ask();
  const second = ask({ ...DISCARD, title: 'Replace this transcript?', cancelId: 'discard' });
  assert.equal(await first.answer, 'keep');
  assert.equal(page.isQuestionDialogOpen(), true);
  assert.equal(document.body.children.includes(first.dialog), false);
  page.closeQuestionDialog();
  assert.equal(await second.answer, 'discard');
  // A late click on a button of the closed question changes nothing.
  first.buttons[1].click();
  assert.equal(page.isQuestionDialogOpen(), false);
});
