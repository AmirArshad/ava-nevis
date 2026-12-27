'use strict';

/**
 * Between two disks a delete or a restore holds the lock of the library while it copies the audio. Every other
 * run of Python gives up on that lock after 10 seconds, so main starts none before the copy has ended.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createRecordingsMaintenanceGate } = require('../../src/main/recordings-maintenance-gate');
const { createLibraryActions } = require('../../src/main/meetings/library-actions');
const { createQueueJobs } = require('../../src/main/transcription/queue-jobs');
const { runWallClockComputeAction } = require('../../src/main-process-helpers');
const { openLibrary, settle } = require('./library-client-helpers');

const TOKEN = 'abcdefgh1234';
const RESTORED = { success: true, token: TOKEN, meetingId: 'm1', idChanged: false, filesRenamed: false, title: 'A' };

function open(t, deps = {}) {
  const gate = createRecordingsMaintenanceGate();
  const quit = { committed: false };
  const libraryActions = createLibraryActions({ recordingsMaintenanceGate: gate, isQuitCommitted: () => quit.committed });
  const library = openLibrary(t, {
    recordingsMaintenanceGate: gate, libraryActions,
    assertSafeExistingRecordingAudioPath: (value) => value, assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value, sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/r', ...deps,
  });
  return { gate, quit, libraryActions, ...library };
}

const ADD = { audioPath: '/r/a.opus', transcriptPath: '/r/a.md', duration: 1 };
const COMMIT = { attemptId: 'a', candidatePath: '/r/c.md', result: { engine: 'parakeet' } };
/** What a person or a job can start meanwhile, and the command that it runs. */
const OTHERS = {
  add: ({ client }) => client.addMeetingToHistory(ADD),
  'commit-transcription-attempt': ({ client }) => client.commitTranscriptionAttempt('m2', COMMIT),
  'fail-transcription-attempt': ({ client }) => client.failTranscriptionAttempt('m2', 'a', 'no'),
  'stage-transcription-request': ({ client }) => client.stageTranscriptionRequest('m2', { engine: 'parakeet' }),
  'exclude-incomplete-transcription': ({ client }) => client.excludeIncompleteTranscription('m2'),
  list: ({ client }) => client.listMeetings(),
  get: ({ client }) => client.getMeeting('m2'),
  update: ({ ask }) => ask('update-meeting', { meetingId: 'm2', updates: { title: 'New' } }).done,
};

for (const [command, start] of Object.entries(OTHERS)) {
  test(`${command} starts no Python while a delete runs, and goes on after it`, async (t) => {
    const library = open(t);
    const deleting = library.ask('delete-meeting', 'm1');
    await settle();
    let failed = null;
    const other = Promise.resolve(start(library)).catch((error) => { failed = error; });
    await settle();
    assert.deepEqual(library.commands(), ['delete']);
    await library.runs[0].end({ deleted: true });
    await deleting.done;
    await settle();
    assert.deepEqual(library.commands(), ['delete', command]);
    await library.runs[1].end(command === 'list' ? [] : { id: 'm2' });
    await other;
    assert.equal(failed, null);
  });
}

test('a delete whose recording is still being transcribed does not wait for a run that waits for it', async (t) => {
  // The delete ends the job first, and the job ends by telling History that it failed.
  const library = open(t, { beforeDeleteMeeting: (id) => library.client.failTranscriptionAttempt(id, 'a', 'cancelled') });
  const deleting = library.ask('delete-meeting', 'm1');
  await settle();
  assert.deepEqual(library.commands(), ['fail-transcription-attempt']);
  await library.runs[0].end({ id: 'm1' });
  await settle();
  assert.deepEqual(library.commands(), ['fail-transcription-attempt', 'delete']);
  await library.runs[1].end({ deleted: true });
  await deleting.done;
  assert.deepEqual(deleting.value, { success: true });
});

