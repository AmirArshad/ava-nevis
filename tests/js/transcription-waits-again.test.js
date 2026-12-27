'use strict';

// Transcriptions that left the queue although their recording still waits: they have to come back by themselves.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const { openLibrary, startRetry, until, skip } = require('./transcription-library-harness');
const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
const { createQuitDrain } = require('../../src/main/quit-drain');
const { createUpdaterWiring } = require('../../src/main/updater-wiring');

const waiting = (h) => h.service.getTranscriptionQueueStatePayload().jobs
  .filter((row) => row.status === 'queued' || row.status === 'active').map((row) => row.meetingId);

/** Another job that holds the queue until it is released. */
function holdQueue(h) {
  let release;
  const ended = h.computeQueue.enqueue(() => new Promise((resolve) => { release = resolve; }));
  return () => { release(); return ended; };
}

test('a recording that was deleted while it waited and then restored is transcribed when its turn comes', { skip }, async (t) => {
  const engine = { started: 0 };
  const h = await openLibrary(t, { speakerNames: {}, getParakeetStatusForJob: async () => { engine.started += 1; throw new Error('no engine in this test'); } });
  const releaseFront = holdQueue(h);
  const { job } = await startRetry(h, 'weekly');
  const oldJob = assert.rejects(job, { code: 'TRANSCRIPTION_DELETED' });

  const { generation } = await h.service.cancelJobForDelete('weekly');
  await h.manage('delete', 'weekly');
  assert.equal((await h.service.clearMeetingDeleteGuard('weekly', generation)).deferred, true);
  const [{ token }] = (await h.manage('list-recently-deleted')).entries;
  await h.manage('restore-recently-deleted', token);
  await h.service.resumePendingTranscriptions({ reason: 'post-restore' });
  assert.equal(h.row().transcriptionStatus, 'pending');

  await releaseFront();
  await oldJob;
  await until(() => engine.started > 0);
  await until(() => waiting(h).length === 0);
  assert.equal(engine.started, 1, 'it runs once');
  assert.deepEqual(h.row().transcriptionError, 'no engine in this test');
});

test('a recording that stays deleted does not come back into the queue', { skip }, async (t) => {
  let lists = 0;
  const h = await openLibrary(t, { listMeetings: async () => { lists += 1; return h.manage('list'); } });
  const releaseFront = holdQueue(h);
  const { job } = await startRetry(h, 'weekly');
  const { generation } = await h.service.cancelJobForDelete('weekly');
  await h.manage('delete', 'weekly');
  await h.service.clearMeetingDeleteGuard('weekly', generation);
  await releaseFront();
  await assert.rejects(job, { code: 'TRANSCRIPTION_DELETED' });
  await until(() => lists > 0);
  await h.manage('list');
  assert.deepEqual(waiting(h), []);
});

/** The real quit drain around the queue of the library. `keepRunning` clears the flag as an update that failed does. */
function setUpQuit(h, appState) {
  return createQuitDrain({
    appState,
    summaryProcessSlot: { hasOutstandingProcess: () => false, ensureExited: async () => {} },
    aiComputeActionQueue: h.computeQueue,
    gpuResourceActionQueue: { hasPendingWork: () => false, drain: async () => {} },
    sendToRenderer() {},
    audioImportService: { hasActive: () => false, drain: async () => {} },
    onQuitCancelled: () => { h.resumed = h.service.resumePendingTranscriptions({ reason: 'quit-cancelled' }); },
  });
}

/** The two calls that main.js gives to the updater service, from the real wiring. */
async function getUpdateQuit(appState, quit) {
  let given = null;
  const load = Module._load;
  Module._load = function loadWithStub(request, ...rest) {
    if (request !== './updater-service') return load.call(this, request, ...rest);
    return { createUpdaterService: (deps) => { given = deps; return { registerIpcHandlers() {}, dispose() {} }; } };
  };
  try {
    await createUpdaterWiring({
      app: { isPackaged: false, getPath: () => '' }, appState, distributionMode: {}, sendToRenderer() {}, assertTrustedRendererSender() {}, ...quit,
    }).ensureUpdaterService();
  } finally {
    Module._load = load;
  }
  return given;
}

