'use strict';

/**
 * Loads the real src/main.js in plain Node with a stub in place of Electron, runs the ready
 * callback, then quits while AI work is in flight. Nothing is spawned and no real user folder
 * is used. Prints one `MAIN_STARTUP {json}` line for tests/js/main-startup.test.js.
 *
 * Usage: node run-main.js <path to main.js> <empty folder for user data> [second]
 * `second`: Electron says that another window of this app is open.
 */

const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const mainFile = path.resolve(process.argv[2]);
const home = path.resolve(process.argv[3]);
const mainFactoryDir = path.join(path.dirname(mainFile), 'main') + path.sep;

process.resourcesPath = path.join(home, 'resources');

const handlers = new Map();
const report = { channels: [], answeredStranger: [], loadedBeforeReady: [], windows: [], missing: [], quit: null, askedForStorageWork: false, resumes: null, background: null, systemInfo: null, exits: [], messages: [], released: 0, afterRefusal: null, atStart: null, errors: [] };
const REFUSAL = 'Untrusted IPC sender.';
const appEvents = new EventEmitter();
let quitCalls = 0;
let whenReady = null;
let pageLoaded = null;
const network = [];
const commands = [];

process.on('uncaughtException', (error) => report.errors.push(String(error && error.stack)));
process.on('unhandledRejection', (error) => report.errors.push(String(error && error.stack)));
for (const name of ['log', 'info', 'warn', 'error', 'debug']) console[name] = () => {};

/** An object whose unknown methods do nothing. */
function stub(known = {}) {
  return new Proxy(known, {
    get(target, key) {
      if (key in target) return target[key];
      return typeof key === 'symbol' || key === 'then' ? undefined : () => undefined;
    },
  });
}

