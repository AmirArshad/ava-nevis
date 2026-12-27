'use strict';

/** Changes of the library take turns with scans, recoveries and recording starts, and a quit waits for one that runs. */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createRecordingsMaintenanceGate } = require('../../src/main/recordings-maintenance-gate');
const { createLibraryChanges } = require('../../src/main/meetings/library-changes');
const { createLibraryActions } = require('../../src/main/meetings/library-actions');
const { createHistorySearchService } = require('../../src/main/history-search-service');
const { createQuitDrain } = require('../../src/main/quit-drain');
const { resolveBeforeQuitAction } = require('../../src/main-process-helpers');
const { openLibrary, settle, until } = require('./library-client-helpers');

const TOKEN = 'abcdefgh1234';
const GONE = { success: true, deleted: [TOKEN], missing: [], failed: [], filesLeft: 0 };
const RESTORED = { success: true, token: TOKEN, meetingId: 'm1', idChanged: false, filesRenamed: false, title: 'A' };
const CHANGES = [
  ['delete-meeting', 'm1', { deleted: true }],
  ['restore-recently-deleted', { token: TOKEN }, RESTORED],
  ['delete-recently-deleted', { token: TOKEN }, GONE],
  ['delete-all-recently-deleted', { tokens: [TOKEN] }, GONE],
];
/** `delete-meeting` rejects, the others answer. An error reaches the page as text, so the code leads it. */
const codeOf = ({ value, error }) => (error ? /^([A-Z_]+): /.exec(error.message)?.[1] === error.code && error.code : value.code);

function open(t, deps = {}) {
  const gate = createRecordingsMaintenanceGate();
  const quit = { committed: false };
  const libraryActions = createLibraryActions({ recordingsMaintenanceGate: gate, isQuitCommitted: () => quit.committed });
  return { gate, quit, libraryActions, ...openLibrary(t, { recordingsMaintenanceGate: gate, libraryActions, ...deps }) };
}

test('each change holds the gate while it runs and gives it back, also when it breaks', async (t) => {
  for (const [channel, payload, reply] of CHANGES) {
    for (const code of [0, 1]) {
      const { ask, runs, gate } = open(t);
      const answer = ask(channel, payload);
      await settle();
      assert.equal(gate.getOwner(), 'library', channel);
      await runs[0].end(reply, code, 'boom');
      await answer.done;
      assert.equal(Boolean(answer.error), code === 1);
      assert.equal(gate.getOwner(), 'idle', channel);
    }
  }
});

test('a change waits 15 seconds for a scan or a start and is then refused, with nothing touched', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const owner of ['scan', 'start']) {
    for (const [channel, payload] of CHANGES) {
      const touched = [];
      const { ask, runs, gate } = open(t, { beforeDeleteMeeting: async () => { touched.push('job'); } });
      gate.tryAcquire(owner);
      const answer = ask(channel, payload);
      await settle();
      t.mock.timers.tick(14_900);
      await settle();
      assert.deepEqual([answer.value, answer.error], [undefined, undefined]);
      t.mock.timers.tick(100);
      await settle();
      assert.equal(codeOf(answer), 'RECORDINGS_MAINTENANCE_IN_PROGRESS', `${channel} behind ${owner}`);
      assert.deepEqual([runs.length, touched, gate.getOwner()], [0, [], owner]);
    }
  }
});

test('a change goes on when the scan ends in time, and is refused at once while recordings are recovered', async (t) => {
  const { ask, commands, gate, runs } = open(t);
  gate.tryAcquire('scan');
  const waiting = ask('delete-meeting', 'm1');
  await settle();
  assert.deepEqual(commands(), []);
  gate.release('scan');
  await settle();
  assert.deepEqual(commands(), ['delete']);
  await runs[0].end({ deleted: true });
  await waiting.done;
  gate.tryAcquire('recovery');
  const refused = ask('restore-recently-deleted', { token: TOKEN });
  await refused.done;
  assert.equal(refused.value.code, 'RECORDINGS_MAINTENANCE_IN_PROGRESS');
});

test('of two changes the second waits, however long the first takes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { ask, commands, runs } = open(t);
  const first = ask('delete-meeting', 'm1');
  const second = ask('restore-recently-deleted', { token: TOKEN });
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(commands(), ['delete']);
  await runs[0].end('', 1);
  await first.done;
  await settle();
  assert.deepEqual(commands(), ['delete', 'restore-recently-deleted']);
  await runs[1].end(RESTORED);
  await second.done;
  assert.equal(second.value.success, true);
});

