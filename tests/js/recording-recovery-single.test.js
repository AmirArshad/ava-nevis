'use strict';

/** Recover for one recording: it recovers that one, leaves the others as they were, and is never read as "all". */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { makeTempDir } = require('./temp-dir');
const { createRecorderService } = require('../../src/main/recorder-service');
const { createRecordingsMaintenanceGate } = require('../../src/main/recordings-maintenance-gate');

const capture = (name) => ({
  captureDir: `C:\\data\\recordings\\${name}.capture`, outputStem: name, startedAtIso: '2026-12-14T08:30:00.000Z',
  approxDurationSeconds: 60, approxBytes: 1024, state: 'recording',
});

/** `answers` gives the outcome of each capture: true, the message of its failure, or the whole failure. */
function open({ listed = ['a', 'b', 'c'], gone = [], answers = {}, missing = {}, requests = {}, service: more = {}, scan = async () => ({}), listFails = false } = {}) {
  const userData = makeTempDir('avanevis-single-recovery-');
  // With `held` a call to Python answers only when the test takes its function from the list and calls it.
  const main = { listed, gone, answers, missing, listFails, recovered: [], accepted: [], savedAgain: [], lists: 0, scans: 0, quitting: false, held: null };
  const channels = new Map();
  const gate = createRecordingsMaintenanceGate({ scanWaitMs: 50 });
  const service = createRecorderService({
    app: { getPath: () => userData, quit() {} },
    path,
    dialog: {},
    powerSaveBlocker: { start: () => 1, stop() {} },
    pythonConfig: { pythonExe: 'python', backendPath: userData, ffmpegPath: 'ffmpeg' },
    spawnTrackedPython(args) {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
      let reply;
      if (args.includes('--list')) {
        main.lists += 1;
        reply = main.listFails ? { success: false, error: 'no access' } : { success: true, savedFileGone: main.gone, candidates: main.listed.map((name) => ({ ...capture(name), ...(main.missing[name] && { missingEnd: main.missing[name] }), ...(requests[name] && { transcriptionSelection: requests[name] }) })) };
      } else {
        const captureDir = args[args.indexOf('--recover') + 1];
        const name = path.win32.basename(captureDir, '.capture');
        main.recovered.push(name);
        main.accepted.push(args.includes('--accept-missing-end') ? args[args.indexOf('--accept-missing-end') + 1] : null);
        if (args.includes('--save-again')) main.savedAgain.push(name);
        const answer = main.answers[name] ?? true;
        reply = answer === true
          ? { success: true, recovered: [{ captureDir, audioPath: `C:\\data\\recordings\\${name}.opus`, duration: 1 }], failed: [] }
          : { success: false, recovered: [], failed: [{ captureDir, code: 'RECOVERY_FAILED', ...(typeof answer === 'string' ? { message: answer } : answer) }] };
      }
      const finish = () => setImmediate(() => { proc.stdout.emit('data', JSON.stringify(reply)); proc.emit('close', 0); });
      if (main.held) main.held.push(finish);
      else finish();
      return proc;
    },
    sendToRenderer() {},
    assertTrustedRendererSender() {},
    getMainWindow: () => null,
    setIsQuitting() {}, getAllowImmediateQuit: () => false, setAllowImmediateQuit() {},
    getQuitWorkflowPromise: () => null, setQuitWorkflowPromise() {},
    isQuitCommitted: () => main.quitting,
    addMeetingToHistory: async () => ({}),
    formatDurationForTranscript: () => '0:00',
    getRecordingsDir: () => path.join(userData, 'recordings'),
    recordingsMaintenanceGate: gate,
    getBackendModuleArgs: (moduleName, extra = []) => ['-m', moduleName, ...extra],
    collectPythonProcessOutput(python) {
      let stdout = '';
      python.stdout.on('data', (data) => { stdout += data; });
      return { getStdout: () => stdout, getStderr: () => '', assertStdoutWithinLimit() {} };
    },
    scanRecordings: async (options) => { main.scans += 1; return scan(options); },
    ...more,
  });
  service.registerIpc({ handle: (channel, handler) => channels.set(channel, handler) });
  const recover = (...options) => channels.get('recover-recording')({}, ...options);
  const waiting = () => service.getRecordingRecoveryState().candidates.map((candidate) => candidate.captureName);
  return { service, main, gate, recover, waiting };
}

