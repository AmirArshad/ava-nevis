'use strict';

/** Quitting while the ZIP export or the cache clean-up runs. The real quit drain with the real storage service. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createQuitDrain } = require('../../src/main/quit-drain');
const { createStorageExportService } = require('../../src/main/storage-export-service');
const { resolveBeforeQuitAction } = require('../../src/main-process-helpers');

test.beforeEach((t) => t.mock.timers.enable({ apis: ['setTimeout'] }));

function setUp(t, { sendToRenderer = () => {}, showSaveDialog, fsPromises = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-quit-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const userData = path.join(root, 'userData');
  const outDir = path.join(root, 'out');
  const target = path.join(outDir, 'export.zip');
  fs.mkdirSync(path.join(userData, 'recordings'), { recursive: true });
  fs.mkdirSync(path.join(userData, 'ai-addons'), { recursive: true });
  fs.mkdirSync(outDir);
  for (const name of ['a.opus', 'b.opus']) fs.writeFileSync(path.join(userData, 'recordings', name), Buffer.alloc(300_000, 7));
  const partials = ['a.partial', 'b.partial', 'c.partial'].map((name) => path.join(userData, 'ai-addons', name));
  for (const file of partials) fs.writeFileSync(file, 'x');

  const appState = { quitCommitted: false, allowImmediateQuit: false };
  const idleQueue = { hasPendingWork: () => false, drain: async () => {} };
  const fakeFs = Object.create(fs, { promises: { value: Object.assign(Object.create(fs.promises), fsPromises) } });
  let drain = null;
  const storage = createStorageExportService({
    app: { getPath: () => userData, getVersion: () => '0.5.3' },
    fs: fakeFs,
    shell: {},
    dialog: { showSaveDialog: showSaveDialog || (async () => ({ canceled: false, filePath: target })) },
    sendToRenderer: (channel, payload) => sendToRenderer(payload),
    isQuitCommitted: () => drain.isQuitCommitted(),
    hasActiveDownloadsOrCompute: () => drain.hasInFlightAiWork(),
  });
  drain = createQuitDrain({
    appState,
    summaryProcessSlot: { hasOutstandingProcess: () => false, ensureExited: async () => {} },
    aiComputeActionQueue: idleQueue,
    gpuResourceActionQueue: idleQueue,
    sendToRenderer: () => {},
    audioImportService: { hasActive: () => false, drain: async () => {} },
    storageExportService: storage,
  });
  const quitAction = () => resolveBeforeQuitAction({
    immediateQuitArmed: drain.consumeAllowImmediateQuit(), hasInFlightAiWork: drain.hasInFlightAiWork(),
  }).action;
  return { storage, drain, appState, quitAction, target, partials, outFiles: () => fs.readdirSync(outDir) };
}

const turns = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });

test('quit during an export waits until its temporary file is gone, and a second quit starts nothing new', async (t) => {
  let started;
  const archiving = new Promise((resolve) => { started = resolve; });
  let letUnlink;
  const unlinkHeld = new Promise((resolve) => { letUnlink = resolve; });
  const app = setUp(t, {
    sendToRenderer: ({ phase, bytesWritten }) => { if (phase === 'archiving' && bytesWritten > 0) started(); },
    fsPromises: { unlink: async (file) => { await unlinkHeld; return fs.promises.unlink(file); } },
  });
  const exporting = app.storage.exportUserDataZip({}, {});
  await archiving;
  assert.equal(app.quitAction(), 'drain_ai');
  let drained = false;
  const draining = app.drain.drainAiWorkBeforeQuit().then(() => { drained = true; });
  await turns();
  assert.equal(drained, false);
  assert.equal(app.quitAction(), 'drain_ai');
  assert.equal((await app.storage.exportUserDataZip({}, {})).success, false);
  letUnlink();
  await draining;
  assert.equal((await exporting).cancelled, true);
  assert.deepEqual(app.outFiles(), []);
  app.appState.allowImmediateQuit = true;
  assert.equal(app.quitAction(), 'force_quit');
});

test('quit while the finished ZIP gets its name waits for it', async (t) => {
  let renaming;
  const atRename = new Promise((resolve) => { renaming = resolve; });
  let letRename;
  const held = new Promise((resolve) => { letRename = resolve; });
  const app = setUp(t, {
    fsPromises: { rename: async (from, to) => { renaming(); await held; return fs.promises.rename(from, to); } },
  });
  const exporting = app.storage.exportUserDataZip({}, {});
  await atRename;
  assert.equal(app.quitAction(), 'drain_ai');
  let drained = false;
  const draining = app.drain.drainAiWorkBeforeQuit().then(() => { drained = true; });
  await turns();
  assert.equal(drained, false);
  letRename();
  await draining;
  assert.equal((await exporting).success, true);
  assert.deepEqual(app.outFiles(), ['export.zip']);
});

test('quit while the save dialog is open does not wait for the user, and the late choice writes nothing', async (t) => {
  let choose;
  const chosen = new Promise((resolve) => { choose = resolve; });
  const app = setUp(t, { showSaveDialog: () => chosen });
  const exporting = app.storage.exportUserDataZip({}, {});
  assert.equal(app.quitAction(), 'force_quit');
  await app.drain.drainAiWorkBeforeQuit();
  choose({ canceled: false, filePath: app.target });
  assert.deepEqual(await exporting, { success: false, cancelled: true });
  assert.deepEqual(app.outFiles(), []);
  // Also when the quit started for another reason and nothing has stopped the export yet.
  const other = setUp(t, { showSaveDialog: async () => { other.drain.markQuitCommitted(); return { canceled: false, filePath: other.target }; } });
  assert.deepEqual(await other.storage.exportUserDataZip({}, {}), { success: false, cancelled: true });
  assert.deepEqual(other.outFiles(), []);
});

test('quit during the cache clean-up waits for the running removal and starts no other', async (t) => {
  let removing;
  const atRemoval = new Promise((resolve) => { removing = resolve; });
  let letRemove;
  const held = new Promise((resolve) => { letRemove = resolve; });
  const app = setUp(t, {
    fsPromises: { unlink: async (file) => { removing(); await held; return fs.promises.unlink(file); } },
  });
  const clearing = app.storage.clearTransientCaches();
  await atRemoval;
  assert.equal(app.quitAction(), 'drain_ai');
  let drained = false;
  const draining = app.drain.drainAiWorkBeforeQuit().then(() => { drained = true; });
  await turns();
  assert.equal(drained, false);
  letRemove();
  await draining;
  assert.equal((await clearing).code, 'CACHE_CLEAR_STOPPED');
  assert.equal(app.partials.filter((file) => fs.existsSync(file)).length, 2);
});

test('an export that hangs does not hold up the quit for longer than the limit', async (t) => {
  let hung;
  const atRename = new Promise((resolve) => { hung = resolve; });
  const app = setUp(t, { fsPromises: { rename: () => { hung(); return new Promise(() => {}); } } });
  void app.storage.exportUserDataZip({}, {});
  await atRename;
  let drained = false;
  const draining = app.drain.drainAiWorkBeforeQuit().then(() => { drained = true; });
  await turns();
  assert.equal(drained, false);
  t.mock.timers.tick(30_000);
  await draining;
  app.appState.allowImmediateQuit = true;
  assert.equal(app.quitAction(), 'force_quit');
  app.storage.abortActiveExportForQuit();
  assert.deepEqual(app.outFiles(), []);
});

test('work in the background is no reason to ask at a quit, and every way to quit stops it first', async (t) => {
  const stops = [];
  const idleQueue = { hasPendingWork: () => false, drain: async () => { stops.push('drain'); } };
  const drain = createQuitDrain({
    appState: {}, summaryProcessSlot: { hasOutstandingProcess: () => false, ensureExited: async () => {} },
    aiComputeActionQueue: idleQueue, gpuResourceActionQueue: idleQueue, sendToRenderer: () => {},
    stopBackgroundComputeAction: async () => { stops.push('stop'); },
  });
  assert.equal(drain.hasWorkBeforeQuit(), false);
  drain.abortInFlightAiWork();
  assert.deepEqual(stops, ['stop']);
  await drain.drainAiWorkBeforeQuit();
  assert.deepEqual(stops, ['stop', 'stop', 'drain', 'drain']);
});
