'use strict';

/**
 * Pins what start-recording does with a recorder that became ready: its output, its exit, its
 * timers, and what an older recorder may still change.
 */

const assert = require('node:assert/strict');
const os = require('node:os');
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
    h.service.clearRecordingRuntimeState('forced');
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
      // Cleared at once; the failure follows when the disk has answered.
      assert.deepEqual(h.log, [...CLEARED, 'send recording-recovery-state-changed']);
      await flush();
      assert.deepEqual(h.log.filter((line) => line !== 'send recording-recovery-state-changed'), [
        ...CLEARED,
        'send recording-warning', 'send recording-failed',
      ]);
      assert.deepEqual(h.payloads('recording-warning'), [{
        type: 'recorder_exited', code: 'RECORDER_EXITED', message, help: EXIT_HELP, level: 'error', sessionId: 1,
      }]);
      assert.deepEqual(h.payloads('recording-failed'), [{ sessionId: 1, message, code: 'RECORDER_EXITED', help: EXIT_HELP }]);
      assert.deepEqual(h.payloads('recording-progress'), []);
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
    'send recording-warning',
  ]);
  assert.equal(h.meetings.length, 1);
  assert.equal(h.meetings[0].audioPath, audioPath);
  assert.equal(h.meetings[0].duration, 12);
  assert.equal(h.meetings[0].transcriptionStatus, 'failed');
  assert.deepEqual(h.payloads('recording-saved-during-quit'), [{
    sessionId: 1, audioPath, duration: 12, message: 'Recorder exited unexpectedly, but the recording file was recovered. Open History to continue.', alert: true,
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

test('a recording that is saved late is named, while the next one already runs', async (t) => {
  let finishSave;
  const h = createStartHarness(t, { overrides: { addMeetingToHistory: () => new Promise((resolve) => { finishSave = () => resolve({ id: 'meeting-1' }); }) } });
  await h.record();
  await h.write({ success: true, outputPath: h.audioFile('kept.opus'), duration: 12 });
  await h.close(1);
  const next = await h.record();
  assert.deepEqual([next.value.sessionId, h.payloads('recording-saved-during-quit')], [2, []]);
  finishSave();
  await flush();
  assert.deepEqual(h.payloads('recording-saved-during-quit').map(({ sessionId }) => sessionId), [1]);
  assert.equal(h.state().published, 'recording');
});

test('an exit after ready whose recording History refuses says so, and keeps the reason of the recorder for the log', async (t) => {
  const code = 'RECORDING_HISTORY_SAVE_FAILED';
  const message = 'The recording has ended. Its audio is kept, but it could not be added to History.';
  const looks = 'AvaNevis looks for it again when History loads.';
  for (const [name, result, help] of [
    ['a finished file', { success: true, duration: 1 }, looks],
    ['a file with errors', { success: false, code: 'MIX_FAILED', message: 'Mixing failed.' }, `Mixing failed. ${looks}`],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createStartHarness(t2, { overrides: { addMeetingToHistory: async () => { throw new Error('locked'); } } });
      await h.record();
      await h.write({ ...result, outputPath: h.audioFile('kept.opus') });
      h.restart();
      await h.close(1);
      assert.deepEqual(h.payloads('recording-saved-during-quit'), []);
      assert.deepEqual(h.payloads('recording-warning'), [{
        type: 'recorder_exited', code, message, help, level: 'error', sessionId: 1,
      }]);
      assert.deepEqual(h.payloads('recording-failed'), [{ sessionId: 1, message, code, help }]);
      assert.deepEqual(h.payloads('recording-progress'), []);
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
      // The audio of a stop that saved nothing may still be there. A discard is not looked for.
      const looked = 'send recording-recovery-state-changed';
      assert.deepEqual(h.log.filter((line) => line !== looked), [...CLEARED, `${command} rejected`]);
      assert.equal(h.log.includes(looked), command === 'stop');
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

test('a process error after ready keeps the recording, which can still be stopped', async (t) => {
  // For example a signal that failed: the recorder still runs.
  const h = createStartHarness(t);
  await h.record();
  h.restart();
  await h.fail('kill EPERM');
  assert.deepEqual(h.log, []);
  assert.deepEqual(h.state(), RECORDING);
  const audioPath = h.audioFile('stopped.opus');
  const stop = h.stop();
  await h.write({ success: true, outputPath: audioPath, duration: 1 });
  await h.close(0);
  assert.equal(stop.value.audioPath, audioPath);
  assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
});

// ----- Output -----

test('stdout is read as lines, however it is cut, and what is not a known message is progress for the log only', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  h.restart();
  await h.write('{"type":"event","event":"mic_stre');
  assert.deepEqual(h.log, []);
  await h.write('am_opened"}\r\n{bad json\n[1]\n5\n{"type":"ready"}\n\n{"type":"status","message":"warming up"}\n{"note":1,"message":"plain"}\n{"note":2}\n');
  assert.deepEqual(h.payloads('recording-init-progress'), [{ stage: 'mic_opened', message: 'Microphone ready…' }]);
  assert.deepEqual(h.payloads('recording-progress'), ['{bad json', '5', 'warming up', 'plain'].map((message) => ({ message, logOnly: true })));
  assert.equal(h.log.length, 5);
  assert.equal(answer.settled, false);
});

test('a last result without its newline is not used when the recorder exits', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  await h.write(JSON.stringify({ success: true, outputPath: h.audioFile('cut.opus') }));
  await h.close(1);
  assert.equal(h.payloads('recording-warning')[0].code, 'RECORDER_EXITED');
  assert.deepEqual(h.meetings, []);
});

test('stderr is only logged, even when it holds a control message', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  h.restart();
  for (const line of [READY, { type: 'error', message: 'fatal' }, { type: 'levels', mic: 1, desktop: 1 }]) {
    h.procs[0].stderr.write(Buffer.from(`${JSON.stringify(line)}\n`));
  }
  await flush();
  assert.deepEqual(h.log, []);
  assert.equal(answer.settled, false);
  assert.ok(h.output.some((line) => line.startsWith('Python status: ') && line.includes('fatal')));
  await h.close(1);
  assert.match(answer.value.message, /^Recording failed to start\. Process exited with code 1/);
});

test('events, warnings and errors reach the renderer in their own form', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  const sent = async (message) => {
    h.restart();
    await h.write(message);
    return h.sent.map(({ channel, payload }) => [channel, payload]);
  };
  assert.deepEqual(await sent({ type: 'event', event: 'audio_mixing' }), [['recording-progress', 'Mixing audio…']]);
  assert.deepEqual(await sent({ type: 'event', event: 'unknown' }), []);
  assert.deepEqual(await sent({ type: 'event', event: 'desktop_capture_disabled', message: 'No desktop', help: 'Check it' }), [
    ['recording-init-progress', { stage: 'desktop_disabled', message: 'No desktop' }],
    ['recording-warning', {
      type: 'desktop_capture_disabled', code: 'NO_DESKTOP_AUDIO', message: 'No desktop', help: 'Check it', level: 'warning', sessionId: 1,
    }],
  ]);
  assert.deepEqual(await sent({ type: 'warning', code: 'SLOW_DISK', error: 'slow' }), [
    ['recording-warning', { type: 'warning', code: 'SLOW_DISK', message: 'slow', help: undefined, level: 'warning', sessionId: 1 }],
  ]);
  assert.deepEqual(await sent({ type: 'warning' }), [
    ['recording-warning', { type: 'warning', code: undefined, message: 'Recorder warning', help: undefined, level: 'warning', sessionId: 1 }],
  ]);
  assert.deepEqual(await sent({ type: 'error', code: 'MIC_LOST', error: 'gone', help: 'Reconnect' }), [
    ['recording-warning', { type: 'error', code: 'MIC_LOST', message: 'gone', help: 'Reconnect', level: 'error', sessionId: 1 }],
  ]);
  assert.equal(h.state().published, 'recording');
});

test('a result is kept only when its file exists, with the choices made at the start', async (t) => {
  const h = createStartHarness(t);
  await h.record({ audioOnly: true, transcriptionSelection: { engine: 'parakeet', language: 'fr' } });
  await h.write({ success: true, outputPath: 'missing.opus' });
  assert.equal(h.rawState.lastLiveRecorderResult, null);
  const audioPath = h.audioFile('kept.opus');
  await h.write({ success: true, outputPath: audioPath, duration: 3 });
  const kept = h.rawState.lastLiveRecorderResult;
  assert.equal(kept.audioPath, audioPath);
  assert.equal(kept.audioOnly, true);
  assert.equal(kept.transcriptionSelection, h.rawState.activeCaptureTranscriptionRequest);
  await h.write({ success: true, outputPath: 'missing.opus' });
  assert.equal(h.rawState.lastLiveRecorderResult, kept);
});

test('levels are sent ten times a second at most, and only to a window that shows them', async (t) => {
  let view = null;
  const h = createStartHarness(t, {
    overrides: { getMainWindow: () => view && { isMinimized: () => view.minimized, isVisible: () => view.visible } },
  });
  await h.record();
  const levels = async () => {
    h.restart();
    await h.write({ type: 'levels', mic: 0.5, desktop: 0.25 });
    return h.payloads('audio-levels');
  };
  const shown = [{ type: 'levels', mic: 0.5, desktop: 0.25, sessionId: 1 }];
  await h.tick(1000);
  assert.deepEqual(await levels(), []);
  assert.equal(h.state().lastLevelUpdate, NOW + 1000);
  view = { minimized: true, visible: true };
  assert.deepEqual(await levels(), []);
  view = { minimized: false, visible: false };
  assert.deepEqual(await levels(), []);
  // Levels that were not shown do not count for the limit.
  view = { minimized: false, visible: true };
  assert.deepEqual(await levels(), shown);
  await h.tick(99);
  assert.deepEqual(await levels(), []);
  assert.equal(h.state().lastLevelUpdate, NOW + 1099);
  await h.tick(1);
  assert.deepEqual(await levels(), shown);
  await h.tick(100);
  h.restart();
  await h.write({ type: 'levels', mic: 0.5, desktop: 0.25, micOverdueMs: 5100 });
  assert.deepEqual(h.payloads('audio-levels'), [{ ...shown[0], micOverdueMs: 5100 }]);
});

test('a stall of ten seconds is reported once, and again after the levels came back', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  h.restart();
  await h.wait(10_000);
  assert.deepEqual(h.log, []);
  await h.wait(5000);
  assert.deepEqual(h.payloads('recording-warning'), [{
    type: 'heartbeat_lost', sessionId: 1, message: 'Recording may have stopped unexpectedly. No audio data received for 10+ seconds.', alert: true,
  }]);
  assert.equal(h.state().heartbeatLost, true);
  await h.wait(20_000);
  assert.equal(h.log.length, 1);
  await h.write({ type: 'levels', mic: 0, desktop: 0 });
  assert.equal(h.state().heartbeatLost, false);
  await h.wait(15_000);
  assert.equal(h.log.length, 2);
  assert.equal(h.procs[0].killed, false);
});

test('a stall is not reported for a recorder that was killed or replaced', async (t) => {
  for (const change of ['killed', 'replaced']) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(change, async (t2) => {
      const h = createStartHarness(t2);
      await h.record();
      h.restart();
      if (change === 'killed') h.procs[0].killed = true;
      else h.rawState.pythonProcess = h.createProc();
      await h.wait(20_000);
      assert.deepEqual(h.log, []);
    });
  }
});

test('the loss of the desktop audio is applied once, and not published before ready', async (t) => {
  const lost = { type: 'warning', code: 'DESKTOP_SPOOL_FAILED', message: 'Desktop audio lost.' };
  const h = createStartHarness(t);
  const answer = h.start();
  h.restart();
  await h.write(lost);
  assert.deepEqual(h.log, ['send recording-mute-state-changed', 'send recording-warning']);
  assert.equal(h.state().degraded, true);
  assert.equal(h.payloads('recording-warning')[0].type, 'warning');
  await h.write(READY);
  assert.equal(answer.value.desktopDegraded, true);
  h.restart();
  await h.write(lost);
  assert.deepEqual(h.log, ['send recording-warning']);
});

test('the loss of the desktop audio while recording unmutes and publishes it', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  Object.assign(h.rawState, { activeMutedSources: { mic: true, desktop: true }, pendingMuteAcks: { mic: 1, desktop: 2 } });
  h.restart();
  await h.write({ type: 'warning', code: 'DESKTOP_SPOOL_FAILED', message: 'Desktop audio lost.' });
  assert.deepEqual(h.log, [
    'state recording 1', 'send recording-mute-state-changed', 'send recording-warning',
  ]);
  assert.deepEqual(h.payloads('recording-mute-state-changed'), [{
    sessionId: 1, mutedSources: { mic: true, desktop: false }, source: 'desktop', muted: false, desktopDegraded: true,
  }]);
  assert.deepEqual(h.state(), { ...RECORDING, degraded: true, muted: { mic: true, desktop: false }, acks: { mic: 1, desktop: 0 } });
});