test('the named recording is recovered and the others keep waiting', async () => {
  const { service, main, gate, recover, waiting } = open();
  await service.discoverInterruptedCaptures();
  assert.deepEqual(waiting(), ['a.capture', 'b.capture', 'c.capture']);
  assert.deepEqual(await recover({ captureName: 'b.capture' }), {
    success: true, recovered: 1, failed: 0, audioPath: 'C:\\data\\recordings\\b.opus',
  });
  assert.deepEqual([main.recovered, main.scans, waiting()], [['b'], 1, ['a.capture', 'c.capture']]);
  assert.equal(service.getRecordingRecoveryState().status, 'available');
  assert.equal(gate.getOwner(), 'idle');
});

test('the last recording leaves nothing to recover', async () => {
  const { service, recover, waiting } = open({ listed: ['a'] });
  await service.discoverInterruptedCaptures();
  await recover({ captureName: 'a.capture' });
  assert.deepEqual([service.getRecordingRecoveryState().status, waiting()], ['idle', []]);
});

test('a failure is told for its own recording, stays after Dismiss and goes with a success', async () => {
  const { service, main, recover, waiting } = open({ answers: { b: 'ffmpeg failed for C:\\data\\recordings\\b.capture' } });
  await service.discoverInterruptedCaptures();
  const reply = await recover({ captureName: 'b.capture' });
  assert.deepEqual([reply.success, reply.recovered, reply.failed, reply.code], [false, 0, 1, 'RECOVERY_FAILED']);
  assert.doesNotMatch(reply.message, /data/);
  let state = service.getRecordingRecoveryState();
  assert.deepEqual([state.status, state.failed.map((entry) => entry.candidateIndex), state.lastBatchSize], ['error', [1], 1]);
  assert.deepEqual(Object.keys(service.getRecoveryFailures()), ['b.capture']);

  service.deferRecordingRecovery();
  assert.deepEqual(service.getRecoveryFailures()['b.capture'], { code: 'RECOVERY_FAILED', message: reply.message });
  await service.discoverInterruptedCaptures();
  assert.deepEqual(Object.keys(service.getRecoveryFailures()), ['b.capture']);

  main.answers = {};
  assert.equal((await recover({ captureName: 'b.capture' })).success, true);
  state = service.getRecordingRecoveryState();
  assert.deepEqual([service.getRecoveryFailures(), state.status, waiting()], [{}, 'available', ['a.capture', 'c.capture']]);
});

test('the failure of another recording stays with that recording', async () => {
  const { service, recover } = open({ answers: { c: 'broken' } });
  await service.discoverInterruptedCaptures();
  await recover({ captureName: 'c.capture' });
  await recover({ captureName: 'a.capture' });
  const state = service.getRecordingRecoveryState();
  const [failure] = state.failed;
  assert.deepEqual([state.status, state.failed.length, state.candidates[failure.candidateIndex].captureName], ['error', 1, 'c.capture']);
});

test('a name that is none is refused and starts nothing', async () => {
  const { service, main, recover } = open();
  await service.discoverInterruptedCaptures();
  const lists = main.lists;
  for (const options of [{}, { captureName: '' }, { captureName: 7 }, { captureName: '..\\a.capture' }, { captureName: '/x/a.capture' }, { captureName: 'a' }, null, 'a.capture', []]) {
    assert.deepEqual([(await recover(options)).code, options], ['INVALID_CAPTURE', options]);
  }
  assert.deepEqual([main.recovered, main.lists], [[], lists]);
  await recover();
  assert.deepEqual(main.recovered, ['a', 'b', 'c']);
});

test('a recording that main has not seen yet is looked for first', async () => {
  const { service, main, recover } = open({ listed: [] });
  await service.discoverInterruptedCaptures();
  main.listed = ['later', 'other'];
  assert.equal((await recover({ captureName: 'later.capture' })).success, true);
  assert.deepEqual(main.recovered, ['later']);
  assert.equal((await recover({ captureName: 'gone.capture' })).code, 'CAPTURE_NOT_FOUND');
  assert.deepEqual(main.recovered, ['later']);
  main.listFails = true;
  assert.equal((await recover({ captureName: 'gone.capture' })).code, 'DISCOVERY_FAILED');
});