const app = stub({
  isPackaged: false,
  commandLine: stub(),
  getPath: (name) => {
    const dir = path.join(home, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  },
  getAppPath: () => path.dirname(path.dirname(mainFile)),
  getName: () => 'AvaNevis',
  getVersion: () => '0.0.0',
  requestSingleInstanceLock: () => process.argv[4] !== 'second',
  exit: (code) => { report.exits.push(code); },
  releaseSingleInstanceLock: () => { report.released += 1; },
  isReady: () => false,
  whenReady: () => ({ then: (callback) => { whenReady = callback; } }),
  on: (event, listener) => { appEvents.on(event, listener); return app; },
  once: (event, listener) => { appEvents.once(event, listener); return app; },
  quit: () => { quitCalls += 1; },
});

const session = stub({ webRequest: stub() });

class BrowserWindow {
  static all = [];

  static getAllWindows() { return BrowserWindow.all; }

  constructor(options) {
    this.webContents = stub({
      session, isDestroyed: () => false, getURL: () => '',
      once: (event, listener) => { if (event === 'did-finish-load') pageLoaded = listener; },
    });
    this.record = { preload: options.webPreferences.preload, page: null };
    BrowserWindow.all.push(this);
    report.windows.push(this.record);
    return stub(this);
  }

  loadFile(file) { this.record.page = file; return Promise.resolve(); }

  isDestroyed() { return false; }

  isMinimized() { return false; }

  isVisible() { return true; }
}

class Notification {
  static isSupported() { return false; }
}

const electron = {
  app,
  BrowserWindow,
  Notification,
  ipcMain: stub({ handle: (channel, handler) => { report.channels.push(channel); handlers.set(channel, handler); } }),
  dialog: stub({
    showErrorBox: (title, text) => { report.errors.push(`${title}: ${text}`); },
    showMessageBox: async () => ({ response: 0 }),
    showMessageBoxSync: (options) => { report.messages.push({ text: `${options.message} ${options.detail}`, exitsBefore: report.exits.length, releasedBefore: report.released }); return 0; },
  }),
  shell: stub(),
  session: { defaultSession: session, fromPartition: () => session },
  Menu: stub({ buildFromTemplate: () => stub() }),
  Tray: class { constructor() { return stub(); } },
  nativeImage: stub({ createFromPath: () => stub({ isEmpty: () => true }) }),
  powerSaveBlocker: stub({ start: () => 1 }),
  nativeTheme: stub({ themeSource: 'system', shouldUseDarkColors: true }),
  safeStorage: stub({ isEncryptionAvailable: () => false }),
  net: stub({ fetch: (target) => globalThis.fetch(target) }),
};

for (const name of ['http', 'https']) {
  for (const method of ['get', 'request']) {
    require(name)[method] = (target) => {
      network.push(String(target?.href || target?.hostname || target));
      throw new Error('no network in this test');
    };
  }
}
globalThis.fetch = async (target) => { network.push(String(target?.url || target)); throw new Error('no network in this test'); };

let noFileHandles = false;
/** Every command fails as if the program were not installed. */
function failedChild(...args) {
  commands.push([args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(' '));
  const child = new EventEmitter();
  const error = Object.assign(new Error('no processes in this test'), { code: 'ENOENT' });
  // Without file handles Node gives a child that has no streams.
  Object.assign(child, noFileHandles ? { kill: () => false } : {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kill: () => true,
  });
  const callback = args.find((item) => typeof item === 'function');
  setImmediate(() => {
    if (callback) callback(error, '', '');
    if (child.listenerCount('error') > 0) child.emit('error', error);
    if (!noFileHandles) child.emit('close', 1, null);
  });
  return child;
}
for (const name of ['spawn', 'fork', 'exec', 'execFile']) childProcess[name] = failedChild;
childProcess.spawnSync = () => ({ status: 1, stdout: '', stderr: '', error: new Error('ENOENT') });
for (const name of ['execSync', 'execFileSync']) {
  childProcess[name] = () => { throw new Error('ENOENT'); };
}

// Quit has to wait for each of these. The test lets them finish one at a time.
const waits = {};
function heldWait(name) {
  waits[name] = { waitedFor: false };
  const promise = new Promise((resolve) => { waits[name].finish = resolve; });
  // Several are held at the same time, so a call alone proves nothing: somebody has to wait for the result.
  return () => ({ then: (...handlers) => { waits[name].waitedFor = true; return promise.then(...handlers); } });
}
const quitCode = {};
/** What main.js passes to a service, and the service it gets, by the name of its factory. */
const contexts = {};
const services = {};
const resumes = [];
const serviceOverrides = {
  createTranscriptionService: {
    resumePendingTranscriptions: async ({ reason }) => { resumes.push({ reason, quitting: quitCode.isQuitCommitted() }); },
  },
  createAiAddonIpc: { hasInFlightAiAddonSetup: () => true },
  createAudioImportService: { drain: heldWait('audioImport') },
  createLibraryActions: { whenSettled: heldWait('libraryAction') },
  createLibraryChanges: { whenSaved: heldWait('libraryChange') },
  createStorageExportService: {
    hasActiveWork: () => { report.askedForStorageWork = true; return false; },
    stopForQuit: heldWait('storageWork'),
  },
};

/** Notes each name a service reads from its context that src/main.js does not pass. */
function watchContext(factoryName, context) {
  return new Proxy(context, {
    get(target, key) {
      if (typeof key === 'string' && !(key in target)) report.missing.push(`${factoryName}.${key}`);
      return target[key];
    },
  });
}

function wrapFactories(exported) {
  const wrapped = { ...exported };
  for (const [name, factory] of Object.entries(exported)) {
    if (typeof factory !== 'function' || !/^(create|register)[A-Z]/.test(name)) continue;
    wrapped[name] = (...args) => {
      const last = args.length - 1;
      if (last >= 0 && args[last] && Object.getPrototypeOf(args[last]) === Object.prototype) {
        args[last] = watchContext(name, args[last]);
      }
      contexts[name] = args[last];
      const service = factory(...args);
      services[name] = service;
      if (name === 'createQuitDrain') Object.assign(quitCode, service);
      return serviceOverrides[name] ? Object.assign(service, serviceOverrides[name]) : service;
    };
  }
  return wrapped;
}

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'electron') return electron;
  const exported = originalLoad.call(this, request, parent, isMain);
  if (!parent || parent.filename !== mainFile) return exported;
  const file = Module._resolveFilename(request, parent, isMain);
  return file.startsWith(mainFactoryDir) ? wrapFactories(exported) : exported;
};

const settle = () => new Promise((resolve) => { setTimeout(resolve, 50); });

/** What the work after the window has loaded asks of the network and starts, and what it leaves of an old version. */
async function runStartTasks(oldFiles) {
  pageLoaded();
  await new Promise((resolve) => { setTimeout(resolve, 600); });
  report.atStart = { network: [...network], commands: [...commands], left: oldFiles.filter((file) => fs.existsSync(file)).map((file) => path.basename(file)) };
}

