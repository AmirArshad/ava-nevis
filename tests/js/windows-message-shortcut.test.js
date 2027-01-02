'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('../../package.json');
const { SHORTCUT_NAME, addActivatorToShortcut } = require('../../src/main/windows-message-shortcut');

const CLSID = '{A7E2C4F1-9B83-4D2E-8F61-1C0A9E5B7D33}';
const EXE = 'C:\\Programs\\AvaNevis\\AvaNevis.exe';
const LINK = `C:\\Users\\a\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\${SHORTCUT_NAME}`;

/** What the app writes for a shortcut with these details. Without details there is no shortcut. */
function run(details, options = {}) {
  const written = [];
  const warnings = [];
  const shell = {
    readShortcutLink(link) { assert.equal(link, LINK); if (!details) throw new Error('missing'); return details; },
    writeShortcutLink(...args) { written.push(args); if (options.isRefused) throw new Error('refused'); return true; },
  };
  const isChanged = addActivatorToShortcut({
    shell, activatorClsid: CLSID, isPackaged: true, platform: 'win32', isStore: false, execPath: EXE,
    env: { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, logWarn: (...args) => warnings.push(args), ...options,
  });
  return { isChanged, written, warnings };
}

test('the shortcut has the name that the installer gives it', () => {
  assert.equal(SHORTCUT_NAME, `${build.nsis.shortcutName}.lnk`);
});

test('the shortcut of this app gets the activator, and only that is changed', () => {
  const { isChanged, written } = run({ target: EXE.toUpperCase(), toastActivatorClsid: '' });
  assert.equal(isChanged, true);
  assert.deepEqual(written, [[LINK, 'update', { target: EXE.toUpperCase(), toastActivatorClsid: CLSID }]]);
});

test('a shortcut that is ready, missing or of another copy stays as it is', () => {
  for (const details of [{ target: EXE, toastActivatorClsid: CLSID.toLowerCase() }, null, { target: 'D:\\Other\\AvaNevis.exe' }]) {
    assert.deepEqual(run(details), { isChanged: false, written: [], warnings: [] });
  }
});

test('only an installed Windows app outside the Store touches a shortcut', () => {
  for (const options of [{ platform: 'linux' }, { isPackaged: false }, { isStore: true }, { env: {} }]) {
    assert.deepEqual(run({ target: EXE }, options).written, []);
  }
});

test('a shortcut that cannot be written is a warning, and the app goes on', () => {
  const { isChanged, warnings } = run({ target: EXE }, { isRefused: true });
  assert.equal(isChanged, false);
  assert.equal(warnings.length, 1);
});
