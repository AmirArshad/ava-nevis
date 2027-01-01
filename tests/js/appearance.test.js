'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createAppearance, WINDOW_GROUND } = require('../../src/main/appearance');
const { readRendererFile } = require('./renderer-source-helpers');

function open(userDataPath, { systemIsDark = false } = {}) {
  const handlers = {};
  const grounds = [];
  const listeners = [];
  const nativeTheme = {
    themeSource: 'system',
    get shouldUseDarkColors() { return this.themeSource === 'dark' || (this.themeSource === 'system' && systemIsDark); },
    on: (_name, listener) => listeners.push(listener),
  };
  const appearance = createAppearance({
    userDataPath,
    fs,
    nativeTheme,
    getWindows: () => [{ setBackgroundColor: (colour) => grounds.push(colour) }],
    assertTrustedRendererSender: (event) => { if (event !== 'page') throw new Error('untrusted'); },
  });
  appearance.apply();
  appearance.registerIpc({ handle: (channel, handler) => { handlers[channel] = handler; } });
  return { appearance, nativeTheme, handlers, grounds, changeLook: () => listeners.forEach((listener) => listener()) };
}

const newFolder = (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'appearance-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
};

test('without a stored choice, or with a damaged one, the app follows the system', (t) => {
  const folder = newFolder(t);
  assert.equal(open(folder).handlers['get-appearance']('page'), 'system');
  fs.writeFileSync(path.join(folder, 'appearance-preferences.json'), '{"appearance":"sepia"}');
  assert.equal(open(folder).nativeTheme.themeSource, 'system');
  fs.writeFileSync(path.join(folder, 'appearance-preferences.json'), '{');
  assert.equal(open(folder).nativeTheme.themeSource, 'system');
});

test('a choice changes the look and holds after a restart', (t) => {
  const folder = newFolder(t);
  const first = open(folder, { systemIsDark: true });
  assert.equal(first.appearance.getWindowGround(), WINDOW_GROUND.dark);
  assert.equal(first.handlers['set-appearance']('page', 'light'), 'light');
  first.changeLook();
  assert.deepEqual(first.grounds, [WINDOW_GROUND.light]);
  const again = open(folder, { systemIsDark: true });
  assert.equal(again.nativeTheme.themeSource, 'light');
  assert.equal(again.appearance.getWindowGround(), WINDOW_GROUND.light);
});

test('only the page of the app may ask, and only for one of the three', (t) => {
  const { handlers } = open(newFolder(t));
  assert.throws(() => handlers['set-appearance']('other', 'dark'), /untrusted/);
  assert.throws(() => handlers['get-appearance']('other'), /untrusted/);
  assert.throws(() => handlers['set-appearance']('page', 'blue'), TypeError);
});

test('the ground of the window is the page ground of each look', () => {
  const ground = (sheet) => /--surface-0:\s*(#[0-9a-f]{6});/.exec(readRendererFile(sheet))[1];
  assert.equal(WINDOW_GROUND.dark, ground('styles/01-foundation.css'));
  assert.equal(WINDOW_GROUND.light, ground('styles/22-light-look.css'));
});

test('the page says when a look could not be saved, and shows the look in use', async () => {
  const buttons = ['system', 'light', 'dark'].map((appearance) => ({
    dataset: { appearance },
    setAttribute(_name, value) { this.pressed = value; },
    classList: { toggle() {} },
  }));
  const toasts = [];
  const page = {
    document: { querySelectorAll: () => buttons },
    window: { electronAPI: { setAppearance: async () => { throw new Error('EROFS'); }, getAppearance: async () => 'light' } },
    showAppToast: (...args) => toasts.push(args),
  };
  vm.runInNewContext(readRendererFile('appearance.js'), page);
  await page.chooseAppearance('light');
  assert.deepEqual(buttons.map(({ pressed }) => pressed), ['false', 'true', 'false']);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0][1], 'error');
  assert.equal(toasts[0][3].details, 'EROFS');
});
