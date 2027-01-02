'use strict';

/**
 * Stands in for Electron while `src/main.js` runs as the helper of the new window. What needs a window is asked of it
 * over the line of messages.js; the rest works here. It has only what the app uses, and goes with the helper.
 */

const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const path = require('node:path');

/** An object whose unknown methods do nothing, for parts that only a web page needs. */
function inert(known = {}) {
  return new Proxy(known, {
    get(target, key) {
      if (key in target) return target[key];
      return typeof key === 'symbol' || key === 'then' ? undefined : () => undefined;
    },
  });
}

/**
 * Keeps the computer awake for as long as this process lives, also when the window is gone.
 * shortcut: on Windows the window does it and a recording that outlives it has no blocker, until the recorder is Rust.
 */
function createPowerSaveBlocker(line, platform = process.platform) {
  const holders = new Map();
  let lastId = 0;
  const hold = (keepsScreen) => {
    if (platform === 'win32') {
      line.tell('keep-awake', { screen: keepsScreen, on: true });
      return () => line.tell('keep-awake', { screen: keepsScreen, on: false });
    }
    const [command, args] = platform === 'darwin'
      ? ['/usr/bin/caffeinate', [keepsScreen ? '-d' : '-i', '-w', String(process.pid)]]
      : ['systemd-inhibit', [`--what=${keepsScreen ? 'idle:sleep' : 'sleep'}`, '--mode=block', '--who=AvaNevis', '--why=Work in progress', 'cat']];
    const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', (error) => console.warn(`${command} is not available:`, error.code));
    child.stdin.on('error', () => {});
    return () => child.kill();
  };
  return {
    start(type) {
      lastId += 1;
      holders.set(lastId, hold(type === 'prevent-display-sleep'));
      return lastId;
    },
    stop(id) {
      holders.get(id)?.();
      holders.delete(id);
    },
    isStarted: (id) => holders.has(id),
  };
}

function createApp(given, line) {
  const app = new EventEmitter();
  const folders = {
    userData: given.userData, appData: path.dirname(given.userData), cache: path.join(given.userData, 'Cache'), home: os.homedir(), temp: os.tmpdir(),
  };
  let isEnding = false;
  async function end(code) {
    if (isEnding) return;
    isEnding = true;
    line.tell('ended', { code });
    await line.whenSent();
    process.exit(code);
  }
  Object.assign(app, {
    isPackaged: given.isPackaged,
    // The updater of the new app comes with its installers. Until then it only says that there is a new version.
    canInstallUpdates: false,
    // The window process owns the button in the taskbar.
    setAppUserModelId: () => {},
    commandLine: inert(),
    getName: () => 'AvaNevis',
    getVersion: () => given.version,
    getPath(name) {
      if (!Object.hasOwn(folders, name)) throw new Error(`The helper does not know the folder "${name}".`);
      return folders[name];
    },
    setPath(name, folder) {
      folders[name] = folder;
      // In Electron for Windows this also moves `userData`. So main.js has the lock and what it reads before in one
      // folder and the library in another. The window knows both (`profile.rs`); they are the same on other systems.
      if (name === 'cache') folders.userData = given.dataFolder;
    },
    getPreferredSystemLanguages: () => given.languages,
    getGPUInfo: () => line.ask('gpu-info'),
    // The lock of the library, which main.js takes next, also holds off a second helper.
    requestSingleInstanceLock: () => true,
    releaseSingleInstanceLock: () => {},
    whenReady: () => Promise.resolve(),
    exit: (code = 0) => { void end(code); },
    quit() {
      let isHeld = false;
      app.emit('before-quit', { preventDefault: () => { isHeld = true; } });
      if (isHeld || isEnding) return;
      app.emit('will-quit', { preventDefault: () => {} });
      void end(0);
    },
  });
  return app;
}

/** The window of the other process. `state` is what it last said of itself. */
function createWindowClass(line, state) {
  return class BrowserWindow extends EventEmitter {
    static all = [];

    static getAllWindows() { return BrowserWindow.all; }

    static fromWebContents(webContents) { return BrowserWindow.all.find((win) => win.webContents === webContents) || null; }

    constructor() {
      super();
      const webContents = new EventEmitter();
      this.webContents = Object.assign(webContents, {
        session: inert(),
        isDestroyed: () => this.isDestroyed(),
        send: (channel, payload) => line.sendEvent(channel, payload),
        setWindowOpenHandler: () => {},
        getURL: () => '',
      });
      BrowserWindow.all.push(this);
      // From here on requests are taken: the handlers answer nobody but this window.
      if (BrowserWindow.all.length === 1) line.tell('started');
    }

    isDestroyed() { return state.isGone; }

    isFocused() { return state.isFocused; }

    isVisible() { return state.isVisible; }

    isMinimized() { return state.isMinimized; }

    show() { line.tell('window', { do: 'show' }); }

    hide() { line.tell('window', { do: 'hide' }); }

    minimize() { line.tell('window', { do: 'minimize' }); }

    restore() { line.tell('window', { do: 'show' }); }

    focus() {}

    loadFile() {}

    setBackgroundColor() {}

    setOverlayIcon() {}
  };
}

