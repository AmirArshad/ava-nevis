'use strict';

/**
 * Pins what start-recording does with a recorder that became ready: its output, its exit, its
 * timers, and what an older recorder may still change.
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  IDLE, NOW, READY, createStartHarness, flush,
} = require('./recorder-start-harness');

const RECORDING = Object.freeze({
  ...IDLE,
  process: 1,
  session: 1,
  startedAt: NOW,
  powerSaveId: 7,
  heartbeat: true,
  lastLevelUpdate: NOW,
  diskMonitor: true,
  published: 'recording',
  counter: 1,
});
const CLEARED = ['power off 7', 'state idle null'];
const EXIT_HELP = 'The recording process stopped unexpectedly. Start a new recording when ready.';

test('ready publishes the recording, starts the monitors and answers with the start time', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  h.restart();
  await h.write(READY);
  assert.deepEqual(h.log, ['state recording 1', 'send recording-init-progress', 'start -> ok']);
  assert.deepEqual(h.payloads('recording-init-progress'), [{ stage: 'started', message: 'Recording started!' }]);
  assert.deepEqual(answer.value, {
    success: true, message: 'Recording started', sessionId: 1, startedAt: NOW, desktopDegraded: false,
  });
  assert.deepEqual(h.state(), RECORDING);
  // The start time-out still runs, and does nothing when it fires.
  assert.deepEqual(h.pendingTimeouts(), [10_000]);
  await h.write({ type: 'levels', mic: 0.1, desktop: 0.1 });
  await h.tick(10_000);
  assert.equal(h.procs[0].killed, false);
  assert.equal(h.state().published, 'recording');
});

test('ready is ignored when it is repeated or the start no longer owns the recorder', async (t) => {
  const cases = {
    'older process': (state, h) => { state.pythonProcess = h.createProc(); },
    'older session': (state) => { state.activeRecordingSessionId = 99; },
    'cancel generation': (state) => { state.startupCancelGeneration += 1; },
    'cancel sent': (state) => { state.cancelCommandSent = true; },
    'cancel running': (state) => { state.recordingCancelPromise = Promise.resolve(); },
  };
  for (const [name, change] of Object.entries(cases)) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createStartHarness(t2);
      const answer = h.start();
      change(h.rawState, h);
      const before = h.state();
      h.restart();
      await h.write(READY);
      assert.deepEqual(h.log, []);
      assert.deepEqual(h.state(), before);
      assert.equal(answer.settled, false);
    });
  }
  await t.test('repeated', async (t2) => {
    const h = createStartHarness(t2);
    await h.record();
    h.restart();
    await h.tick(1000);
    await h.write(READY);
    assert.deepEqual(h.log, []);
    assert.deepEqual(h.state(), RECORDING);
  });
  await t.test('settled', async (t2) => {
    const h = createStartHarness(t2);
    await h.record();
    await h.fail('lost');
    Object.assign(h.rawState, { pythonProcess: h.procs[0], activeRecordingSessionId: 1 });
    h.restart();
    await h.write(READY);
    assert.deepEqual(h.log, []);
  });
});

// ----- Exit after ready -----

test('an exit after ready clears the state, looks for the capture and reports the failure', async (t) => {
  for (const [code, message] of [
    [3, 'Recorder exited unexpectedly after startup with code 3.'],
    [0, 'Recorder exited unexpectedly after startup.'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(`code ${code}`, async (t2) => {
      const h = createStartHarness(t2);
      await h.record();
      h.restart();
      h.procs[0].emit('close', code);
      assert.deepEqual(h.log, [
        ...CLEARED, 'send recording-recovery-state-changed',
        'send recording-warning', 'send recording-failed', 'send recording-progress', 'send recording-progress',
      ]);
      await flush();
      assert.deepEqual(h.payloads('recording-warning'), [{
        type: 'recorder_exited', code: 'RECORDER_EXITED', message, help: EXIT_HELP, level: 'error', sessionId: 1,
      }]);
      assert.deepEqual(h.payloads('recording-failed'), [{ sessionId: 1, message, code: 'RECORDER_EXITED', help: EXIT_HELP }]);
      assert.deepEqual(h.payloads('recording-progress'), [message, EXIT_HELP]);
      assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
      assert.deepEqual(h.pendingTimeouts(), []);
      // The same close again finds the start settled.
      h.restart();
      await h.close(code);
      assert.deepEqual(h.log, []);
    });
  }
});

test('an exit after ready with a result saves the recording once and then says so', async (t) => {
  const h = createStartHarness(t);
  await h.record({ audioOnly: true });
  const audioPath = h.audioFile('kept.opus');
  await h.write({ success: true, outputPath: audioPath, duration: 12 });
  assert.equal(h.state().liveResult, audioPath);
  h.restart();
  h.procs[0].emit('close', 1);
  // Cleared at once; the save follows.
  assert.deepEqual(h.log, [...CLEARED, 'send recording-recovery-state-changed']);
  assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
  await flush();
  assert.deepEqual(h.log.filter((line) => line !== 'send recording-recovery-state-changed'), [
    ...CLEARED, 'save meeting', 'send recording-saved-during-quit',
    'send recording-warning', 'send recording-progress', 'send recording-progress',
  ]);
  assert.equal(h.meetings.length, 1);
  assert.equal(h.meetings[0].audioPath, audioPath);
  assert.equal(h.meetings[0].duration, 12);
  assert.equal(h.meetings[0].transcriptionStatus, 'failed');
  assert.deepEqual(h.payloads('recording-saved-during-quit'), [{
    audioPath, duration: 12, message: 'Recorder exited unexpectedly, but the recording file was recovered. Open History to continue.',
  }]);
  assert.deepEqual(h.payloads('recording-warning'), [{
    type: 'recorder_exited_with_audio',
    code: 'RECORDER_EXITED_WITH_AUDIO',
    message: 'Recorder exited unexpectedly, but a recording file was recovered.',
    help: 'Open History to continue with the recovered recording.',
    level: 'warning',
    sessionId: 1,
  }]);
  assert.deepEqual(h.payloads('recording-failed'), []);
});

test('an exit after ready whose recording cannot be saved reports the file that may exist', async (t) => {
  for (const [result, message] of [
    [{ success: true, duration: 1 }, 'Recorder exited unexpectedly after startup.'],
    [{ success: false, code: 'MIX_FAILED', message: 'Mixing failed.' }, 'Mixing failed.'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(message, async (t2) => {
      const h = createStartHarness(t2, { overrides: { addMeetingToHistory: async () => { throw new Error('locked'); } } });
      await h.record();
      await h.write({ ...result, outputPath: h.audioFile('kept.opus') });
      h.restart();
      await h.close(1);
      const help = 'A recording file may still exist on disk. Open History or scan recordings after relaunch.';
      assert.deepEqual(h.payloads('recording-saved-during-quit'), []);
      assert.deepEqual(h.payloads('recording-warning'), [{
        type: 'recorder_exited', code: 'RECORDER_EXITED', message, help, level: 'error', sessionId: 1,
      }]);
      assert.deepEqual(h.payloads('recording-failed'), [{ sessionId: 1, message, code: 'RECORDER_EXITED', help }]);
      assert.deepEqual(h.payloads('recording-progress'), [message, help]);
      assert.ok(h.warnings.includes('Failed to persist recovered recording after unexpected exit: locked'));
    });
  }
});

test('a failed save cannot clear a recording that started meanwhile', async (t) => {
  let failSave = null;
  const h = createStartHarness(t, {
    overrides: { addMeetingToHistory: () => new Promise((_, reject) => { failSave = () => reject(new Error('locked')); }) },
  });
  await h.record();
  await h.write({ success: true, outputPath: h.audioFile('kept.opus') });
  await h.close(1);
  await h.record();
  const running = h.state();
  assert.equal(running.session, 2);
  failSave();
  await flush();
  assert.equal(h.payloads('recording-failed')[0].sessionId, 1);
  assert.deepEqual(h.state(), running);
});

test('an exit while a stop or cancel runs is left to it', async (t) => {
  for (const command of ['stop', 'cancel']) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(command, async (t2) => {
      const h = createStartHarness(t2);
      await h.record();
      h[command]();
      await flush();
      h.restart();
      await h.close(1);
      assert.deepEqual(h.log, [...CLEARED, `${command} rejected`]);
      assert.deepEqual(h.payloads('recording-failed'), []);
    });
  }
});

test('the exit of a recorder killed by the stop time-out is not reported again', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  Object.assign(h.rawState, { suppressUnexpectedExitAfterStopTimeout: true });
  h.restart();
  await h.close(null);
  await h.close(null);
  assert.deepEqual(h.log, CLEARED);
  assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
});

test('known fault: a process error after ready clears the state without ending the recorder', async (t) => {
  // For example a kill that failed: the recorder may still run. A fix ends it and changes this test on purpose.
  for (const [error, message] of [[new Error('kill EPERM'), 'kill EPERM'], [undefined, 'Recorder process failed.']]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(message, async (t2) => {
      const h = createStartHarness(t2);
      await h.record();
      h.restart();
      h.procs[0].emit('error', error);
      await flush();
      assert.deepEqual(h.log, [...CLEARED, 'send recording-warning', 'send recording-failed', 'send recording-progress']);
      assert.deepEqual(h.payloads('recording-warning'), [{
        type: 'recorder_error', code: 'RECORDER_PROCESS_ERROR', message, help: undefined, level: 'error', sessionId: 1,
      }]);
      assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
      assert.equal(h.procs[0].killed, false);
      assert.deepEqual(h.pendingTimeouts(), []);
      h.restart();
      await h.close(0);
      assert.deepEqual(h.log, []);
    });
  }
});