test('a run that waits for two changes in a row starts after the one that runs, and nothing hangs', async (t) => {
  const library = open(t);
  const first = library.ask('delete-meeting', 'm1');
  const second = library.ask('restore-recently-deleted', { token: TOKEN });
  await settle();
  const added = library.client.addMeetingToHistory(ADD);
  await library.runs[0].end({ deleted: true });
  await first.done;
  await settle();
  for (const run of library.runs.slice(1)) {
    // eslint-disable-next-line no-await-in-loop
    await run.end(run.command === 'add' ? { id: 'm9' } : RESTORED);
  }
  await settle();
  for (const run of library.runs.slice(2)) {
    // eslint-disable-next-line no-await-in-loop
    await run.end(run.command === 'add' ? { id: 'm9' } : RESTORED);
  }
  assert.equal((await added).id, 'm9');
  await second.done;
  assert.equal(second.value.success, true);
});

test('a run does not go on waiting once the app closes', async (t) => {
  const library = open(t);
  library.ask('delete-meeting', 'm1');
  await settle();
  void library.client.addMeetingToHistory(ADD);
  await settle();
  assert.deepEqual(library.commands(), ['delete']);
  library.quit.committed = true;
  await new Promise((resolve) => { setTimeout(resolve, 400); });
  assert.deepEqual(library.commands(), ['delete', 'add']);
});

test('a job waits before the time limit of its save begins', async () => {
  let end;
  const copying = new Promise((resolve) => { end = resolve; });
  const limits = [];
  const jobs = createQueueJobs({
    sendToRenderer() {}, terminateProcessBestEffort: async () => {}, isQuitCommitted: () => false,
    getActiveWallClockJobs: () => [], waitForLibraryCommands: () => copying,
    runWallClockComputeAction: (options) => { limits.push(options.label); return runWallClockComputeAction(options); },
  });
  let ran = false;
  const saving = jobs.runMeetingManagerAction({ label: 'save', meetingId: 'm', action: async () => { ran = true; return 'saved'; } });
  await settle();
  assert.deepEqual([limits, ran], [[], false]);
  end();
  assert.equal(await saving, 'saved');
  assert.deepEqual(limits, ['save']);
});

// --- A cut-off delete between two disks ----------------------------------------------------------------

/** `recordings/` seems to lie on another disk when `other` is true. */
function onDisks(t, other, deps = {}) {
  const library = open(t, {
    fs: {
      ...fs,
      promises: {
        ...fs.promises,
        stat: async (file) => ({ dev: other && path.basename(file) === 'recordings' ? 2n : 1n }),
      },
    },
    ...deps,
  });
  fs.mkdirSync(path.join(library.userData, 'recordings'));
  return library;
}

const wait = () => new Promise((resolve) => { setTimeout(resolve, 20); });

test('a scan lets Python finish a cut-off delete first, with the long limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const library = onDisks(t, true);
  library.addEntries(TOKEN);
  const scan = library.ask('scan-recordings');
  for (let turn = 0; turn < 500 && library.runs.length === 0; turn += 1) {
    // eslint-disable-next-line no-await-in-loop
    await settle();
  }
  assert.deepEqual(library.commands(), ['settle-recently-deleted']);
  t.mock.timers.tick(5 * 60_000);
  await settle();
  assert.equal(scan.error, undefined, 'the 60 seconds of the scan have not begun');
  await library.runs[0].end({ undoneDeletes: 1 });
  assert.deepEqual(library.commands(), ['settle-recently-deleted', 'scan']);
  await library.runs[1].end({ added: 0 });
  await scan.done;
  assert.deepEqual(scan.value, { added: 0 });
});

test('a scan goes on when the cut-off delete could not be settled', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const library = onDisks(t, true);
  library.addEntries(TOKEN);
  const scan = library.ask('scan-recordings');
  await wait();
  await library.runs[0].end('', 1, 'in use');
  assert.deepEqual(library.commands(), ['settle-recently-deleted', 'scan']);
  await library.runs[1].end({ added: 0 });
  await scan.done;
  assert.deepEqual(scan.value, { added: 0 });
});