function createNotificationClass(line, shown) {
  let lastId = 0;
  return class Notification extends EventEmitter {
    static isSupported() { return true; }

    constructor({ title, body, silent = false }) {
      super();
      lastId += 1;
      this.id = lastId;
      this.copy = { title, body, silent };
    }

    show() {
      shown.set(this.id, this);
      line.tell('notify', { id: this.id, ...this.copy });
    }

    close() {
      shown.delete(this.id);
      line.tell('notify-close', { id: this.id });
    }
  };
}

/**
 * @param {object} given What the window says at the start: userData, dataFolder, isPackaged, version, languages.
 * @param {object} line `sendEvent`, `tell`, `ask` and `whenSent` of start.js.
 */
function createDesktop(given, line) {
  const state = { isGone: false, isFocused: true, isVisible: true, isMinimized: false };
  const shown = new Map();
  const handlers = new Map();
  const app = createApp(given, line);
  const BrowserWindow = createWindowClass(line, state);
  const nativeTheme = Object.assign(new EventEmitter(), { themeSource: 'system', shouldUseDarkColors: true });
  const withoutWindow = (args) => args.at(-1);

  const desktop = {
    app,
    BrowserWindow,
    ipcMain: {
      handle(channel, handler) {
        if (handlers.has(channel)) throw new Error(`"${channel}" has a handler already.`);
        handlers.set(channel, handler);
      },
    },
    dialog: {
      // Both questions of the app have "quit" second. Nobody is left to ask when the window is gone.
      showMessageBox: async (...args) => (state.isGone ? { response: 1 } : line.ask('message-box', withoutWindow(args), { response: 1 })),
      showMessageBoxSync: (options) => { line.tell('message', { title: options.message, text: options.detail }); return 0; },
      showErrorBox: (title, text) => line.tell('message', { title, text }),
      showOpenDialog: async (...args) => line.ask('open-dialog', withoutWindow(args), { canceled: true, filePaths: [] }),
      showSaveDialog: async (...args) => line.ask('save-dialog', withoutWindow(args), { canceled: true }),
    },
    shell: {
      openExternal: (url) => line.ask('open-url', { url }),
      openPath: (target) => line.ask('open-path', { path: target }, 'The window is closed.'),
    },
    powerSaveBlocker: createPowerSaveBlocker(line),
    Notification: createNotificationClass(line, shown),
    // The tray comes with the system parts of phase 4. Until then the app says that there is none.
    Tray: class { constructor() { throw new Error('the new window has no tray yet'); } },
    Menu: inert({ buildFromTemplate: () => inert() }),
    nativeImage: inert({ createFromPath: () => inert({ isEmpty: () => true }) }),
    nativeTheme,
    safeStorage: { isEncryptionAvailable: () => false },
  };

  const mainWindow = () => BrowserWindow.all.at(-1);
  /** What the window tells of itself. */
  const windowEvents = {
    ready: () => mainWindow()?.webContents.emit('did-finish-load'),
    close: () => mainWindow()?.emit('close', { preventDefault: () => {} }),
    quit: () => app.quit(),
    reopen: () => app.emit('activate'),
    state: ({ isFocused, isVisible, isMinimized }) => Object.assign(state, { isFocused, isVisible, isMinimized }),
    notification: ({ id, event }) => {
      const notification = shown.get(id);
      if (!['click', 'close', 'failed'].includes(event) || !notification) return;
      shown.delete(id);
      notification.emit(event);
    },
  };

  return {
    desktop,
    hasHandlers: () => handlers.size > 0,
    /** A request of the window, checked by the same handler as one of the page. */
    async call(channel, args) {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`No handler for "${channel}".`);
      return handler({ sender: mainWindow()?.webContents }, ...args);
    },
    tellWindowEvent(name, details) {
      if (!Object.hasOwn(windowEvents, name)) throw new Error(`Unknown event of the window: "${name}".`);
      windowEvents[name](details);
    },
    /** The window has died or was ended. Like a quit: a recording is stopped and saved, never thrown away. */
    loseWindow() {
      state.isGone = true;
      app.quit();
    },
  };
}

module.exports = { createDesktop };