test('a ready message without desktop audio degrades only a recording that asked for it', async (t) => {
  for (const [captureMode, degraded] of [['mic-and-desktop', true], ['mic-only', false]]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(captureMode, async (t2) => {
      const h = createStartHarness(t2);
      const answer = await h.record({ captureMode }, { ...READY, desktopStatus: 'unavailable' });
      assert.equal(answer.value.desktopDegraded, degraded);
      assert.equal(h.state().degraded, degraded);
    });
  }
});

test('mute answers update the state, except from an older recorder', async (t) => {
  const muted = { type: 'event', event: 'source_mute_changed', source: 'mic', muted: true, micMuted: true, desktopMuted: false };
  const h = createStartHarness(t);
  h.start();
  h.restart();
  await h.write(muted);
  // Before ready the change is kept and sent, not published.
  assert.deepEqual(h.log, ['send recording-mute-state-changed']);
  await h.write(READY);
  h.restart();
  await h.write({ ...muted, source: 'speaker', muted: false, micMuted: false, desktopMuted: true });
  assert.deepEqual(h.log, ['state recording 1', 'send recording-mute-state-changed']);
  assert.deepEqual(h.payloads('recording-mute-state-changed'), [{
    sessionId: 1, mutedSources: { mic: false, desktop: true }, source: null, muted: false, desktopDegraded: false,
  }]);
  // A stale answer is counted and not sent.
  h.rawState.pendingMuteAcks.mic = 2;
  h.restart();
  await h.write(muted);
  assert.deepEqual(h.log, []);
  assert.deepEqual([h.state().acks.mic, h.state().muted.mic], [1, false]);
  await h.write(muted);
  assert.deepEqual([h.state().acks.mic, h.state().muted.mic], [0, true]);

  const before = h.state();
  h.restart();
  h.rawState.activeRecordingSessionId = 99;
  await h.write({ ...muted, micMuted: false });
  h.rawState.activeRecordingSessionId = 1;
  h.rawState.pythonProcess = h.createProc();
  await h.write({ ...muted, micMuted: false });
  h.rawState.pythonProcess = h.procs[0];
  assert.deepEqual(h.log, []);
  assert.deepEqual(h.state(), before);
});

