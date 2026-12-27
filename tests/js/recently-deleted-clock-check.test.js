'use strict';

/** When main runs the clock check of Recently Deleted: after a scan of this launch, once a day, never in the way. */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRecordingsMaintenanceGate } = require('../../src/main/recordings-maintenance-gate');
const { createLibraryActions } = require('../../src/main/meetings/library-actions');
const { openLibrary, settle, until } = require('./library-client-helpers');

const CHECK = 'check-recently-deleted';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOTHING = { ran: true, purged: [], filesLeft: 0 };

function open(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  const state = { recording: false, quitting: false };
  const gate = createRecordingsMaintenanceGate();
  const libraryActions = createLibraryActions({ recordingsMaintenanceGate: gate, isQuitCommitted: () => state.quitting });
  const library = openLibrary(t, { recordingsMaintenanceGate: gate, libraryActions, isRecorderBusy: () => state.recording });
  const checks = () => library.runs.filter((run) => run.command === CHECK);
  return {
    ...library, state, gate, libraryActions, warnings, checks,
    async scan(code = 0) {
      const before = library.runs.length;
      const scanned = library.client.scanRecordings().catch(() => {});
      await until(() => library.runs.length > before);
      await library.runs.at(-1).end({ added: 0 }, code);
      await scanned;
    },
    async pass(ms, step = MINUTE) {
      for (let passed = 0; passed < ms; passed += step) {
        t.mock.timers.tick(step);
        await settle();
      }
    },
  };
}

test('it runs shortly after the first scan that succeeds, and not after a failed one', async (t) => {
  const { scan, pass, checks, gate, mutations } = open(t);
  await pass(2 * HOUR, HOUR);
  await scan(1);
  await pass(MINUTE);
  assert.equal(checks().length, 0);
  await scan();
  assert.equal(checks().length, 0, 'the start of the app is not held up');
  await pass(MINUTE);
  assert.equal(checks().length, 1);
  assert.deepEqual(checks()[0].args, []);
  assert.equal(gate.getOwner(), 'library');
  await checks()[0].end(NOTHING);
  assert.equal(gate.getOwner(), 'idle');
  assert.deepEqual(mutations.map((change) => change.action), ['scan'], 'a check that removed nothing changed nothing');
});

test('it runs again once 24 hours have passed, however many scans there are', async (t) => {
  const { scan, pass, checks } = open(t);
  await scan();
  await pass(MINUTE);
  await checks()[0].end(NOTHING);
  await scan();
  await pass(23 * HOUR, HOUR);
  assert.equal(checks().length, 1);
  await pass(HOUR, HOUR);
  assert.equal(checks().length, 2);
  await checks()[1].end(NOTHING);
  await pass(23 * HOUR, HOUR);
  assert.equal(checks().length, 2);
});

test('a clock that is set back does not stop the daily check', async (t) => {
  const { scan, pass, checks } = open(t);
  await scan();
  await pass(MINUTE);
  await checks()[0].end(NOTHING);
  // The stand-in timers follow the clock, so the scan is what tries again here.
  t.mock.timers.setTime(1_700_000_000_000);
  await scan();
  await pass(MINUTE);
  assert.equal(checks().length, 2);
});

test('while a recording runs, starts or is saved, and while the app closes, it is put off and not dropped', async (t) => {
  const { scan, pass, checks, state, gate } = open(t);
  await scan();
  state.recording = true;
  await pass(3 * HOUR, HOUR);
  assert.equal(checks().length, 0);
  state.recording = false;
  gate.tryAcquire('start');
  await pass(HOUR, HOUR);
  state.recording = true;
  gate.release('start');
  await settle();
  assert.equal(checks().length, 0, 'the recording began while the check waited for its start');
  assert.equal(gate.getOwner(), 'idle');
  state.recording = false;
  state.quitting = true;
  await pass(HOUR, HOUR);
  assert.equal(checks().length, 0);
  state.quitting = false;
  await pass(HOUR, HOUR);
  assert.equal(checks().length, 1);
});

test('a check that failed or could not run is logged at most, and tried again', async (t) => {
  const { scan, pass, checks, warnings } = open(t);
  await scan();
  await pass(MINUTE);
  await checks()[0].end('', 1, 'boom');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /boom/);
  await pass(HOUR, HOUR);
  await checks()[1].end({ ran: false, purged: [], filesLeft: 0 });
  await pass(HOUR, HOUR);
  await checks()[2].end({ purged: 'x' });
  await pass(HOUR, HOUR);
  assert.equal(checks().length, 4);
});

test('entries that it removed count as a change of the library, and a quit waits for it', async (t) => {
  const { scan, pass, checks, mutations, libraryActions } = open(t);
  await scan();
  await pass(MINUTE);
  assert.equal(libraryActions.hasActive(), true);
  await checks()[0].end({ ran: true, purged: ['abcdefgh'], filesLeft: 1 });
  assert.deepEqual(mutations.at(-1), { action: 'purge' });
  assert.equal(libraryActions.hasActive(), false);
});