test('while a recovery runs, another one is refused', async () => {
  const { service, main, recover } = open();
  await service.discoverInterruptedCaptures();
  const first = recover({ captureName: 'a.capture' });
  assert.equal((await recover({ captureName: 'b.capture' })).code, 'RECOVERY_IN_PROGRESS');
  await first;
  const batch = recover();
  assert.equal((await recover({ captureName: 'b.capture' })).code, 'RECOVERY_IN_PROGRESS');
  await batch;
  assert.deepEqual(main.recovered, ['a', 'b', 'c']);
});

const turns = async (count = 5) => { for (let i = 0; i < count; i += 1) await new Promise(setImmediate); };

test('a look that is asked for while one runs begins after it, and all who wait share it', async () => {
  const { service, main, waiting } = open({ listed: [] });
  main.held = [];
  const atStart = service.discoverInterruptedCaptures();
  // The first look has read the folder. Then a recorder dies.
  main.listed = ['crashed'];
  const later = [service.discoverInterruptedCaptures(), service.discoverInterruptedCaptures()];
  await turns();
  assert.equal(main.lists, 1, 'never two at the same time');
  main.held.shift()();
  assert.deepEqual((await atStart).candidates, []);
  await turns();
  assert.equal(main.lists, 2);
  main.held.shift()();
  for (const state of await Promise.all(later)) assert.deepEqual(state.candidates.map((c) => c.captureName), ['crashed.capture']);
  assert.deepEqual([main.lists, waiting()], [2, ['crashed.capture']]);
});

test('a recording that failed while a look ran can be recovered by its name', async () => {
  const { service, main, recover } = open({ listed: [] });
  main.held = [];
  const atStart = service.discoverInterruptedCaptures();
  main.listed = ['crashed'];
  const reply = recover({ captureName: 'crashed.capture' });
  const finishFirst = main.held.shift();
  main.held = null;
  finishFirst();
  await atStart;
  assert.deepEqual([await reply, main.lists], [{ success: true, recovered: 1, failed: 0, audioPath: 'C:\\data\\recordings\\crashed.opus' }, 2]);
});

test('a recovery waits for a look that runs, and a recording that failed keeps its place', async () => {
  const { service, main, recover, waiting } = open({ listed: ['a'], answers: { a: 'disk full' } });
  await service.discoverInterruptedCaptures();
  main.listed = ['a', 'b'];
  main.held = [];
  const look = service.discoverInterruptedCaptures();
  const reply = recover({ captureName: 'a.capture' });
  await turns();
  assert.deepEqual([main.recovered, main.held.length], [[], 1]);
  const finishLook = main.held.shift();
  main.held = null;
  finishLook();
  await look;
  assert.equal((await reply).code, 'RECOVERY_FAILED');
  assert.deepEqual([waiting(), Object.keys(service.getRecoveryFailures())], [['a.capture', 'b.capture'], ['a.capture']]);
});

test('a look that is asked for during a recovery begins after it and does not offer what was saved', async () => {
  const { service, main, recover, waiting } = open({ listed: ['a'] });
  await service.discoverInterruptedCaptures();
  main.held = [];
  const reply = recover({ captureName: 'a.capture' });
  await turns();
  assert.equal((await service.discoverInterruptedCaptures()).status, 'recovering');
  assert.equal(main.lists, 1);
  main.listed = ['b'];
  const finishRecovery = main.held.shift();
  main.held = null;
  finishRecovery();
  assert.equal((await reply).success, true);
  await turns();
  assert.deepEqual([main.lists, waiting()], [2, ['b.capture']]);
});

test('all recordings asked for while one is recovered are not reported as recovered', async () => {
  const { service, main, recover } = open();
  await service.discoverInterruptedCaptures();
  const first = recover({ captureName: 'a.capture' });
  assert.equal((await recover()).code, 'RECOVERY_IN_PROGRESS');
  await first;
  assert.deepEqual(main.recovered, ['a']);
});

test('nothing is recovered, and nothing looked for, while the app quits', async () => {
  const { main, recover } = open();
  main.quitting = true;
  assert.equal((await recover({ captureName: 'a.capture' })).code, 'QUIT_IN_PROGRESS');
  assert.deepEqual([main.lists, main.recovered], [0, []]);
});