// ----- Power save and priority -----

test('the machine is kept awake in the way of its platform, once', async (t) => {
  for (const [platform, type] of [['darwin', 'prevent-app-suspension'], ['win32', 'prevent-display-sleep'], ['linux', 'prevent-display-sleep']]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(platform, async (t2) => {
      const h = createStartHarness(t2, { platform });
      h.start();
      assert.ok(h.log.includes(`power on ${type}`));
      const module = { darwin: 'audio.macos_recorder', win32: 'audio.windows_recorder', linux: 'audio.linux_recorder' }[platform];
      assert.equal(h.spawned[0].args[1], module);
    });
  }
  await t.test('already on', async (t2) => {
    const h = createStartHarness(t2);
    h.rawState.powerSaveId = 3;
    h.start();
    assert.equal(h.log.some((line) => line.startsWith('power on')), false);
    assert.equal(h.state().powerSaveId, 3);
  });
});

test('Windows raises the priority of the running recorder after a moment', async (t) => {
  const run = (name, { platform = 'win32', setPriority = () => {}, change = () => {} }, check) => t.test(name, async (t2) => {
    const h = createStartHarness(t2, { platform });
    const raised = t2.mock.method(os, 'setPriority', setPriority);
    h.start();
    change(h, t2);
    await h.tick(99);
    assert.equal(raised.mock.callCount(), 0);
    await h.tick(1);
    check(raised.mock.calls.map((call) => call.arguments), h);
  });
  await run('running', {}, (calls) => assert.deepEqual(calls, [[4001, os.constants.priority.PRIORITY_HIGH]]));
  await run('replaced', { change: (h) => { h.rawState.pythonProcess = h.createProc(); } }, (calls) => assert.deepEqual(calls, []));
  await run('gone', { change: (h) => { h.service.clearRecordingRuntimeState('gone'); } }, (calls) => assert.deepEqual(calls, []));
  await run('other platform', { platform: 'linux' }, (calls) => assert.deepEqual(calls, []));
  await run('refused', { setPriority: () => { throw new Error('EACCES'); } }, (calls, h) => {
    assert.deepEqual(h.warnings, ['Could not set process priority: EACCES']);
    assert.equal(h.state().process, 1);
  });
});