/** What is asked before work that nobody needs begins, and what ends it. */
async function runBackgroundWork() {
  const { mayRunInBackground, runBackgroundComputeAction } = contexts.createTranscriptionService;
  const { onCaptureStateChanged } = contexts.createRecorderService;
  const may = { idle: mayRunInBackground() };
  const instead = (name, service, method, answer) => {
    const before = service[method];
    service[method] = () => answer;
    may[name] = mayRunInBackground();
    service[method] = before;
  };
  instead('besideRecorder', services.createRecorderService, 'getQuitInterceptInputs', { hasRecordingProcess: true });
  instead('besideSummaryModel', services.createSummaryProcessSlot, 'hasOutstandingProcess', true);
  instead('besideChatModel', services.createHistoryQaService, 'hasLoadedOrActiveWork', true);
  let signal = null;
  const work = runBackgroundComputeAction((given) => new Promise((resolve) => {
    signal = given;
    given.addEventListener('abort', resolve);
  }));
  await settle();
  onCaptureStateChanged({ state: 'idle' });
  const endedByIdle = signal.aborted;
  onCaptureStateChanged({ state: 'starting' });
  const endedByRecording = signal.aborted;
  await Promise.race([work, settle()]);
  return { may, endedByIdle, endedByRecording };
}

/** A start that may not go on. Whatever Electron reports to it afterwards has to do nothing. */
async function runRefused(oldFiles) {
  await whenReady?.();
  for (const name of ['second-instance', 'activate', 'before-quit', 'will-quit', 'window-all-closed']) {
    appEvents.emit(name, { preventDefault: () => { report.errors.push(`${name} was held`); } });
  }
  await settle();
  report.afterRefusal = {
    listeners: appEvents.eventNames(), commands: [...commands], network: [...network], quitCalls,
    services: Object.keys(services), left: oldFiles.filter((file) => fs.existsSync(file)).length, userData: fs.readdirSync(path.join(home, 'userData')).sort(),
  };
}

async function run() {
  const addons = path.join(home, 'userData', 'ai-addons');
  const oldFiles = [
    path.join(addons, 'tokens', 'diarization-huggingface-token.bin'), path.join(addons, 'dependencies', 'diarization', 'old.py'),
    path.join(addons, 'manifest.json'),
  ];
  for (const file of oldFiles) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
  }
  require(mainFile);
  report.loadedBeforeReady = Object.keys(require.cache)
    .filter((file) => file.startsWith(path.dirname(mainFile) + path.sep))
    .map((file) => path.relative(path.dirname(mainFile), file).replaceAll(path.sep, '/'));
  // A refused start registers nothing, and only then is there nothing else to run.
  if (report.channels.length === 0) return runRefused(oldFiles);
  await whenReady();
  await settle();
  await runStartTasks(oldFiles);

  // A page or frame that is not the window of the app.
  const stranger = { sender: stub({ getURL: () => 'https://example.com/' }), senderFrame: { url: 'https://example.com/' } };
  for (const [channel, handler] of handlers) {
    const refusal = await Promise.race([
      Promise.resolve().then(() => handler(stranger)).then(() => 'answered', (error) => error.message),
      new Promise((resolve) => { setTimeout(resolve, 1000, 'no answer'); }),
    ]);
    if (refusal !== REFUSAL) report.answeredStranger.push(`${channel}: ${refusal}`);
  }

  report.background = await runBackgroundWork();

  noFileHandles = true;
  report.systemInfo = await handlers.get('get-system-info')({ sender: BrowserWindow.all[0].webContents });
  noFileHandles = false;

  // The app stays open: once without a quit under way, then after a quit that was cancelled.
  const resumesAfter = async (step) => {
    resumes.length = 0;
    step();
    await settle();
    return [...resumes];
  };
  report.resumes = {
    withoutQuit: await resumesAfter(() => quitCode.clearQuitCommitted()),
    quitCancelled: await resumesAfter(() => { quitCode.markQuitCommitted(); quitCode.clearQuitCommitted(); quitCode.clearQuitCommitted(); }),
  };

  const requestQuit = async () => {
    let prevented = false;
    appEvents.emit('before-quit', { preventDefault: () => { prevented = true; } });
    await settle();
    return prevented;
  };
  report.quit = { firstPrevented: await requestQuit(), steps: [] };
  for (const name of ['audioImport', 'storageWork', 'libraryAction', 'libraryChange']) {
    report.quit.steps.push({ name, waitedFor: waits[name].waitedFor, quitBefore: quitCalls > 0 });
    waits[name].finish();
    await settle();
  }
  report.quit.quitCalls = quitCalls;
  report.quit.secondPrevented = await requestQuit();
  return undefined;
}

run().catch((error) => report.errors.push(String(error && error.stack))).then(() => {
  report.missing = [...new Set(report.missing)].sort();
  process.stdout.write(`MAIN_STARTUP ${JSON.stringify(report)}\n`, () => process.exit(0));
});