test('a recovered recording that could not be added to History says so', async () => {
  const { service, recover, waiting } = open({ scan: async () => { throw new Error('locked'); } });
  await service.discoverInterruptedCaptures();
  const reply = await recover({ captureName: 'a.capture' });
  assert.deepEqual([reply.success, reply.recovered, reply.code], [false, 1, 'SCAN_IMPORT_FAILED']);
  assert.deepEqual(waiting(), ['b.capture', 'c.capture']);
  assert.equal(service.getRecordingRecoveryState().scanImportPending, true);
});

const lost = (seconds) => ({
  key: `mic:${seconds * 48000}`, tracks: [{ track: 'mic', seconds, state: 'short' }], ofSeveralTracks: false, secondsLeft: 48,
});

test('a recording without its end is told, stays when all are recovered, and holds nothing else up', async () => {
  const { service, main, recover, waiting } = open({
    missing: { a: lost(12) }, answers: { a: { code: 'END_MISSING', message: 'missing', missingEnd: lost(12) } },
  });
  await service.discoverInterruptedCaptures();
  assert.deepEqual(service.getRecordingRecoveryState().candidates.map((item) => item.missingEnd), [lost(12), null, null]);
  assert.equal((await recover()).success, false);
  assert.deepEqual([main.recovered, main.accepted, waiting()], [['a', 'b', 'c'], [null, null, null], ['a.capture']]);
  assert.equal(service.getRecoveryFailures()['a.capture'].code, 'END_MISSING');
});

test('the choice is passed on for its own recording only, and a loss that changed is told', async () => {
  const { service, main, recover, waiting } = open({
    missing: { a: lost(12) }, answers: { a: { code: 'END_MISSING_CHANGED', message: 'changed', missingEnd: lost(14) } },
  });
  await service.discoverInterruptedCaptures();
  assert.equal((await recover({ captureName: 'a.capture', acceptMissingEnd: lost(12).key })).code, 'END_MISSING_CHANGED');
  assert.deepEqual(service.getRecordingRecoveryState().candidates[0].missingEnd, lost(14));
  main.answers = {};
  const first = recover({ captureName: 'a.capture', acceptMissingEnd: lost(14).key });
  assert.equal((await recover({ captureName: 'a.capture', acceptMissingEnd: lost(14).key })).code, 'RECOVERY_IN_PROGRESS', 'a double click');
  assert.equal((await first).success, true);
  assert.deepEqual([main.recovered, main.accepted, waiting()], [['a', 'a'], [lost(12).key, lost(14).key], ['b.capture', 'c.capture']]);
});

test('a choice that names no loss is refused and starts nothing', async () => {
  const { service, main, recover } = open();
  await service.discoverInterruptedCaptures();
  for (const acceptMissingEnd of [true, 5, '', {}, 'all', '--list', 'mic:5 --list', 'mic:5\n', '../a', 'mic:-1', 'desktop:1,mic:1']) {
    assert.deepEqual([(await recover({ captureName: 'a.capture', acceptMissingEnd })).code, acceptMissingEnd], ['INVALID_CAPTURE', acceptMissingEnd]);
  }
  assert.equal((await recover({ acceptMissingEnd: 'mic:1' })).code, 'INVALID_CAPTURE', 'never for all of them');
  assert.deepEqual(main.recovered, []);
});

// --- a saved recording whose file is gone --------------------------------------------------------

const gone = (name, fields = {}) => ({ ...capture(name), state: 'complete', title: `Title ${name}`, meetingId: '7', ...fields });

test('a saved recording whose file is gone is told apart from the interrupted ones, without its path', async () => {
  const { service, main, recover, waiting } = open({ listed: ['a'], gone: [gone('lost')] });
  await service.discoverInterruptedCaptures();
  const state = service.getRecordingRecoveryState();
  assert.deepEqual(state.savedFileGone, [{ captureName: 'lost.capture', title: 'Title lost', startedAtIso: '2026-12-14T08:30:00.000Z' }]);
  assert.deepEqual([waiting(), state.totals.count], [['a.capture'], 1]);

  // "Recover all" and an ordinary recovery never touch it.
  await recover();
  assert.equal((await recover({ captureName: 'lost.capture' })).code, 'CAPTURE_NOT_FOUND');
  assert.deepEqual([main.recovered, main.savedAgain], [['a'], []]);
});