test('waiting transcriptions go on after an update that was not installed', { skip }, async (t) => {
  const appState = { quitCommitted: false };
  let quit = null;
  const started = [];
  const h = await openLibrary(t, {
    ids: ['first', 'second'],
    speakerNames: {},
    isQuitCommitted: () => quit.isQuitCommitted(),
    getParakeetStatusForJob: async () => { started.push(1); throw new Error('no engine in this test'); },
  });
  quit = setUpQuit(h, appState);
  const update = await getUpdateQuit(appState, quit);
  const releaseFront = holdQueue(h);
  const jobs = [(await startRetry(h, 'first')).job, (await startRetry(h, 'second')).job]
    .map((job) => assert.rejects(job, { code: 'TRANSCRIPTION_QUIT_SKIPPED' }));

  update.armUpdateQuit();
  await releaseFront();
  await Promise.all(jobs);
  assert.deepEqual([h.row('first').transcriptionStatus, h.row('second').transcriptionStatus], ['pending', 'pending']);
  assert.deepEqual([waiting(h), started], [[], []]);

  update.disarmUpdateQuit();
  assert.equal((await h.resumed).enqueuedCount, 2);
  await until(() => started.length === 2 && waiting(h).length === 0);
});

test('keeping the app open without a quit under way starts nothing', () => {
  let told = 0;
  const appState = { quitCommitted: false };
  const quit = createQuitDrain({ appState, onQuitCancelled: () => { told += 1; assert.equal(appState.quitCommitted, false); } });
  quit.clearQuitCommitted();
  assert.equal(told, 0);
  quit.markQuitCommitted();
  quit.clearQuitCommitted();
  quit.clearQuitCommitted();
  assert.equal(told, 1);
});

test('an update that is installed quits at once, and one that is not installed gives the app back', async () => {
  const appState = { pendingUpdateInstall: false, allowImmediateQuit: false, isQuitting: false, quitCommitted: false };
  const flags = () => Object.fromEntries(['pendingUpdateInstall', 'allowImmediateQuit', 'isQuitting', 'quitCommitted'].map((name) => [name, appState[name]]));
  const before = flags();
  const sent = [];
  const quit = createQuitDrain({ appState, onQuitCancelled() {} });
  const update = await getUpdateQuit(appState, { ...quit, sendToRenderer: (...message) => sent.push(message) });
  update.armUpdateQuit();
  assert.deepEqual(flags(), { pendingUpdateInstall: true, allowImmediateQuit: true, isQuitting: true, quitCommitted: true });
  update.disarmUpdateQuit();
  assert.deepEqual(flags(), before);
  assert.deepEqual(sent, [['app-quit-progress', { code: 'QUIT_CANCELLED' }]]);
});

test('a recording whose request could not be saved waits at the next start only after a later request was saved', { skip }, async (t) => {
  const engine = { started: 0 };
  const h = await openLibrary(t, { speakerNames: {}, getParakeetStatusForJob: async () => { engine.started += 1; throw new Error('no engine in this test'); } });
  const file = path.join(h.recordingsDir, 'meetings.json');
  const write = (change) => fs.writeFileSync(file, JSON.stringify([{ ...h.row(), ...change }]));

  const { request } = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en' },
    { platform: process.platform, arch: process.arch, osRelease: '24.0.0' });
  const saved = JSON.stringify({ ...request, attemptId: '00000000-0000-4000-8000-000000000002' });
  // The start leaves a marked recording alone, whatever else is saved about it.
  await h.manage('stage-transcription-request', 'weekly', '--request-json', saved);
  write({ transcriptionResumeExcluded: true });
  assert.deepEqual((await h.service.resumePendingTranscriptions({ reason: 'start' })).skipped.map((item) => item.code), ['PENDING_MEETING_PERSIST_FAILED']);
  assert.equal(engine.started, 0);

  // The user starts it by hand: the request is saved, and the mark is gone.
  await h.manage('stage-transcription-request', 'weekly', '--request-json', saved);
  assert.deepEqual((await h.service.resumePendingTranscriptions({ reason: 'start' })).skipped, []);
  await until(() => engine.started === 1);
  await until(() => waiting(h).length === 0);
});