// ----- Older recorders -----

test('the close of an older recorder cannot touch a newer start', async (t) => {
  let closeFirst = false;
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      spawnTrackedPython: () => {
        // Here the newer session is open and has no process yet.
        if (closeFirst) harness.procs[0].emit('close', 1);
        return harness.createProc();
      },
    }),
  });
  await h.record();
  h.service.clearRecordingRuntimeState('forced');
  h.restart();
  closeFirst = true;
  h.start();
  await flush();
  assert.deepEqual(h.log, ['state starting 2', 'power on prevent-display-sleep']);
  await h.close(1);
  assert.equal(h.log.length, 2);
  assert.deepEqual([h.state().process, h.state().session, h.state().published], [2, 2, 'starting']);
});

test('the close of a replaced recorder is ignored within the same session too', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  h.rawState.pythonProcess = h.createProc();
  h.restart();
  await h.close(1);
  assert.deepEqual(h.log, []);
  assert.equal(h.state().published, 'recording');
});

test('the close of a recorder whose state is gone is still reported', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  h.service.clearRecordingRuntimeState('forced');
  h.restart();
  await h.close(1);
  assert.equal(h.payloads('recording-failed').length, 1);
});

test('a process error counts only for the current recorder and session', async (t) => {
  await t.test('state gone', async (t2) => {
    const h = createStartHarness(t2);
    const answer = h.start();
    h.service.clearRecordingRuntimeState('forced');
    h.restart();
    await h.fail('late');
    assert.deepEqual(h.log, []);
    // It returns before the start time-out is cleared, so that still answers.
    await h.tick(10_000);
    assert.equal(answer.value.code, 'STARTUP_FAILED');
    assert.match(answer.value.message, /within 10 seconds/);
    assert.equal(h.procs[0].killed, false);
  });
  await t.test('newer recorder', async (t2) => {
    const h = createStartHarness(t2);
    await h.record();
    h.rawState.pythonProcess = h.createProc();
    h.restart();
    await h.fail('late');
    assert.deepEqual(h.log, []);
  });
  await t.test('newer session', async (t2) => {
    const h = createStartHarness(t2);
    await h.record();
    h.rawState.activeRecordingSessionId = 99;
    h.restart();
    await h.fail('late');
    assert.deepEqual(h.log, []);
    assert.equal(h.state().published, 'recording');
  });
});