test('a change that hangs is ended after ten minutes and gives the gate back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const ended = [];
  const { ask, runs, gate } = open(t, { terminateProcessBestEffort: async (proc) => { ended.push(proc); } });
  const answer = ask('restore-recently-deleted', { token: TOKEN });
  await settle();
  t.mock.timers.tick(10 * 60_000);
  await answer.done;
  assert.match(answer.error.message, /took too long/);
  assert.deepEqual(ended, [runs[0].proc]);
  assert.equal(gate.getOwner(), 'idle');
});

test('a scan waits for a change, and does not run once a recording has started meanwhile', async (t) => {
  let recording = false;
  const { ask, client, commands, runs, gate } = open(t, { isRecorderBusy: () => recording });
  const change = ask('delete-meeting', 'm1');
  await settle();
  const scanned = client.scanRecordings();
  await settle();
  assert.deepEqual(commands(), ['delete']);
  await runs[0].end({ deleted: true });
  await change.done;
  await until(() => runs.length > 1);
  assert.deepEqual(commands(), ['delete', 'scan']);
  await runs[1].end({ added: 0 });
  await scanned;

  gate.tryAcquire('library');
  const late = client.scanRecordings();
  await settle();
  recording = true;
  gate.release('library');
  await assert.rejects(late, { code: 'RECORDING_IN_PROGRESS' });
  assert.equal(gate.getOwner(), 'idle');
});

test('a scan, a recovery and a recording start wait for a change, and no refusal blames a scan', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const gate = createRecordingsMaintenanceGate();
  const ways = [
    () => gate.acquire('scan', { waitForLibraryMs: 5000 }),
    () => gate.acquire('recovery', { waitForScanMs: 5000 }),
    () => gate.admitStartRecording(),
  ];
  for (const ask of ways) {
    gate.tryAcquire('library');
    const refused = ask();
    await settle();
    t.mock.timers.tick(5000);
    const refusal = await refused;
    assert.deepEqual([refusal.ok, refusal.code, refusal.owner], [false, 'RECORDINGS_MAINTENANCE_IN_PROGRESS', 'library']);
    assert.doesNotMatch(refusal.message, /scan|recover|check/i);
    const admitted = ask();
    await settle();
    gate.release('library');
    const { ok, owner } = await admitted;
    assert.equal(ok, true);
    gate.release(owner);
  }
});

test('a scan still does not wait for another scan or a start', async () => {
  const gate = createRecordingsMaintenanceGate();
  for (const [owner, code] of [['scan', 'RECORDING_SCAN_IN_PROGRESS'], ['start', 'RECORDING_START_IN_PROGRESS']]) {
    gate.tryAcquire(owner);
    assert.equal((await gate.acquire('scan', { waitForLibraryMs: 5000 })).code, code);
    gate.release(owner);
  }
});

test('while the app closes nothing begins, also not a change that was waiting', async (t) => {
  const { addEntries, ask, commands, gate, quit, runs } = open(t);
  gate.tryAcquire('scan');
  const waiting = CHANGES.map(([channel, payload]) => ask(channel, payload));
  await settle();
  quit.committed = true;
  gate.release('scan');
  await Promise.all(waiting.map((answer) => answer.done));
  const late = CHANGES.map(([channel, payload]) => ask(channel, payload));
  await Promise.all(late.map((answer) => answer.done));
  assert.deepEqual([...waiting, ...late].map(codeOf), Array(8).fill('QUIT_IN_PROGRESS'));
  assert.deepEqual(commands(), []);
  assert.equal(gate.getOwner(), 'idle');

  // A quit that comes between two batches: what the first one deleted is still told.
  quit.committed = false;
  const tokens = Array.from({ length: 501 }, (_, index) => `t${String(index).padStart(9, '0')}`);
  addEntries(tokens[500]);
  const all = ask('delete-all-recently-deleted', { tokens });
  await settle();
  quit.committed = true;
  await runs[0].end({ ...GONE, deleted: tokens.slice(0, 500) });
  await all.done;
  assert.equal(commands().length, 1);
  assert.deepEqual([all.value.deleted.length, all.value.failed.map(({ token }) => token)], [500, [tokens[500]]]);
});

