'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  ACTIONS,
  getKeyboardShortcutAria,
  getKeyboardShortcutBindings,
  getKeyboardShortcutDisplay,
  hasExactShortcutModifiers,
  isEditableShortcutTarget,
  normalizeShortcutKey,
  resolveKeyboardShortcutAction,
  shouldSuppressKeyboardShortcut,
} = require('../../src/renderer/keyboard-shortcut-helpers');

function makeEvent(overrides = {}) {
  return {
    key: '',
    code: '',
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    getModifierState: () => false,
    target: { tagName: 'BODY' },
    ...overrides,
  };
}

test('bindings expose nine fixed actions with platform modifiers', () => {
  assert.deepEqual(
    [...ACTIONS].sort(),
    ['focus-history-search', 'goto-chat', 'goto-history', 'goto-record', 'goto-settings', 'next-segment', 'previous-segment', 'start-recording', 'stop-recording'].sort(),
  );
  assert.equal(getKeyboardShortcutDisplay('goto-record', { platform: 'win32' }), 'Ctrl+Shift+1');
  assert.equal(getKeyboardShortcutDisplay('goto-chat', { platform: 'win32' }), 'Ctrl+Shift+3');
  assert.equal(getKeyboardShortcutDisplay('goto-settings', { platform: 'darwin' }), 'Command+4');
  assert.equal(getKeyboardShortcutDisplay('goto-record', { platform: 'darwin' }), 'Command+1');
  assert.equal(getKeyboardShortcutDisplay('start-recording', { platform: 'linux' }), 'Ctrl+Shift+R');
  assert.equal(getKeyboardShortcutDisplay('stop-recording', { platform: 'darwin' }), 'Command+Shift+S');
  assert.equal(getKeyboardShortcutDisplay('focus-history-search', { platform: 'darwin' }), 'Command+F');
  assert.equal(getKeyboardShortcutDisplay('focus-history-search', { platform: 'win32' }), 'Ctrl+F');
  assert.equal(getKeyboardShortcutDisplay('focus-history-search', { platform: 'linux' }), 'Ctrl+F');
  assert.equal(getKeyboardShortcutAria('goto-chat', { platform: 'win32' }), 'Control+Shift+3');
  assert.equal(getKeyboardShortcutAria('goto-settings', { platform: 'darwin' }), 'Meta+4');
  assert.equal(getKeyboardShortcutAria('start-recording', { platform: 'win32' }), 'Control+Shift+R');
  assert.equal(getKeyboardShortcutAria('stop-recording', { platform: 'linux' }), 'Control+Shift+S');
  assert.equal(getKeyboardShortcutAria('goto-record', { platform: 'darwin' }), 'Meta+1');
  assert.equal(getKeyboardShortcutAria('start-recording', { platform: 'darwin' }), 'Meta+Shift+R');
  assert.equal(getKeyboardShortcutAria('focus-history-search', { platform: 'darwin' }), 'Meta+F');
  assert.equal(getKeyboardShortcutAria('focus-history-search', { platform: 'win32' }), 'Control+F');
  assert.equal(getKeyboardShortcutAria('focus-history-search', { platform: 'linux' }), 'Control+F');
  assert.doesNotMatch(getKeyboardShortcutAria('start-recording', { platform: 'win32' }), /Ctrl/);
  assert.doesNotMatch(getKeyboardShortcutAria('start-recording', { platform: 'darwin' }), /Command/);
  const bindings = getKeyboardShortcutBindings({ platform: 'win32' });
  // The sources come from Settings, so the shortcut names none.
  assert.equal(bindings.find(({ action }) => action === 'start-recording').label, 'Start recording');
  assert.equal(bindings.length, 9);
  assert.deepEqual(bindings.slice(-2).map(({ label, display }) => [label, display]), [['Previous segment', 'Alt+Up'], ['Next segment', 'Alt+Down']]);
  const searchBinding = bindings.find((b) => b.action === 'focus-history-search');
  assert.deepEqual(searchBinding, {
    action: 'focus-history-search',
    label: 'Search recordings',
    display: 'Ctrl+F',
  });
  for (const binding of bindings) {
    assert.ok(binding.action && binding.label && binding.display);
  }
});