test('late output of an older recorder changes nothing for the newer recording', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  h.service.clearRecordingRuntimeState('forced');
  const newer = h.start();
  h.restart();
  const starting = h.state();
  const late = [
    { type: 'levels', mic: 1, desktop: 1 },
    { type: 'event', event: 'mic_stream_opened' },
    { type: 'event', event: 'audio_mixing' },
    { type: 'warning', code: 'DESKTOP_AUDIO_FAILED', message: 'old warning' },
    { type: 'error', message: 'old error' },
    { type: 'status', message: 'old status' },
    { note: 1, message: 'old note' },
    { success: true, outputPath: h.audioFile('old.opus'), duration: 5 },
  ];
  for (const message of [...late, 'old text\n']) {
    // eslint-disable-next-line no-await-in-loop
    await h.write(message, 1);
  }
  assert.deepEqual(h.log, []);
  assert.deepEqual(h.state(), starting);

  await h.write(READY, 2);
  assert.equal(newer.value.sessionId, 2);
  await h.wait(12_000);
  h.rawState.heartbeatLostWarningActive = true;
  h.restart();
  for (const message of late) {
    // eslint-disable-next-line no-await-in-loop
    await h.write(message, 1);
  }
  assert.deepEqual(h.log, []);
  assert.equal(h.state().lastLevelUpdate, NOW);
  assert.equal(h.state().heartbeatLost, true);
  // The older recording is not saved as the file of the newer one.
  await h.close(1, 2);
  assert.deepEqual(h.meetings, []);
  assert.equal(h.payloads('recording-warning').at(-1).code, 'RECORDER_EXITED');
});

/** A service whose capture list, run after a recorder has closed, finds one recoverable recording. */
function withRecovery() {
  return {
    getBackendModuleArgs: (module, args) => ['-m', module, ...args],
    collectPythonProcessOutput: (proc) => {
      let text = '';
      proc.stdout.on('data', (data) => { text += data; });
      return { assertStdoutWithinLimit() {}, getStdout: () => text, getStderr: () => '' };
    },
  };
}
const FOUND = { success: true, candidates: [{ captureDir: '/r/a.capture', outputStem: 'a', approxDurationSeconds: 60 }], handoffs: [] };