test('no extra run on one disk, or when nothing is in Recently Deleted', async (t) => {
  for (const [other, entries] of [[false, [TOKEN]], [true, []]]) {
    const library = onDisks(t, other);
    if (entries.length) library.addEntries(...entries);
    const scan = library.ask('scan-recordings');
    // eslint-disable-next-line no-await-in-loop
    await wait();
    assert.deepEqual(library.commands(), ['scan']);
    // eslint-disable-next-line no-await-in-loop
    await library.runs[0].end({ added: 0 });
    // eslint-disable-next-line no-await-in-loop
    await scan.done;
  }
});

for (const call of ['readdir', 'stat']) {
  test(`a drive that does not answer to ${call} holds no scan back, and its late answer starts nothing`, async (t) => {
    let answer;
    let asked = false;
    const silent = new Promise((resolve) => { answer = resolve; });
    const library = onDisks(t, true, {
      fs: {
        ...fs,
        readdirSync: () => assert.fail('a synchronous read would hold the whole app'),
        promises: { ...fs.promises, [call]: () => { asked = true; return silent; } },
      },
    });
    library.addEntries(TOKEN);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scan = library.ask('scan-recordings');
    for (let turn = 0; turn < 500 && !asked; turn += 1) {
      // eslint-disable-next-line no-await-in-loop
      await settle();
    }
    assert.deepEqual(library.commands(), []);
    t.mock.timers.tick(10_000);
    await settle();
    assert.deepEqual(library.commands(), ['scan']);
    answer(call === 'readdir' ? [TOKEN] : { dev: 1n });
    await settle();
    assert.deepEqual(library.commands(), ['scan']);
    await library.runs[0].end({ added: 0 });
    await scan.done;
    assert.deepEqual(scan.value, { added: 0 });
    assert.equal(library.gate.getOwner(), 'idle');
  });
}

test('a save after Stop also waits while the cut-off delete is settled', async (t) => {
  const library = onDisks(t, true);
  library.addEntries(TOKEN);
  const scan = library.ask('scan-recordings');
  await wait();
  const added = library.client.addMeetingToHistory(ADD);
  await settle();
  assert.deepEqual(library.commands(), ['settle-recently-deleted']);
  await library.runs[0].end({});
  await settle();
  assert.deepEqual(library.commands().sort(), ['add', 'scan', 'settle-recently-deleted']);
  await library.runs.find((run) => run.command === 'add').end({ id: 'm9' });
  await library.runs.find((run) => run.command === 'scan').end({ added: 0 });
  assert.equal((await added).id, 'm9');
  await scan.done;
});

const CHANGES = ['add', 'update', 'stage-transcription-request', 'exclude-incomplete-transcription', 'fail-transcription-attempt'];
for (const command of CHANGES) {
  test(`${command} is ended when it hangs, and Recently Deleted answers again`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ended = [];
    const library = open(t, { terminateProcessBestEffort: async (proc) => { ended.push(proc); } });
    let failed = null;
    const change = Promise.resolve(OTHERS[command](library)).catch((error) => { failed = error; });
    await settle();
    const list = library.ask('list-recently-deleted');
    await settle();
    t.mock.timers.tick(10 * 60_000 - 1);
    await settle();
    assert.deepEqual([library.commands(), ended.length], [[command], 0]);
    t.mock.timers.tick(1);
    await settle();
    await change;
    if (command !== 'update') assert.match(failed.message, /took too long and was stopped/);
    assert.deepEqual(ended, [library.runs[0].proc]);
    assert.deepEqual(library.commands(), [command, 'list-recently-deleted']);
    await library.runs[1].end({ success: true, entries: [] });
    await list.done;
    assert.equal(list.error, undefined);
  });
}
