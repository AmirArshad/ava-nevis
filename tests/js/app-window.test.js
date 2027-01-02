'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { createAppWindow } = require('../../src/main/app-window');

function createWindowHarness({ devToolsEnabled }) {
  let openDevToolsCalls = 0;

  class FakeBrowserWindow {
    constructor() {
      this.webContents = {
        session: {
          setPermissionRequestHandler() {},
          setPermissionCheckHandler() {},
        },
        setWindowOpenHandler() {},
        on() {},
        getURL: () => '',
        openDevTools: () => {
          openDevToolsCalls += 1;
        },
      };
    }

    loadFile() {}
    on() {}
    isDestroyed() {
      return false;
    }
  }

  const appState = {
    mainWindow: null,
    isQuitting: false,
    applicationMenuInitialized: false,
  };

  const { createWindow } = createAppWindow({
    app: { quit() {} },
    BrowserWindow: FakeBrowserWindow,
    Menu: {
      buildFromTemplate: (template) => template,
      setApplicationMenu() {},
    },
    dialog: { showMessageBox: async () => ({ response: 2 }) },
    dirname: path.join(__dirname, '..', '..', 'src'),
    appState,
    distributionMode: { allowsSelfUpdate: false },
    showMainWindow() {},
    getWindowIconPath: () => null,
    isDevToolsEnabled: () => devToolsEnabled,
    openTrustedExternalUrl: async () => {},
    ensureUpdaterService: async () => null,
    getWindowGround: () => '#000000',
  });

  return {
    createWindow,
    getOpenDevToolsCalls: () => openDevToolsCalls,
  };
}

test('createWindow does not open DevTools with --dev when isDevToolsEnabled returns false', (t) => {
  const originalArgv = process.argv;
  t.after(() => {
    process.argv = originalArgv;
  });
  process.argv = [...originalArgv, '--dev'];

  const harness = createWindowHarness({ devToolsEnabled: false });
  harness.createWindow();

  assert.equal(harness.getOpenDevToolsCalls(), 0);
});

test('createWindow opens DevTools with --dev when isDevToolsEnabled returns true', (t) => {
  const originalArgv = process.argv;
  t.after(() => {
    process.argv = originalArgv;
  });
  process.argv = [...originalArgv, '--dev'];

  const harness = createWindowHarness({ devToolsEnabled: true });
  harness.createWindow();

  assert.equal(harness.getOpenDevToolsCalls(), 1);
});