test('a stop that saved nothing offers its audio, but only after the recorder has closed', async (t) => {
  const cases = {
    'no result': [null, 1],
    'a failed result': [{ success: false, code: 'CAPTURE_FINALIZE_FAILED', message: 'Disk full.' }, 1],
    'a time-out': [null, null],
  };
  for (const [name, [result, code]] of Object.entries(cases)) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createStartHarness(t2, { overrides: withRecovery });
      await h.record();
      const stop = h.stop();
      if (result) await h.write(result);
      if (name === 'a time-out') await h.wait(60_000);
      assert.equal(h.spawned.length, 1, 'the recorder still holds its session lock');
      await h.close(code);
      assert.equal(stop.settled, true);
      assert.deepEqual(h.spawned[1].args.slice(0, 2), ['-m', 'audio.capture_recovery']);
      await h.write(FOUND, 2);
      await h.close(0, 2);
      assert.equal(h.service.getRecordingRecoveryState().status, 'available');
      assert.deepEqual(h.notifications.map((copy) => copy.title), ['AvaNevis could not save the recording']);
    });
  }
});

test('a stop that saved the recording, and a discard, look for nothing', async (t) => {
  for (const [command, result] of [['stop', { success: true, outputPath: 'saved.opus', duration: 3 }], ['cancel', { success: true, cancelled: true }]]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(command, async (t2) => {
      const h = createStartHarness(t2, { overrides: withRecovery });
      await h.record();
      const answer = h[command]();
      await h.write(result.outputPath ? { ...result, outputPath: h.audioFile(result.outputPath) } : result);
      await h.close(0);
      assert.equal(answer.value.success, true);
      assert.equal(h.spawned.length, 1);
      assert.deepEqual(h.notifications, []);
    });
  }
});

test('a failed recording and a lost source are told once, and by the system only when the window is not in front', async (t) => {
  const events = {
    'the recorder ends': [async (h) => { await h.close(3); await h.close(3); }, 'AvaNevis stopped recording'],
    'no microphone data': [(h) => h.write({ type: 'warning', code: 'MIC_NO_DATA', message: 'No microphone audio.' }), 'AvaNevis lost the microphone'],
    'no microphone data on Windows': [(h) => h.write({ type: 'warning', code: 'MIC_CALLBACK_STALLED', message: 'No microphone audio.' }), 'AvaNevis lost the microphone'],
    'desktop audio fails twice': [async (h) => {
      await h.write({ type: 'warning', code: 'DESKTOP_AUDIO_FAILED', message: 'Helper gone.' });
      await h.write({ type: 'warning', code: 'DESKTOP_AUDIO_FAILED', message: 'Helper gone.' });
    }, 'AvaNevis lost desktop audio'],
    'no levels': [(h) => h.wait(30_000), 'AvaNevis may have stopped recording'],
  };
  const windows = {
    front: [{ isFocused: () => true, isDestroyed: () => false, isMinimized: () => false, isVisible: () => true }, 0],
    behind: [{ isFocused: () => false, isDestroyed: () => false, isMinimized: () => false, isVisible: () => true }, 1],
    'minimized but still focused': [{ isFocused: () => true, isDestroyed: () => false, isMinimized: () => true, isVisible: () => false }, 1],
    closed: [null, 1],
  };
  for (const [name, [happen, title]] of Object.entries(events)) {
    for (const [place, [window, count]] of Object.entries(windows)) {
      // eslint-disable-next-line no-await-in-loop
      await t.test(`${name}, window ${place}`, async (t2) => {
        const h = createStartHarness(t2);
        h.window = window;
        await h.record();
        await happen(h);
        assert.deepEqual(h.notifications.map((copy) => copy.title), Array(count).fill(title));
        const alerts = h.payloads('recording-warning').filter((warning) => warning.alert);
        const failures = h.payloads('recording-failed');
        assert.equal(alerts.length + failures.length, 1);
      });
    }
  }
});

test('small warnings raise no alarm', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  for (const code of ['DESKTOP_CALLBACK_STALLED', 'NO_DESKTOP_AUDIO_SAMPLES', undefined]) {
    // eslint-disable-next-line no-await-in-loop
    await h.write({ type: 'warning', code, message: 'Small.' });
  }
  assert.deepEqual(h.notifications, []);
  assert.deepEqual(h.payloads('recording-warning').map((warning) => warning.alert), [undefined, undefined, undefined]);
});

