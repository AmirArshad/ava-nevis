'use strict';

/** Messages in the corner of the window, and the Details view that they and other places use. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

function toasts() {
  const timers = [];
  const copied = [];
  const clipboard = { writeText: async (text) => { copied.push(text); } };
  const loaded = loadRendererPage({
    globals: {
      setTimeout: (run, ms) => timers.push({ run, ms }),
      clearTimeout: (id) => { if (id) timers[id - 1].run = () => {}; },
      navigator: { platform: 'Win32', userAgent: '', clipboard },
    },
  });
  const root = loaded.byId('app-toast');
  const region = (role) => root.querySelector(`[role="${role}"]`);
  const button = (name) => root.querySelectorAll('button').find((item) => item.textContent === name || item.getAttribute('aria-label') === name);
  return {
    ...loaded, root, region, button, timers, copied, clipboard,
    show: loaded.page.showAppToast,
    said: () => [region('alert').textContent, region('status').textContent],
    expire: () => timers.forEach((timer) => { const { run } = timer; timer.run = () => {}; run(); }),
    escape: (target = loaded.document.body, init = {}) => loaded.document.fire('keydown', { key: 'Escape', target, ...init }),
  };
}

test('an error stays until it is dismissed, and every other message goes by itself', () => {
  const { show, said, expire, button, root } = toasts();
  show('Saved.', 'success');
  assert.deepEqual([said(), root.classList.contains('is-visible')], [['', 'Saved.'], true]);
  expire();
  assert.deepEqual([said(), root.classList.contains('is-visible')], [['', ''], false]);
  show('It broke.', 'error', 10);
  expire();
  assert.deepEqual(said(), ['It broke.', '']);
  button('Dismiss message').click();
  assert.deepEqual([said(), root.classList.contains('is-visible')], [['', ''], false]);
});

test('a message is in one live region, and only the regions are live', () => {
  const { show, root, region } = toasts();
  assert.deepEqual([root.getAttribute('role'), root.getAttribute('aria-live'), root.hidden], [null, null, false]);
  const [alert, status] = [region('alert'), region('status')];
  show('It broke.', 'error', 4000, { details: 'raw' });
  assert.equal(root.querySelectorAll('[aria-live]').length, 0);
  assert.equal(alert.textContent, 'It broke.', 'the buttons and the details are not read out with it');
  show('Stopped.');
  assert.deepEqual([region('alert') === alert, region('status') === status], [true, true], 'the regions are never made anew');
});

test('a message that comes while an error is open does not take the error away', () => {
  const { show, said, expire } = toasts();
  show('It broke.', 'error');
  show('Stopped.', 'info');
  assert.deepEqual(said(), ['It broke.', 'Stopped.']);
  expire();
  assert.deepEqual(said(), ['It broke.', '']);
});

test('a lesser message with details stands under an open error with both, and stays until it is dismissed', () => {
  const { show, said, expire, escape, root, document } = toasts();
  const buttons = (label) => root.querySelectorAll('button').filter((item) => item.textContent === label || item.getAttribute('aria-label') === label);
  show('It broke.', 'error', undefined, { details: 'raw 2' });
  const before = document.createElement('button');
  document.body.append(before);
  before.focus();
  show('Missed.', 'warning', 10, { details: 'raw 1' });
  expire();
  assert.deepEqual(said(), ['It broke.', 'Missed.']);
  assert.ok(document.activeElement === before, 'it takes no focus');
  assert.deepEqual(root.querySelectorAll('pre').map((item) => item.textContent), ['raw 2', 'raw 1']);
  escape();
  assert.deepEqual(said(), ['', 'Missed.'], 'Escape closes the error');
  const [dismiss] = buttons('Dismiss message');
  root.fire?.('focusin', { target: dismiss, relatedTarget: before });
  dismiss.click();
  assert.deepEqual([said(), root.querySelectorAll('button').length], [['', ''], 0]);
  // The next one has none, and goes by itself again.
  show('Missed.', 'warning', 10, { details: 'raw 1' });
  buttons('Dismiss message')[0].focus();
  show('Stopped.', 'info');
  assert.equal(root.querySelectorAll('button').length, 0);
  expire();
  assert.deepEqual(said(), ['', '']);
});

test('an error takes the place of any message before it', () => {
  const { show, said } = toasts();
  show('No sound.', 'warning');
  show('First.', 'error');
  assert.deepEqual(said(), ['First.', '']);
  show('Second.', 'error');
  assert.deepEqual(said(), ['Second.', '']);
});

test('the timer or the close function of an older message does not close a newer one', () => {
  const { show, said, timers } = toasts();
  const closeFirst = show('First.', 'error');
  show('Second.', 'error');
  closeFirst();
  assert.deepEqual(said(), ['Second.', '']);
  show('One.');
  const older = timers.at(-1).run;
  show('Two.');
  older();
  assert.deepEqual(said(), ['Second.', 'Two.']);
});

test('Escape dismisses an error, but not where the key means something else', () => {
  const { show, said, escape, document } = toasts();
  show('It broke.', 'error');
  escape(document.createElement('input'));
  escape(document.body, { defaultPrevented: true });
  assert.equal(said()[0], 'It broke.');
  escape();
  assert.equal(said()[0], '');
  assert.equal(document.listeners.filter(({ type }) => type === 'keydown').length, 0, 'the page listens only while an error is open');
});

test('the focus goes back to where it was when an error is dismissed by keyboard', () => {
  const { show, button, document, root } = toasts();
  const before = document.createElement('button');
  before.focus();
  show('It broke.', 'error');
  assert.ok(document.activeElement === before, 'a message never takes the focus');
  root.children[0].fire('focusin', { relatedTarget: before });
  button('Dismiss message').focus();
  button('Dismiss message').click();
  assert.ok(document.activeElement === before);
});

test('a new error keeps the focus on the message when it was there', () => {
  const { show, button, document } = toasts();
  show('First.', 'error', 4000, { details: 'raw' });
  button('Details').focus();
  show('Second.', 'error');
  assert.ok(document.activeElement === button('Dismiss message'));
});

test('Details opens the raw text in place, and a message without details has no such button', () => {
  const { show, button, root } = toasts();
  show('It broke.', 'error');
  assert.equal(button('Details'), undefined);
  show('It broke.', 'error', 4000, { details: "EBUSY: 'C:\\Users\\mina\\a.wav'" });
  const toggle = button('Details');
  const raw = root.querySelector('pre');
  assert.deepEqual([toggle.getAttribute('aria-expanded'), raw.hidden, toggle.getAttribute('aria-controls')], ['false', true, raw.id]);
  toggle.click();
  assert.deepEqual([toggle.textContent, toggle.getAttribute('aria-expanded'), raw.hidden, raw.textContent],
    ['Hide details', 'true', false, "EBUSY: '~\\a.wav'"]);
  toggle.click();
  assert.deepEqual([toggle.textContent, toggle.getAttribute('aria-expanded'), raw.hidden], ['Details', 'false', true]);
});

test('Copy takes the text without the home folder, says so and keeps the focus', async () => {
  const { show, button, copied, expire } = toasts();
  show('It broke.', 'error', 4000, { details: '/home/mina/a.wav is locked' });
  const copy = button('Copy');
  copy.click();
  await settle();
  assert.deepEqual([copied, copy.textContent, copy.disabled], [['~/a.wav is locked'], '✓Copied', false]);
  expire();
  assert.equal(copy.textContent, 'Copy');
});

test('a copy that fails opens the text, so that it can be copied by hand', async () => {
  const { show, button, clipboard, root } = toasts();
  clipboard.writeText = async () => { throw new Error('denied'); };
  show('It broke.', 'error', 4000, { details: 'raw' });
  button('Copy').click();
  await settle();
  assert.deepEqual([root.querySelector('pre').hidden, button('Could not copy') !== undefined, button('Hide details') !== undefined], [false, true, true]);
});