function drainFor(libraryActions, quit, libraryChanges = null) {
  const idle = { hasPendingWork: () => false, drain: async () => {} };
  const appState = {
    get quitCommitted() { return quit.committed; }, set quitCommitted(value) { quit.committed = value; }, allowImmediateQuit: false,
  };
  const drain = createQuitDrain({
    appState, summaryProcessSlot: { hasOutstandingProcess: () => false, ensureExited: async () => {} },
    aiComputeActionQueue: idle, gpuResourceActionQueue: idle, sendToRenderer: () => {}, libraryActions, libraryChanges,
  });
  const quitAction = () => resolveBeforeQuitAction({ hasInFlightAiWork: drain.hasInFlightAiWork() }).action;
  return { drain, quitAction };
}

test('a quit waits for the change that runs, for 30 seconds at most, and not for one that only waits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const [channel, payload, reply] of CHANGES) {
    for (const hangs of [false, true]) {
      const { ask, runs, libraryActions, quit } = open(t);
      const { drain, quitAction } = drainFor(libraryActions, quit);
      assert.equal(quitAction(), 'force_quit');
      const answer = ask(channel, payload);
      await settle();
      assert.equal(quitAction(), 'drain_ai', channel);
      let drained = false;
      const draining = drain.drainAiWorkBeforeQuit().then(() => { drained = true; });
      await settle();
      assert.equal(drained, false);
      if (hangs) {
        t.mock.timers.tick(30_000);
      } else {
        await runs[0].end(reply);
        await answer.done;
        assert.equal(answer.error, undefined);
        assert.equal(answer.value.success, true);
      }
      await draining;
    }
  }
  const { ask, gate, libraryActions, quit } = open(t);
  gate.tryAcquire('scan');
  ask('delete-meeting', 'm1');
  await settle();
  assert.equal(drainFor(libraryActions, quit).quitAction(), 'force_quit');
});

test('a quit waits for a title or a new recording that is being saved, for 3 seconds at most', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const START = {
    title: ({ ask }) => ask('update-meeting', { meetingId: 'm1', updates: { title: 'New' } }).done,
    recording: ({ client }) => client.addMeetingToHistory({ audioPath: '/r/a.opus', transcriptPath: '/r/a.md' }).catch(() => {}),
  };
  for (const start of Object.values(START)) {
    for (const hangs of [false, true]) {
      const libraryChanges = createLibraryChanges();
      const library = open(t, { libraryChanges, assertSafeExistingRecordingAudioPath: (file) => file,
        assertSafeExistingTranscriptPath: (file) => file, getRecordingsDir: () => '/r' });
      const { drain } = drainFor(library.libraryActions, library.quit, libraryChanges);
      const quitAction = () => resolveBeforeQuitAction({ hasInFlightAiWork: drain.hasWorkBeforeQuit() }).action;
      assert.equal(quitAction(), 'force_quit');
      const saved = start(library);
      await settle();
      assert.equal(quitAction(), 'drain_ai');
      assert.equal(drain.hasInFlightAiWork(), false, 'no question about running work');
      let drained = false;
      const draining = drain.drainAiWorkBeforeQuit().then(() => { drained = true; });
      await settle();
      assert.equal(drained, false);
      if (hangs) {
        t.mock.timers.tick(2999);
        await settle();
        assert.equal(drained, false);
        t.mock.timers.tick(1);
      } else {
        await library.runs[0].end({ id: 'm1' });
        await saved;
      }
      await draining;
      assert.equal(quitAction(), hangs ? 'drain_ai' : 'force_quit');
    }
  }
});

test('a quit waits for the second of two titles of one recording too', async (t) => {
  const libraryChanges = createLibraryChanges();
  const { ask, runs, libraryActions, quit } = open(t, { libraryChanges });
  const { drain } = drainFor(libraryActions, quit, libraryChanges);
  for (const title of ['One', 'Two']) ask('update-meeting', { meetingId: 'm1', updates: { title } });
  await settle();
  let drained = false;
  const draining = drain.drainAiWorkBeforeQuit().then(() => { drained = true; });
  await runs[0].end({ id: 'm1' });
  await settle();
  assert.deepEqual([drained, runs.length], [false, 2]);
  await runs[1].end({ id: 'm1' });
  await draining;
});

test('a changed library is told to the list and to the search, with the fitting action', async (t) => {
  const told = async (channel, payload, reply) => {
    const { ask, runs, mutations } = open(t);
    const answer = ask(channel, payload);
    await settle();
    await runs[0].end(reply);
    await answer.done;
    return mutations;
  };
  assert.deepEqual(await told(...CHANGES[0]), [{ action: 'delete', meetingId: 'm1' }]);
  assert.deepEqual(await told(...CHANGES[1]), [{ action: 'restore', meetingId: 'm1' }]);
  for (const change of CHANGES.slice(2)) {
    assert.deepEqual(await told(...change), [{ action: 'delete-permanently' }]);
    assert.deepEqual(await told(change[0], change[1], { ...GONE, deleted: [], missing: [TOKEN] }), []);
  }
  assert.deepEqual(await told(CHANGES[1][0], CHANGES[1][1], { success: false, code: 'FILE_IN_USE', message: 'x' }), []);
});