test('desktop audio that could not start is told with the start, not when the user left it out', async (t) => {
  for (const [problem, told] of [[{ type: 'error', code: 'DESKTOP_START_TIMEOUT', message: 'Too slow.' }, true], [null, false]]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(problem ? 'failed' : 'left out', async (t2) => {
      const h = createStartHarness(t2);
      const answer = h.start();
      if (problem) await h.write(problem);
      await h.write({ ...READY, desktopStatus: 'unavailable' });
      assert.equal(answer.value.desktopDegraded, true);
      assert.equal(answer.value.desktopFailedToStart, told ? true : undefined);
      assert.deepEqual(h.notifications.map((copy) => copy.title), told ? ['Desktop audio is not recorded'] : []);
    });
  }
});

test('a computer that wakes from sleep does not report a stall, but a recorder that stays silent does', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  await h.tick(3_600_000);
  assert.deepEqual(h.payloads('recording-warning'), []);
  await h.wait(20_000);
  assert.deepEqual(h.payloads('recording-warning').map((warning) => warning.type), ['heartbeat_lost']);
});

test('a desktop-only recording that loses its source is saved and told as ended early', async (t) => {
  const h = createStartHarness(t, { overrides: withRecovery });
  await h.record({ captureMode: 'desktop-only' });
  await h.write({ type: 'error', code: 'DESKTOP_ONLY_SOURCE_LOST', message: 'Desktop audio was lost.', help: 'Check it.' });
  assert.equal(h.state().published, 'stopping');
  // Saving takes a while and sends no levels.
  await h.wait(60_000);
  assert.deepEqual(h.payloads('recording-warning').map((warning) => warning.code), ['DESKTOP_ONLY_SOURCE_LOST']);
  assert.deepEqual(h.notifications, []);
  const audioPath = h.audioFile('early.opus');
  await h.write({ success: true, outputPath: audioPath, duration: 30, endReason: 'DESKTOP_ONLY_SOURCE_LOST' });
  await h.close(0);
  assert.deepEqual(h.meetings.map((meeting) => [meeting.audioPath, meeting.title]), [[audioPath, 'Recording ended early']]);
  const message = 'Desktop audio was lost, so the recording ended early. It was saved to History.';
  assert.deepEqual(h.payloads('recording-saved-during-quit'), [{ sessionId: 1, audioPath, duration: 30, message, alert: true }]);
  assert.deepEqual(h.notifications, [{ title: 'Recording ended early', body: message }]);
  assert.deepEqual(h.payloads('recording-failed'), []);
  assert.equal(h.payloads('recording-warning').length, 1);
  assert.equal(h.state().published, 'idle');
});

test('a desktop-only recording that loses its source without usable audio says why', async (t) => {
  const h = createStartHarness(t);
  await h.record({ captureMode: 'desktop-only' });
  await h.write({ type: 'error', code: 'DESKTOP_ONLY_SOURCE_LOST', message: 'Desktop audio was lost.' });
  await h.write({ success: false, code: 'NO_AUDIO', message: 'Desktop audio was lost before any audio was recorded.' });
  await h.close(1);
  assert.deepEqual(h.payloads('recording-failed').map((failure) => failure.message), ['Desktop audio was lost before any audio was recorded.']);
  assert.equal(h.notifications.length, 1);
});

test('a stop that comes after the recorder ended by itself still gets the recording', async (t) => {
  const h = createStartHarness(t);
  await h.record({ captureMode: 'desktop-only' });
  await h.write({ type: 'error', code: 'DESKTOP_ONLY_SOURCE_LOST', message: 'Desktop audio was lost.' });
  const audioPath = h.audioFile('early.opus');
  await h.write({ success: true, outputPath: audioPath, duration: 30, endReason: 'DESKTOP_ONLY_SOURCE_LOST' });
  const stop = h.stop();
  await h.close(0);
  assert.equal(stop.value?.audioPath, audioPath);
  assert.equal(stop.value.endReason, 'DESKTOP_ONLY_SOURCE_LOST');
});

test('a stop that never reached the recorder says that the recording still runs', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  h.procs[0].stdin.write = () => { throw new Error('EPIPE'); };
  h.stop();
  await flush();
  assert.deepEqual(h.notifications.map((copy) => copy.title), ['AvaNevis could not stop the recording']);
});

test('only the last attempt to start tells that the recording did not start', async (t) => {
  for (const isLastAttempt of [false, true]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(String(isLastAttempt), async (t2) => {
      const h = createStartHarness(t2);
      h.start({ isLastAttempt });
      await h.close(1);
      assert.deepEqual(h.notifications.map((copy) => copy.title), isLastAttempt ? ['AvaNevis could not start recording'] : []);
    });
  }
});