test('command matching requires the exact platform modifier', () => {
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: 'KeyR', ctrlKey: true, shiftKey: true }), { platform: 'win32' }), 'start-recording');
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: 'KeyR', metaKey: true, shiftKey: true }), { platform: 'darwin' }), 'start-recording');
  // Wrong modifier for platform.
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: 'KeyR', metaKey: true, shiftKey: true }), { platform: 'win32' }), null);
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: 'KeyR', ctrlKey: true, shiftKey: true }), { platform: 'darwin' }), null);
  // Extra modifiers rejected.
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: 'KeyR', ctrlKey: true, shiftKey: true, altKey: true }), { platform: 'win32' }), null);
  assert.equal(hasExactShortcutModifiers(makeEvent({ ctrlKey: true, shiftKey: true }), { platform: 'win32' }), true);
  assert.equal(hasExactShortcutModifiers(makeEvent({ ctrlKey: true, shiftKey: true, altKey: true }), { platform: 'win32' }), false);
});

test('Alt with an arrow steps through the segments on every system, and only without another key', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    const resolve = (overrides) => resolveKeyboardShortcutAction(makeEvent({ altKey: true, ...overrides }), { platform });
    assert.equal(resolve({ code: 'ArrowUp' }), 'previous-segment');
    assert.equal(resolve({ key: 'ArrowDown' }), 'next-segment');
    for (const other of [{ altKey: false }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { repeat: true }]) assert.equal(resolve({ code: 'ArrowUp', ...other }), null);
  }
  assert.equal(getKeyboardShortcutDisplay('previous-segment', { platform: 'darwin' }), 'Option+Up');
  assert.equal(getKeyboardShortcutDisplay('next-segment', { platform: 'linux' }), 'Alt+Down');
  assert.equal(getKeyboardShortcutAria('previous-segment', { platform: 'darwin' }), 'Alt+ArrowUp');
  assert.equal(getKeyboardShortcutAria('next-segment', { platform: 'win32' }), 'Alt+ArrowDown');
});

test('command matching rejects repeats, composition, handled events, and AltGraph', () => {
  const base = { code: 'KeyR', ctrlKey: true, shiftKey: true };
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ ...base, repeat: true }), { platform: 'win32' }), null);
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ ...base, isComposing: true }), { platform: 'win32' }), null);
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ ...base, keyCode: 229 }), { platform: 'win32' }), null);
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ ...base, defaultPrevented: true }), { platform: 'win32' }), null);
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ ...base, getModifierState: (name) => name === 'AltGraph' }), { platform: 'win32' }), null);
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ ...base, key: 'AltGraph' }), { platform: 'win32' }), null);
});

test('command matching normalizes case and shifted number rows', () => {
  assert.equal(normalizeShortcutKey({ code: '', key: 'r' }), 'KeyR');
  assert.equal(normalizeShortcutKey({ code: '', key: 'R' }), 'KeyR');
  assert.equal(normalizeShortcutKey({ code: '', key: '!' }), 'Digit1');
  assert.equal(normalizeShortcutKey({ code: 'Digit1', key: '!' }), 'Digit1');
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: 'Digit1', ctrlKey: true, shiftKey: true, key: '!' }), { platform: 'win32' }), 'goto-record');
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: '', key: '3', ctrlKey: true, shiftKey: true }), { platform: 'win32' }), 'goto-chat');
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: '', key: '$', ctrlKey: true, shiftKey: true }), { platform: 'win32' }), 'goto-settings');
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: '', key: '1', ctrlKey: true, shiftKey: true }), { platform: 'win32' }), 'goto-record');
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: 'KeyS', key: 's', ctrlKey: true, shiftKey: true }), { platform: 'linux' }), 'stop-recording');
  assert.equal(resolveKeyboardShortcutAction(makeEvent({ code: 'KeyS', key: 'S', ctrlKey: true, shiftKey: true }), { platform: 'linux' }), 'stop-recording');
});

