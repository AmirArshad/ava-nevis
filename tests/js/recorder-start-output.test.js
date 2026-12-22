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
      assert.ok(h.output.includes(`Power save blocker disabled (${error ? message : 'recorder process error'})`));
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

// ----- Output -----

test('stdout is read as lines, however it is cut, and text that is not JSON is shown as progress', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  h.restart();
  await h.write('{"type":"event","event":"mic_stre');
  assert.deepEqual(h.log, []);
  await h.write('am_opened"}\r\n{bad json\n[1]\n5\n{"type":"ready"}\n\n{"type":"status","message":"warming up"}\n{"note":1,"message":"plain"}\n{"note":2}\n');
  assert.deepEqual(h.payloads('recording-init-progress'), [{ stage: 'mic_opened', message: 'Microphone ready…' }]);
  assert.deepEqual(h.payloads('recording-progress'), ['{bad json', '5', 'warming up', 'plain']);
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
    ['recording-progress', 'No desktop'],
    ['recording-progress', 'Check it'],
  ]);
  assert.deepEqual(await sent({ type: 'warning', code: 'SLOW_DISK', error: 'slow' }), [
    ['recording-warning', { type: 'warning', code: 'SLOW_DISK', message: 'slow', help: undefined, level: 'warning', sessionId: 1 }],
    ['recording-progress', 'slow'],
  ]);
  assert.deepEqual(await sent({ type: 'warning' }), [
    ['recording-warning', { type: 'warning', code: undefined, message: 'Recorder warning', help: undefined, level: 'warning', sessionId: 1 }],
    ['recording-progress', 'Recorder warning'],
  ]);
  assert.deepEqual(await sent({ type: 'error', code: 'MIC_LOST', error: 'gone', help: 'Reconnect' }), [
    ['recording-warning', { type: 'error', code: 'MIC_LOST', message: 'gone', help: 'Reconnect', level: 'error', sessionId: 1 }],
    ['recording-progress', 'gone'],
    ['recording-progress', 'Reconnect'],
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
});

test('a stall of ten seconds is reported once, and again after the levels came back', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  h.restart();
  await h.tick(10_000);
  assert.deepEqual(h.log, []);
  await h.tick(5000);
  assert.deepEqual(h.payloads('recording-warning'), [{
    type: 'heartbeat_lost', sessionId: 1, message: 'Recording may have stopped unexpectedly. No audio data received for 10+ seconds.',
  }]);
  assert.equal(h.state().heartbeatLost, true);
  await h.tick(20_000);
  assert.equal(h.log.length, 1);
  await h.write({ type: 'levels', mic: 0, desktop: 0 });
  assert.equal(h.state().heartbeatLost, false);
  await h.tick(15_000);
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
      await h.tick(20_000);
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
  assert.deepEqual(h.log, ['send recording-mute-state-changed', 'send recording-warning', 'send recording-progress']);
  assert.equal(h.state().degraded, true);
  assert.equal(h.payloads('recording-warning')[0].type, 'warning');
  await h.write(READY);
  assert.equal(answer.value.desktopDegraded, true);
  h.restart();
  await h.write(lost);
  assert.deepEqual(h.log, ['send recording-warning', 'send recording-progress']);
});

test('the loss of the desktop audio while recording unmutes and publishes it', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  Object.assign(h.rawState, { activeMutedSources: { mic: true, desktop: true }, pendingMuteAcks: { mic: 1, desktop: 2 } });
  h.restart();
  await h.write({ type: 'warning', code: 'DESKTOP_SPOOL_FAILED', message: 'Desktop audio lost.' });
  assert.deepEqual(h.log, [
    'state recording 1', 'send recording-mute-state-changed', 'send recording-warning', 'send recording-progress',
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

test('known fault: late output of an older recorder still counts for the newer recording', async (t) => {
  // It needs a recorder that outlives its state, see the process error after ready. A fix ignores
  // an older recorder and changes this test on purpose.
  const h = createStartHarness(t);
  await h.record();
  await h.fail('kill EPERM');
  await h.record();
  await h.tick(12_000);
  h.rawState.heartbeatLostWarningActive = true;
  h.restart();

  await h.write({ type: 'levels', mic: 1, desktop: 1 }, 1);
  assert.equal(h.state().lastLevelUpdate, NOW + 12_000);
  assert.equal(h.state().heartbeatLost, false);
  await h.write({ type: 'warning', code: 'DESKTOP_AUDIO_FAILED', message: 'old warning' }, 1);
  await h.write({ type: 'error', message: 'old error' }, 1);
  assert.deepEqual(h.payloads('recording-warning').map(({ message, sessionId }) => [message, sessionId]), [['old warning', 1], ['old error', 1]]);
  // Only the desktop state is guarded.
  assert.equal(h.state().degraded, false);

  // The older recording is saved as the file of the newer one when that recorder exits.
  const oldFile = h.audioFile('old.opus');
  await h.write({ success: true, outputPath: oldFile, duration: 5 }, 1);
  assert.equal(h.state().liveResult, oldFile);
  await h.close(1, 2);
  assert.deepEqual(h.meetings.map((meeting) => meeting.audioPath), [oldFile]);
  assert.equal(h.payloads('recording-warning').at(-1).code, 'RECORDER_EXITED_WITH_AUDIO');
  assert.equal(h.payloads('recording-warning').at(-1).sessionId, 2);
});