test('it is saved again only when it is named with the yes', async () => {
  const { service, main, gate, recover } = open({ listed: ['a'], gone: [gone('lost'), gone('other')] });
  await service.discoverInterruptedCaptures();
  assert.deepEqual(await recover({ captureName: 'lost.capture', saveAgain: true }), {
    success: true, recovered: 1, failed: 0, audioPath: 'C:\\data\\recordings\\lost.opus',
  });
  const state = service.getRecordingRecoveryState();
  assert.deepEqual([main.recovered, main.savedAgain, main.scans], [['lost'], ['lost'], 1]);
  assert.deepEqual([state.savedFileGone.map((item) => item.captureName), state.status, state.candidates.length], [['other.capture'], 'available', 1]);
  assert.equal(gate.getOwner(), 'idle');
});

test('an interrupted recording cannot be saved again, and a wrong choice is refused', async () => {
  const { main, recover } = open({ gone: [gone('lost')] });
  for (const [options, code] of [
    [{ captureName: 'a.capture', saveAgain: true }, 'CAPTURE_NOT_FOUND'],
    [{ captureName: 'lost.capture', saveAgain: 'yes' }, 'INVALID_CAPTURE'],
    [{ captureName: 'lost.capture', saveAgain: true, acceptMissingEnd: 'mic:1' }, 'INVALID_CAPTURE'],
    [{ saveAgain: true }, 'INVALID_CAPTURE'],
  ]) assert.equal((await recover(options)).code, code, JSON.stringify(options));
  assert.deepEqual(main.recovered, []);
});

test('a save that fails says why in its own row, raises no banner and keeps the offer', async () => {
  const { service, main, gate, recover } = open({
    listed: [], gone: [gone('lost')], answers: { lost: { code: 'SAVED_FILE_FOUND', message: 'The saved file came back' } },
  });
  await service.discoverInterruptedCaptures();
  assert.equal((await recover({ captureName: 'lost.capture', saveAgain: true })).code, 'SAVED_FILE_FOUND');
  const state = service.getRecordingRecoveryState();
  assert.deepEqual([state.status, state.failed, state.savedFileGone.length, main.scans], ['idle', [], 1, 0]);
  assert.equal(service.getRecoveryFailures()['lost.capture'].code, 'SAVED_FILE_FOUND');
  assert.equal(gate.getOwner(), 'idle');
});

test('it waits for no quit and for no other recovery', async () => {
  const { service, main, recover } = open({ listed: ['a'], gone: [gone('lost')] });
  await service.discoverInterruptedCaptures();
  main.held = [];
  const first = recover({ captureName: 'a.capture' });
  assert.equal((await recover({ captureName: 'lost.capture', saveAgain: true })).code, 'RECOVERY_IN_PROGRESS');
  while (main.held.length === 0) await new Promise(setImmediate);
  main.held.shift()();
  await first;
  main.held = null;
  main.quitting = true;
  assert.equal((await recover({ captureName: 'lost.capture', saveAgain: true })).code, 'QUIT_IN_PROGRESS');
  assert.deepEqual(main.savedAgain, []);
});

test('a recording that never reached History needs the scan, and says so when that fails', async () => {
  const scan = async () => { throw new Error('locked'); };
  for (const [meetingId, success] of [['7', true], [null, false]]) {
    const { service, recover } = open({ listed: [], gone: [gone('lost', { meetingId })], scan });
    await service.discoverInterruptedCaptures();
    const reply = await recover({ captureName: 'lost.capture', saveAgain: true });
    assert.deepEqual([reply.success, reply.code], [success, success ? undefined : 'SCAN_IMPORT_FAILED']);
  }
});

test('a request that the recovery does not answer with is settled, and is not staged from the earlier look', async () => {
  const request = { attemptId: '12345678-1234-4234-8234-123456789abc', engine: 'parakeet', language: 'fr' };
  const staged = [];
  const { recover, waiting } = open({
    listed: ['a'], requests: { a: request },
    scan: async ({ beforeAutoResume }) => { await beforeAutoResume?.(); return {}; },
    service: {
      listMeetings: async () => [{ id: '7', audioPath: 'C:\\data\\recordings\\a.opus', transcriptionStatus: 'completed' }],
      stageTranscriptionRequest: async (id, selection) => { staged.push([id, selection.attemptId]); return { id, transcriptionRequest: selection }; },
    },
  });
  assert.equal((await recover({ captureName: 'a.capture' })).success, true);
  assert.deepEqual([staged, waiting()], [[], []]);
});