test('suppression covers editables, menus, and dialogs', () => {
  assert.equal(isEditableShortcutTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'SELECT' }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'BODY' }), false);
  assert.equal(shouldSuppressKeyboardShortcut(makeEvent({ target: { tagName: 'INPUT' } })), true);
  assert.equal(shouldSuppressKeyboardShortcut(makeEvent(), { isMenuOpen: true }), true);
  assert.equal(shouldSuppressKeyboardShortcut(makeEvent(), { isDialogOpen: true }), true);
  assert.equal(shouldSuppressKeyboardShortcut(makeEvent({ target: { tagName: 'BODY' } })), false);
});

test('renderer loads keyboard shortcuts before app.js with a unique global', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html'), 'utf8');
  const scriptSrcs = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(scriptSrcs.includes('keyboard-shortcut-helpers.js'));
  assert.ok(scriptSrcs.indexOf('keyboard-shortcut-helpers.js') < scriptSrcs.indexOf('app.js'));
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'keyboard-shortcut-helpers.js'), 'utf8');
  assert.match(source, /root\.keyboardShortcutHelpers\s*=/);
});

test('macOS navigation uses Command with unshifted number keys', () => {
  for (let i = 1; i <= 4; i++) {
    const event = makeEvent({ code: `Digit${i}`, metaKey: true });
    assert.equal(resolveKeyboardShortcutAction(event, { platform: 'darwin' }), ['goto-record', 'goto-history', 'goto-chat', 'goto-settings'][i - 1]);
    assert.equal(resolveKeyboardShortcutAction({ ...event, shiftKey: true }, { platform: 'darwin' }), null);
  }
});

test('History search shortcut resolves Cmd+F on macOS and Ctrl+F on Windows/Linux without Shift', () => {
  assert.equal(normalizeShortcutKey({ code: '', key: 'f' }), 'KeyF');
  assert.equal(normalizeShortcutKey({ code: '', key: 'F' }), 'KeyF');

  assert.equal(
    resolveKeyboardShortcutAction(makeEvent({ code: 'KeyF', key: 'f', metaKey: true }), { platform: 'darwin' }),
    'focus-history-search',
  );
  assert.equal(
    resolveKeyboardShortcutAction(makeEvent({ code: '', key: 'f', ctrlKey: true }), { platform: 'win32' }),
    'focus-history-search',
  );
  assert.equal(
    resolveKeyboardShortcutAction(makeEvent({ code: 'KeyF', key: 'f', ctrlKey: true }), { platform: 'linux' }),
    'focus-history-search',
  );

  // Reject Shift, wrong platform modifier, and Alt.
  assert.equal(
    resolveKeyboardShortcutAction(makeEvent({ code: 'KeyF', metaKey: true, shiftKey: true }), { platform: 'darwin' }),
    null,
  );
  assert.equal(
    resolveKeyboardShortcutAction(makeEvent({ code: 'KeyF', ctrlKey: true, shiftKey: true }), { platform: 'win32' }),
    null,
  );
  assert.equal(
    resolveKeyboardShortcutAction(makeEvent({ code: 'KeyF', ctrlKey: true }), { platform: 'darwin' }),
    null,
  );
  assert.equal(
    resolveKeyboardShortcutAction(makeEvent({ code: 'KeyF', metaKey: true }), { platform: 'win32' }),
    null,
  );
  assert.equal(
    resolveKeyboardShortcutAction(makeEvent({ code: 'KeyF', ctrlKey: true, altKey: true }), { platform: 'linux' }),
    null,
  );
});