test('the list of Recently Deleted waits until a change has ended', async (t) => {
  const { ask, commands, runs } = open(t);
  ask('restore-recently-deleted', { token: TOKEN });
  await settle();
  ask('list-recently-deleted');
  await settle();
  assert.deepEqual(commands(), ['restore-recently-deleted']);
  await runs[0].end(RESTORED);
  assert.deepEqual(commands(), ['restore-recently-deleted', 'list-recently-deleted']);
});

test('the list of Recently Deleted is read again when a change came in between, three times at most', async (t) => {
  const { ask, commands, runs } = open(t);
  const list = (unreadable) => ({ success: true, retentionDays: 30, totalBytes: 0, entries: [], unreadable });
  const torn = list([{ token: TOKEN, reason: 'damaged', sizeBytes: 1 }]);
  const lists = () => runs.filter((run) => run.command === 'list-recently-deleted');
  const change = async () => {
    const restore = ask('restore-recently-deleted', { token: TOKEN });
    await settle();
    return async () => { await runs.filter((run) => run.command === 'restore-recently-deleted').at(-1).end(RESTORED); await restore.done; await settle(); };
  };
  // The change begins while the list is read, and the list ends first.
  const answer = ask('list-recently-deleted');
  await settle();
  const endChange = await change();
  await lists()[0].end(torn);
  assert.equal(answer.value, undefined);
  assert.deepEqual(commands(), ['list-recently-deleted', 'restore-recently-deleted'], 'it waits for the change');
  await endChange();
  await lists()[1].end(list([]));
  await answer.done;
  assert.deepEqual(answer.value, list([]));

  // It never comes to rest: the last answer stands, and the page asks again after its own changes.
  const restless = ask('list-recently-deleted');
  await settle();
  for (let time = 1; time <= 3; time += 1) {
    const end = await change();
    await lists().at(-1).end(list([time]));
    await end();
  }
  await restless.done;
  assert.deepEqual([restless.value.unreadable, lists().length], [[3], 5]);
});

test('a restored recording is told of once History has it and the gate is free, and only then', async (t) => {
  const told = [];
  const library = open(t, { onRecordingRestored: (id) => { told.push([id, library.gate.getOwner()]); } });
  const failed = library.ask('restore-recently-deleted', { token: TOKEN });
  await settle();
  await library.runs[0].end({ success: false, code: 'FILE_IN_USE', message: 'x' });
  await failed.done;
  assert.deepEqual(told, []);
  const restored = library.ask('restore-recently-deleted', { token: TOKEN });
  await settle();
  await library.runs[1].end({ ...RESTORED, meetingId: 'm1_2' });
  await restored.done;
  assert.deepEqual(told, [['m1_2', 'idle']]);
});

test('the next search after a delete and after a restore brings the index up to date first', async (t) => {
  let search = null;
  const library = open(t, { onMeetingsMutated: () => search.triggerBackgroundSync() });
  const searchRuns = [];
  search = createHistorySearchService({
    app: { getPath: () => library.userData },
    path,
    fs: require('node:fs'),
    pythonConfig: {},
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    assertTrustedRendererSender() {},
    collectPythonProcessOutput: () => ({ getStdout: () => '{"results": [], "removedMeetings": 1}', getStderr: () => '', assertStdoutWithinLimit() {} }),
    spawnTrackedPython(args) {
      searchRuns.push(args.slice(5));
      const proc = Object.assign(new (require('node:events').EventEmitter)(), { stdin: { on() {}, end() {} }, kill() {} });
      setImmediate(() => proc.emit('close', 0));
      return proc;
    },
  });
  for (const [channel, payload, reply] of CHANGES.slice(0, 2)) {
    const answer = library.ask(channel, payload);
    await settle();
    await library.runs.at(-1).end(reply);
    await answer.done;
    searchRuns.length = 0;
    await search.searchHistory({ query: 'word' });
    assert.ok(searchRuns.some((args) => !args.includes('--no-sync')), `${channel}: ${JSON.stringify(searchRuns)}`);
  }
});