test('the notification of a failed start gives the plain reason, never the recorder\u2019s own text', async (t) => {
  const h = createStartHarness(t, { platform: 'win32' });
  h.start({ isLastAttempt: true });
  const message = 'Recorder failed: Failed to open microphone stream (device 3): [Errno -9996] Invalid device';
  await h.write({ type: 'error', code: 'RECORDER_FAILED', cause: 'MIC_START_FAILED', message });
  await h.close(1);
  assert.deepEqual(h.notifications, [{
    title: 'AvaNevis could not start recording',
    body: 'Recording did not start. The microphone could not be opened. Check that it is connected, that no other app is using it and that Windows lets desktop apps use the microphone, then try again.',
  }]);
});

test('a failed recording puts none of the recorder\u2019s own words on the status line or in a notification', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  const raw = "Recorder failed: [Errno 28] No space left on device: '/home/jane/a.pcm'";
  await h.write({ type: 'error', code: 'RECORDER_FAILED', message: raw });
  await h.close(1);
  assert.deepEqual(h.payloads('recording-progress'), []);
  assert.equal(h.notifications.length, 1);
  assert.doesNotMatch(h.notifications[0].body, /Errno|jane|exit|Recorder failed/);
  assert.match(h.notifications[0].body, /Open AvaNevis to see the result\.$/);
  // The page still gets the raw text, for its log.
  assert.ok(h.payloads('recording-warning').some((warning) => warning.message === raw));
});

test('the notification of lost desktop audio says what to know, never the text of the exception', async (t) => {
  const help = 'Desktop audio capture failed. The saved file will contain microphone audio only.';
  const message = 'Desktop audio recording failed: [Errno -9999] Unanticipated host error. Continuing with microphone audio only.';
  const h = createStartHarness(t);
  await h.record();
  await h.write({ type: 'warning', code: 'DESKTOP_RECORDING_FAILED', message, help });
  assert.deepEqual(h.notifications, [{ title: 'AvaNevis lost desktop audio', body: help }]);
  assert.deepEqual(h.payloads('recording-progress'), []);
});

test('a later desktop loss warning that corrects an earlier one alerts once per code without repeating mute state', async (t) => {
  const partialHelp = 'Desktop audio capture stopped part-way through. The saved file contains the desktop audio captured up to that point, plus the full microphone recording.';
  const micOnlyHelp = 'Desktop audio capture failed. The saved file will contain microphone audio only.';
  const h = createStartHarness(t);
  await h.record();
  h.restart();
  await h.write({ type: 'warning', code: 'DESKTOP_MONITOR_VANISHED', message: 'Desktop monitor vanished.', help: partialHelp });
  await h.write({ type: 'warning', code: 'DESKTOP_SPOOL_FAILED', message: 'Desktop capture spool failed: [Errno 28] No space left on device.', help: micOnlyHelp });
  await h.write({ type: 'warning', code: 'DESKTOP_SPOOL_FAILED', message: 'Desktop capture spool failed: [Errno 28] No space left on device.', help: micOnlyHelp });
  assert.deepEqual(h.payloads('recording-warning').map((w) => [w.code, Boolean(w.alert)]), [
    ['DESKTOP_MONITOR_VANISHED', true],
    ['DESKTOP_SPOOL_FAILED', true],
    ['DESKTOP_SPOOL_FAILED', false],
  ]);
  assert.deepEqual(h.notifications, [
    { title: 'AvaNevis lost desktop audio', body: partialHelp },
    { title: 'AvaNevis lost desktop audio', body: micOnlyHelp },
  ]);
  assert.equal(h.payloads('recording-mute-state-changed').length, 1);
});

test('the notification of a recording that was saved with errors gives a plain reason or none', async (t) => {
  for (const [message, body] of [
    ["Recorder failed: [Errno 28] No space left on device: '/home/jane/a.opus'", 'Storage is full. Open AvaNevis to see the result.'],
    ['Recorder failed: KeyError 7', 'Open AvaNevis to see the result.'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(body, async (t2) => {
      const h = createStartHarness(t2);
      await h.record();
      h.stop();
      await h.write({ success: false, code: 'RECORDER_FAILED', message, outputPath: h.audioFile('a.opus'), duration: 3 });
      await h.close(1);
      await flush();
      assert.deepEqual(h.notifications, [{ title: 'The recording was saved with errors', body }]);
    });
  }
});
