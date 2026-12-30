'use strict';

/**
 * Pins every way start-recording can end before a recording runs: what the renderer gets, what
 * is left in the state object, what is cleared and whether the recorder is killed.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRecordingsMaintenanceGate } = require('../../src/main/recordings-maintenance-gate');
const {
  EVENT, IDLE, NOW, READY, STARTING, createStartHarness, flush,
} = require('./recorder-start-harness');

const FRENCH = { engine: 'parakeet', language: 'fr' };
const SPAWNED = ['state starting 1', 'power on prevent-display-sleep', 'spawn 1'];
const CLEARED = ['power off 7', 'state idle null'];

test('a refused start answers with its reason and leaves the state alone', async (t) => {
  const refusals = [
    ['quit', {}, { isQuitCommitted: () => true }, 'QUIT_IN_PROGRESS', 'Cannot start recording while the app is quitting.'],
    ['mode', { captureMode: 'everything' }, {}, 'INVALID_CAPTURE_MODE', 'Choose a valid recording capture mode.'],
    ['audio only', { audioOnly: 'yes' }, {}, 'INVALID_AUDIO_ONLY', 'Choose whether to transcribe this recording.'],
    ['selection', { transcriptionSelection: { engine: 'whisper', language: 'fr' } }, {}, 'WHISPER_RETIRED', null],
    ['microphone', { micId: '' }, {}, 'MISSING_MICROPHONE_SELECTION', 'Select a microphone before starting this recording.'],
    ['desktop', { loopbackId: null }, {}, 'MISSING_DESKTOP_SELECTION', 'Select a desktop audio source before starting this recording.'],
    ['scan', {}, { isRecordingsScanInProgress: () => true }, 'RECORDING_SCAN_IN_PROGRESS',
      'Wait for recording recovery scan to finish before starting a new recording.'],
  ];
  for (const [name, options, overrides, code, message] of refusals) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createStartHarness(t2, { overrides });
      const answer = h.start(options);
      await flush();
      assert.equal(answer.value.code, code);
      assert.deepEqual(Object.keys(answer.value).sort(), ['code', 'message', 'success']);
      assert.equal(answer.value.success, false);
      if (message) assert.equal(answer.value.message, message);
      assert.deepEqual(h.log, [`start -> ${code}`]);
      assert.deepEqual(h.state(), IDLE);
      assert.deepEqual(h.pendingTimeouts(), []);
    });
  }
});

test('refusals are checked in a fixed order', async (t) => {
  const quitting = { value: true };
  const h = createStartHarness(t, {
    overrides: { isQuitCommitted: () => quitting.value, isRecordingsScanInProgress: () => true },
  });
  const wrong = { captureMode: 'everything', audioOnly: 'yes', transcriptionSelection: { engine: 'whisper' }, micId: '' };
  const ask = async (options) => {
    const answer = h.start(options);
    await flush();
    return answer.value.code;
  };
  assert.equal(await ask(wrong), 'QUIT_IN_PROGRESS');
  quitting.value = false;
  assert.equal(await ask(wrong), 'INVALID_CAPTURE_MODE');
  assert.equal(await ask({ ...wrong, captureMode: 'mic-only' }), 'INVALID_AUDIO_ONLY');
  assert.equal(await ask({ ...wrong, captureMode: 'mic-only', audioOnly: false }), 'WHISPER_RETIRED');
  assert.equal(await ask({ micId: '' }), 'MISSING_MICROPHONE_SELECTION');
  assert.equal(await ask({}), 'RECORDING_SCAN_IN_PROGRESS');
});

test('an untrusted sender is rejected before anything is read', async (t) => {
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      assertTrustedRendererSender: () => { throw new Error('untrusted'); },
      isQuitCommitted: () => { harness.log.push('quit read'); return true; },
    }),
  });
  await assert.rejects(h.handlers['start-recording'](EVENT, {}), /untrusted/);
  assert.deepEqual(h.log, []);
  assert.deepEqual(h.state(), IDLE);
});

test('a call without options is refused for its missing microphone', async (t) => {
  const h = createStartHarness(t);
  for (const options of [undefined, null]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await h.handlers['start-recording'](EVENT, options)).code, 'MISSING_MICROPHONE_SELECTION');
  }
});

test('the transcription request is resolved for the target options, else for this machine', async (t) => {
  const cases = [
    ['given', 'linux', () => ({ platform: 'win32', arch: 'x64', osRelease: '10.0.26100' }), 'parakeet-onnx-win-cpu-v1'],
    ['none', 'linux', () => null, 'parakeet-onnx-linux-cpu-v1'],
    ['throws', 'darwin', () => { throw new Error('not ready'); }, 'parakeet-mlx-metal-v1'],
    ['no function', 'win32', null, 'parakeet-onnx-win-cpu-v1'],
  ];
  for (const [name, platform, getTranscriptionTargetOptions, adapterId] of cases) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createStartHarness(t2, {
        platform, overrides: { getTranscriptionTargetOptions },
      });
      t2.mock.method(os, 'release', () => (platform === 'darwin' ? '24.0.0' : '10.0.26100'));
      h.start({ transcriptionSelection: FRENCH, audioOnly: true });
      const { args } = h.spawned[0];
      const request = JSON.parse(args[args.indexOf('--transcription-selection') + 1]);
      assert.equal(request.adapterId, adapterId);
      assert.deepEqual(h.state().request, request);
      assert.equal(h.state().audioOnly, true);
      assert.equal(args.at(-1), '--audio-only');
    });
  }
});

test('a gate refusal is passed on, with defaults for a bare one, and nothing is released', async (t) => {
  for (const [admission, expected] of [
    [{ ok: false, code: 'RECORDING_RECOVERY_IN_PROGRESS', message: 'Recovering.' },
      { success: false, code: 'RECORDING_RECOVERY_IN_PROGRESS', message: 'Recovering.' }],
    [{ ok: false }, {
      success: false,
      code: 'RECORDING_SCAN_IN_PROGRESS',
      message: 'Wait for recording recovery scan to finish before starting a new recording.',
    }],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(expected.code, async (t2) => {
      const h = createStartHarness(t2, {
        overrides: (harness) => ({
          recordingsMaintenanceGate: {
            admitStartRecording: async () => admission,
            release: (owner) => harness.log.push(`release ${owner}`),
          },
        }),
      });
      const answer = h.start();
      await flush();
      assert.deepEqual(answer.value, expected);
      assert.deepEqual(h.log, [`start -> ${expected.code}`]);
      assert.deepEqual(h.state(), IDLE);
    });
  }
});

function gateThatLogs(h, admit = () => {}) {
  return {
    recordingsMaintenanceGate: {
      admitStartRecording: async () => { admit(); return { ok: true, owner: 'start' }; },
      release: (owner) => h.log.push(`release ${owner}`),
    },
  };
}

test('a start discarded while it waited for the gate releases it and takes no session', async (t) => {
  const h = createStartHarness(t, {
    overrides: (harness) => gateThatLogs(harness, () => { void harness.service.cancelRecordingProcess(); }),
  });
  const answer = h.start();
  await flush();
  assert.deepEqual(answer.value, {
    success: false,
    cancelled: true,
    code: 'RECORDING_CANCELLED',
    message: 'Recording was discarded before it finished starting.',
  });
  assert.deepEqual(h.log, ['release start', 'start -> RECORDING_CANCELLED']);
  assert.deepEqual(h.state(), { ...IDLE, generation: 1 });
});

test('a session opens as starting before the gate is released', async (t) => {
  let seen = null;
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      ...gateThatLogs(harness),
      onCaptureStateChanged: (state) => {
        seen = seen || { ...harness.state(), captureMode: state.captureMode };
        harness.log.push(`state ${state.state} ${state.sessionId}`);
      },
    }),
  });
  // Left over from an earlier session: the new one must not inherit it.
  Object.assign(h.rawState, {
    activeMutedSources: { mic: true, desktop: true }, pendingMuteAcks: { mic: 2, desktop: 3 }, activeDesktopDegraded: true,
    lastLiveRecorderResult: { audioPath: 'old' }, suppressUnexpectedExitAfterStopTimeout: true, heartbeatLostWarningActive: true,
  });
  h.start({ captureMode: 'mic-only' });
  await flush();
  assert.deepEqual(h.log, ['state starting 1', 'release start', ...SPAWNED.slice(1)]);
  assert.equal(seen.captureMode, 'mic-only');
  assert.deepEqual([seen.session, seen.counter, seen.muted, seen.acks, seen.degraded, seen.process],
    [1, 1, { mic: false, desktop: false }, { mic: 0, desktop: 0 }, false, null]);
  assert.deepEqual(h.state(), { ...STARTING, mode: 'mic-only' });
});

test('a second start is busy in every phase, takes no session and releases the gate', async (t) => {
  const h = createStartHarness(t, { overrides: gateThatLogs });
  const refused = async () => {
    h.restart();
    const before = h.state();
    const answer = h.start();
    await flush();
    assert.deepEqual(answer.value, {
      success: false, code: 'RECORDER_BUSY', message: 'Recorder is already active or finishing a previous recording.',
    });
    assert.deepEqual(h.log, ['release start', 'start -> RECORDER_BUSY']);
    assert.deepEqual(h.state(), before);
  };
  h.start();
  await flush();
  await refused();
  await h.write({ type: 'event', event: 'recording_started' });
  await refused();
  h.stop();
  await flush();
  await refused();
  // The stop and cancel promises count on their own, without a process.
  h.rawState.pythonProcess = null;
  await refused();
  Object.assign(h.rawState, { recordingStopPromise: null, recordingCancelPromise: Promise.resolve() });
  await refused();
});

test('a quit confirmed while a start waits for the gate stops the start before anything is reserved', async (t) => {
  let quitting = false;
  const gate = createRecordingsMaintenanceGate();
  const h = createStartHarness(t, {
    overrides: { recordingsMaintenanceGate: gate, isQuitCommitted: () => quitting },
  });
  assert.equal(gate.tryAcquire('scan'), true);
  const answer = h.start();
  await flush();
  assert.deepEqual(h.log, []);
  quitting = true;
  gate.release('scan');
  await flush();
  assert.equal(answer.value.code, 'QUIT_IN_PROGRESS');
  assert.deepEqual(h.log, ['start -> QUIT_IN_PROGRESS']);
  assert.deepEqual(h.procs, []);
  assert.equal(gate.getOwner(), 'idle');
  assert.deepEqual(h.state(), IDLE);
});

// ----- Failures before the recorder is ready -----

const failed = (message, reason) => ({ success: false, code: 'STARTUP_FAILED', sessionId: 1, message, ...(reason && { reason }) });
const CANCELLED = {
  success: false,
  cancelled: true,
  code: 'RECORDING_CANCELLED',
  sessionId: 1,
  message: 'Recording was discarded before it finished starting.',
};

test('a cancel from inside the starting publish ends the start before any set-up', async (t) => {
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      onCaptureStateChanged: (state) => {
        harness.log.push(`state ${state.state} ${state.sessionId}`);
        if (state.state === 'starting') void harness.service.cancelRecordingProcess();
      },
    }),
  });
  const answer = h.start();
  await flush();
  assert.deepEqual(answer.value, CANCELLED);
  assert.deepEqual(h.log, ['state starting 1', 'state cancelling 1', 'state idle null', 'start -> RECORDING_CANCELLED']);
  assert.deepEqual(h.state(), { ...IDLE, generation: 1, counter: 1 });
  assert.deepEqual(h.pendingTimeouts(), []);
});

test('a start leaves the recordings folder to the recorder, so a disk that hangs cannot stop the app', async (t) => {
  const look = (name) => () => { throw new Error(`${name} would hang`); };
  const h = createStartHarness(t, { overrides: { fs: { ...fs, existsSync: look('existsSync'), mkdirSync: look('mkdirSync') } } });
  const answer = await h.record();
  await flush();
  assert.equal(answer.value.success, true);
  assert.equal(h.spawned.length, 1);
});

test('a throw during set-up settles the start and undoes what was set', async (t) => {
  const boom = () => { throw new Error('boom'); };
  const throwing = (log, text) => (...args) => { log.push([text, ...args].join(' ')); throw new Error('boom'); };
  const cases = [
    ['user data path', () => ({ app: { getPath: boom } }), ['state starting 1', 'state idle null']],
    ['power save', (h) => ({ powerSaveBlocker: { start: throwing(h.log, 'power on'), stop: boom } }),
      ['state starting 1', 'power on prevent-display-sleep', 'state idle null']],
    ['recorder module', () => ({ resolveRecorderModule: boom }), [...SPAWNED.slice(0, 2), ...CLEARED]],
    ['spawn', (h) => ({ spawnTrackedPython: throwing(h.log, 'spawn') }), null],
  ];
  for (const [name, overrides, log] of cases) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createStartHarness(t2, { overrides });
      const answer = h.start({ audioOnly: true });
      await flush();
      assert.deepEqual(answer.value, failed('boom'));
      if (log) assert.deepEqual(h.log, [...log, 'start -> STARTUP_FAILED']);
      else assert.equal(h.log.at(-2), 'state idle null');
      assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
      assert.deepEqual(h.pendingTimeouts(), []);
      assert.deepEqual(h.procs, []);
    });
  }
});

test('an error without a message still answers', async (t) => {
  const h = createStartHarness(t, { overrides: { resolveRecorderModule: () => { throw null; } } }); // eslint-disable-line no-throw-literal
  const answer = h.start();
  await flush();
  assert.deepEqual(answer.value, failed('Failed to start recording.'));
});

test('the state is ready for the recorder when it is spawned', async (t) => {
  let atSpawn = null;
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      spawnTrackedPython: (args, options) => {
        atSpawn = harness.state();
        harness.spawned.push({ args, options });
        const proc = harness.createProc();
        const on = proc.stdin.on.bind(proc.stdin);
        proc.stdin.on = (...rest) => { harness.log.push(`stdin listener, process ${harness.state().process}`); return on(...rest); };
        return proc;
      },
    }),
  });
  h.start({ audioOnly: true, transcriptionSelection: FRENCH });
  assert.equal(atSpawn.audioOnly, true);
  assert.equal(atSpawn.request.language, 'fr');
  assert.equal(atSpawn.powerSaveId, 7);
  assert.equal(atSpawn.process, null);
  assert.deepEqual(h.log.slice(-1), ['stdin listener, process null']);
  const { args, options } = h.spawned[0];
  const output = args[args.indexOf('--output') + 1];
  assert.equal(output, path.join(h.recordingsDir, 'recording_2023-11-14T22-13-20-000Z.wav'));
  assert.deepEqual(args.slice(0, 10), [
    '-m', 'audio.linux_recorder', '--mic', '0', '--loopback', '1', '--capture-mode', 'mic-and-desktop', '--output', output,
  ]);
  assert.deepEqual(options, { cwd: h.userData, env: { AVANEVIS_FFMPEG: 'ffmpeg' } });
  assert.doesNotThrow(() => h.procs[0].stdin.emit('error', new Error('EPIPE')));
});

test('a second recording in the same second gets files of its own', async (t) => {
  const h = createStartHarness(t);
  const started = [];
  for (let index = 0; index < 2; index += 1) {
    h.start();
    const { args } = h.spawned[index];
    started.push([args[args.indexOf('--output') + 1], h.rawState.activeCaptureDir]);
    h.procs[index].emit('close', 1);
    // eslint-disable-next-line no-await-in-loop
    await flush();
    t.mock.timers.tick(789);
  }
  assert.deepEqual(started, ['000Z', '789Z'].map((end) => ['wav', 'capture'].map(
    (type) => path.join(h.recordingsDir, `recording_2023-11-14T22-13-20-${end}.${type}`))));
});

test('the recorder of Windows and macOS gets the names of the devices that it records', async (t) => {
  const devices = { micId: '3', micDevice: { id: '3', name: 'Größe', hostApi: 'MME' }, loopbackId: '9', loopbackDevice: { id: '9', name: 'TV', hostApi: 'WASAPI' } };
  for (const [platform, captureMode, names] of [
    ['win32', 'mic-and-desktop', { mic: { name: 'Größe', hostApi: 'MME' }, desktop: { name: 'TV', hostApi: 'WASAPI' } }],
    ['darwin', 'mic-only', { mic: { name: 'Größe', hostApi: 'MME' } }],
    ['linux', 'mic-only', undefined],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(platform, async (t2) => {
      const h = createStartHarness(t2, { platform });
      h.start({ ...devices, captureMode });
      const { args } = h.spawned[0];
      const at = args.indexOf('--chosen-devices');
      assert.deepEqual(at < 0 ? undefined : JSON.parse(args[at + 1]), names);
    });
  }
});

test('a recorder without output pipes fails the start, and its error event does not end the app', async (t) => {
  // Node gives such a process when it runs out of file handles. It has no pid and reports EMFILE right after.
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      spawnTrackedPython: () => Object.assign(harness.createProc(), { stdout: undefined, stderr: undefined, pid: undefined }),
    }),
  });
  const answer = h.start();
  await flush();
  assert.equal(answer.value.code, 'STARTUP_FAILED');
  assert.match(answer.value.message, /too many files are open/);
  assert.equal(answer.value.reason, 'TOO_MANY_OPEN_FILES');
  assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
  assert.equal(h.procs[0].killed, false);
  h.restart();
  await h.fail('spawn EMFILE');
  assert.deepEqual(h.log, []);
  assert.deepEqual(h.pendingTimeouts(), []);
});

test('a throw after the output is wired detaches it again and ends the recorder', async (t) => {
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      spawnTrackedPython: () => {
        const proc = harness.createProc();
        proc.stderr.on = () => { throw new Error('no stderr'); };
        return proc;
      },
    }),
  });
  const answer = h.start();
  await flush();
  assert.deepEqual(answer.value, failed('no stderr'));
  assert.equal(h.procs[0].stdout.listenerCount('data'), 0);
  assert.equal(h.procs[0].killed, true);
  assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
});

test('a cancel from inside the spawn settles the start, and the set-up still runs to its end', async (t) => {
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      spawnTrackedPython: () => {
        void harness.service.cancelRecordingProcess();
        return harness.createProc();
      },
    }),
  });
  const answer = h.start();
  assert.equal(h.state().generation, 1);
  await flush();
  assert.deepEqual(answer.value, CANCELLED);
  // The second cancel comes from the check after the spawn. The state is idle by then, so it only counts.
  assert.deepEqual(h.state(), { ...IDLE, process: 1, generation: 2, counter: 1 });
  assert.equal(h.procs[0].listenerCount('close'), 1);
  assert.equal(h.procs[0].listenerCount('error'), 1);
  await h.tick(10_000);
  assert.equal(h.procs[0].killed, false);
  // The start is settled, so a later error does not settle it again and detach the output.
  await h.fail('late');
  assert.equal(h.procs[0].stdout.listenerCount('data'), 1);
});

test('a failed cancel after the spawn is logged', async (t) => {
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      spawnTrackedPython: () => {
        void harness.service.cancelRecordingProcess();
        return harness.createProc();
      },
    }),
  });
  const answer = h.start();
  // A stop sent in the same turn makes that cancel fail.
  h.rawState.stopCommandSent = true;
  await flush();
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /^Post-spawn cancel failed: Recording is already stopping/);
  assert.deepEqual(answer.value, CANCELLED);
});

test('an exit before ready answers with the first recorder error, else the exit code and a tip', async (t) => {
  const stage = (event) => ({ type: 'event', event });
  const refresh = '\n\nTip: Try refreshing your audio devices or restarting the app.';
  const inUse = '\n\nTip: Check that your selected audio devices are not in use by another application.';
  const cases = [
    ['nothing said', [], 1, `Recording failed to start. Process exited with code 1.${refresh}`, 'RECORDER_EXITED'],
    ['no exit code', [], null, `Recording failed to start. Process exited without an exit code.${refresh}`, 'RECORDER_EXITED'],
    ['configuring', [stage('configuring_devices')], 2, `Recording failed to start. Process exited with code 2.${inUse}`, 'RECORDER_EXITED'],
    ['microphone open', [stage('mic_stream_opened')], 2, 'Recording failed to start. Process exited with code 2.', 'RECORDER_EXITED'],
    ['two errors', [{ type: 'error', code: 'A', message: 'first' }, { type: 'error', code: 'B', message: 'second' }], 1, 'first', 'A'],
    ['error field', [{ type: 'error', error: 'only error' }], 1, 'only error'],
    // A recorder that sends one general code can name the cause beside it.
    ['cause', [{ type: 'error', code: 'RECORDER_FAILED', cause: 'MIC_START_FAILED', message: 'third' }], 1, 'third', 'MIC_START_FAILED'],
  ];
  for (const [name, messages, code, message, reason] of cases) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createStartHarness(t2);
      const answer = h.start();
      assert.deepEqual(h.pendingTimeouts(), [10_000]);
      // eslint-disable-next-line no-await-in-loop
      for (const item of messages) await h.write(item);
      h.restart();
      await h.close(code);
      assert.deepEqual(answer.value, failed(message, reason));
      assert.deepEqual(h.log, [...CLEARED, 'start -> STARTUP_FAILED']);
      assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
      assert.deepEqual(h.pendingTimeouts(), []);
      assert.equal(h.procs[0].stdout.listenerCount('data'), 0);
    });
  }
});

test('a recorder that cannot be spawned answers with the error, and the later close changes nothing', async (t) => {
  for (const [error, message] of [[new Error('spawn ENOENT'), 'spawn ENOENT'], [undefined, 'Recorder process failed to start.']]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(message, async (t2) => {
      const h = createStartHarness(t2);
      const answer = h.start();
      h.restart();
      await h.failSpawn(error);
      assert.deepEqual(h.pendingTimeouts(), []);
      assert.deepEqual(answer.value, failed(message, 'RECORDER_NOT_STARTED'));
      await h.close(-2);
      assert.deepEqual(h.log, [...CLEARED, 'start -> STARTUP_FAILED']);
      assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
      assert.equal(h.procs[0].killed, false);
      assert.equal(h.procs[0].stdout.listenerCount('data'), 0);
    });
  }
});

test('a recorder that is not ready in time is cancelled and then ended, with guidance for the stage it reached', async (t) => {
  const stage = (event) => ({ type: 'event', event });
  const slow = '\n\nThe audio system is taking longer than expected to initialize.\nThis can happen on first launch. Please try again.';
  const devices = '\n\nAudio device configuration is taking too long.\nCheck that your devices are properly connected and not in use.';
  const streams = '\n\nAudio streams are opening but not fully ready.\nTry selecting different audio devices or restarting the app.';
  const late = (seconds) => `Recording failed to start within ${seconds} seconds.`;
  const cases = [
    ['later start', {}, null, null, 10_000, `${late(10)}${slow}`],
    ['first start', { isFirstRecording: true }, null, null, 15_000, `${late(15)}${slow}`],
    ['given limit', {}, 2500, null, 2500, `${late(2.5)}${slow}`],
    ['unusable limit', {}, 0, null, 10_000, `${late(10)}${slow}`],
    ['configuring', {}, null, stage('configuring_devices'), 10_000, `${late(10)}${devices}`],
    ['microphone', {}, null, stage('mic_stream_opened'), 10_000, `${late(10)}${streams}`],
    ['desktop', {}, null, stage('desktop_stream_opened'), 10_000, `${late(10)}${streams}`],
    ['other stage', {}, null, stage('desktop_capture_disabled'), 10_000, late(10)],
    ['recorder error', {}, null, { type: 'error', message: 'mic denied' }, 10_000, 'mic denied'],
  ];
  for (const [name, options, recordingStartupTimeoutMs, message, limit, expected] of cases) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createStartHarness(t2, { overrides: { recordingStartupTimeoutMs } });
      const answer = h.start(options);
      if (message) await h.write(message);
      h.restart();
      await h.tick(limit - 1);
      assert.equal(answer.settled, false);
      await h.tick(1);
      assert.deepEqual(h.log, ['state cancelling 1', 'stdin 1: cancel']);
      // macOS and Linux do not read it while they start, so the wait has an end.
      await h.tick(4999);
      assert.equal(answer.settled, false);
      await h.tick(1);
      // A recorder that named a fault keeps its own cause.
      assert.deepEqual(answer.value, failed(expected, message?.type === 'error' ? undefined : 'START_TIMEOUT'));
      assert.deepEqual(h.log, ['state cancelling 1', 'stdin 1: cancel', 'kill 1 SIGTERM', ...CLEARED, 'start -> STARTUP_FAILED']);
      assert.deepEqual(h.state(), { ...IDLE, generation: 1, counter: 1 });
      assert.equal(h.procs[0].stdout.listenerCount('data'), 0);
      await h.close(null);
      assert.equal(h.log.length, 6);
    });
  }
});

test('a recorder that takes the cancel of the time-out is not killed, and the start still says why', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  await h.tick(10_000);
  // Ready comes too late to count.
  await h.write({ type: 'event', event: 'recording_started' });
  assert.equal(answer.settled, false);
  await h.write({ success: true, cancelled: true });
  await h.close(0);
  assert.equal(answer.value.code, 'STARTUP_FAILED');
  assert.match(answer.value.message, /within 10 seconds/);
  assert.equal(h.procs[0].killed, false);
  assert.deepEqual(h.pendingTimeouts(), []);
  assert.deepEqual(h.state(), { ...IDLE, generation: 1, counter: 1 });
  assert.equal((await h.record()).value.success, true);
});

test('a start stays in view until the recorder that was not ready has closed', async (t) => {
  let ended = null;
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      terminateProcessBestEffort: (proc) => {
        harness.log.push(`terminate ${proc.number}`);
        return new Promise((resolve) => { ended = resolve; });
      },
    }),
  });
  const answer = h.start();
  await h.tick(10_000);
  const discard = h.cancel();
  await h.tick(5000);
  assert.equal(h.log.at(-1), 'terminate 1');
  assert.deepEqual([answer.settled, h.state().process, h.state().published], [false, 1, 'cancelling']);
  // It does not even close: the start and a discard that joined are answered all the same.
  ended();
  await flush();
  assert.equal(answer.value.code, 'STARTUP_FAILED');
  assert.ok(discard.error);
  assert.equal(h.state().published, 'idle');
});

test('macOS gives a start with desktop audio the time that its helper may take', async (t) => {
  for (const [platform, captureMode, isFirstRecording, limit] of [
    ['darwin', 'mic-and-desktop', true, 35_000], ['darwin', 'desktop-only', false, 30_000], ['darwin', 'mic-only', false, 10_000],
    ['linux', 'mic-and-desktop', false, 10_000], ['win32', 'mic-and-desktop', true, 15_000],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(`${platform} ${captureMode}`, async (t2) => {
      const h = createStartHarness(t2, { platform });
      h.start({ captureMode, isFirstRecording });
      assert.ok(h.pendingTimeouts().includes(limit), `${h.pendingTimeouts()}`);
    });
  }
});

test('the time-out never ends the process of another start', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  h.rawState.pythonProcess = h.createProc();
  await h.tick(15_000);
  assert.equal(answer.value.code, 'STARTUP_FAILED');
  assert.deepEqual(h.procs.map((proc) => proc.killed), [false, false]);
});

test('the time-out leaves a cancelled start to the cancel, whichever sign of it is left', async (t) => {
  for (const sign of [{ recordingCancelPromise: Promise.resolve() }, { cancelCommandSent: true }, { startupCancelGeneration: 1 }]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(Object.keys(sign)[0], async (t2) => {
      const h = createStartHarness(t2);
      const answer = h.start();
      Object.assign(h.rawState, sign);
      h.restart();
      await h.tick(10_000);
      assert.equal(answer.settled, false);
      assert.deepEqual(h.log, []);
      assert.equal(h.state().session, 1);
    });
  }
});

// ----- Stop, cancel and quit before the recorder is ready -----

test('a cancel before ready settles both calls when the recorder closes', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  h.restart();
  const cancel = h.cancel();
  await flush();
  assert.deepEqual(h.state(), {
    ...STARTING, cancelPromise: true, cancelSent: true, published: 'cancelling', generation: 1,
  });
  // Neither a late ready nor the time-out may end it.
  await h.write({ type: 'event', event: 'recording_started' });
  await h.tick(10_000);
  assert.equal(answer.settled, false);
  await h.write({ success: true, cancelled: true });
  await h.close(0);
  assert.deepEqual(answer.value, CANCELLED);
  assert.deepEqual(cancel.value, { success: true, cancelled: true });
  // Idle is published by the start and again by the cancel.
  assert.deepEqual(h.log, [
    'state cancelling 1', 'stdin 1: cancel', 'power off 7', 'state idle null', 'state idle null',
    'start -> RECORDING_CANCELLED', 'cancel -> ok',
  ]);
  assert.deepEqual(h.state(), { ...IDLE, generation: 1, counter: 1 });
  assert.equal(h.procs[0].killed, false);
  assert.equal(h.procs[0].stdout.listenerCount('data'), 0);
});

test('a cancel before ready clears the start time-out when the recorder closes', async (t) => {
  const h = createStartHarness(t);
  h.start();
  assert.deepEqual(h.pendingTimeouts(), [10_000]);
  h.cancel();
  await h.write({ success: true, cancelled: true });
  await h.close(0);
  assert.deepEqual(h.pendingTimeouts(), []);
});

test('a cancel that cannot be written ends the recorder and still discards the start', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  h.procs[0].stdin.write = () => { throw new Error('EPIPE'); };
  const cancel = h.cancel();
  await flush();
  assert.equal(h.log.at(-1), 'kill 1 SIGTERM');
  await h.close(null);
  assert.deepEqual(answer.value, CANCELLED);
  assert.equal(cancel.error.code, 'RECORDING_CANCEL_FAILED');
  assert.deepEqual(h.state(), { ...IDLE, generation: 1, counter: 1 });
});

test('a cancel that times out leaves the start pending until the recorder closes', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  const cancel = h.cancel();
  await h.tick(30_000);
  await h.tick(2000);
  assert.equal(cancel.error.code, 'RECORDING_CANCEL_TIMEOUT');
  assert.equal(answer.settled, false);
  assert.deepEqual(h.state(), { ...STARTING, published: 'cancelling', generation: 1 });
  await h.close(null);
  assert.equal(answer.value.code, 'STARTUP_FAILED');
  assert.deepEqual(h.state(), { ...IDLE, generation: 1, counter: 1 });
});

test('an error of a recorder that was spawned is left to its close', async (t) => {
  // For example a signal that failed: the recorder still runs.
  const h = createStartHarness(t);
  const answer = h.start();
  await h.fail('kill EPERM');
  assert.equal(answer.settled, false);
  assert.deepEqual(h.state(), STARTING);
  assert.deepEqual(h.pendingTimeouts(), [10_000]);
  const cancel = h.cancel();
  await flush();
  await h.fail('kill EPERM');
  assert.deepEqual([answer.settled, cancel.settled, h.state().published], [false, false, 'cancelling']);
  await h.write({ success: true, cancelled: true });
  await h.close(0);
  assert.deepEqual(answer.value, CANCELLED);
  assert.deepEqual(cancel.value, { success: true, cancelled: true });
});

const STOPPED = {
  success: false,
  cancelled: true,
  code: 'RECORDING_STOPPED',
  sessionId: 1,
  message: 'Recording was stopped before it finished starting.',
};

test('a stop before ready answers the start when the recorder closes', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  h.restart();
  const stop = h.stop();
  await flush();
  assert.deepEqual(h.state(), { ...STARTING, stopPromise: true, stopSent: true, published: 'stopping' });
  await h.close(1);
  // Nothing was recorded yet, so this is a discard and not a failed save.
  assert.deepEqual(stop.value, { success: true, cancelled: true });
  assert.deepEqual(answer.value, STOPPED);
  assert.deepEqual(h.pendingTimeouts(), []);
  assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
  assert.deepEqual(h.log.slice(0, 4), ['stdin 1: stop', 'state stopping 1', ...CLEARED]);
  assert.deepEqual(h.log.slice(4).sort(), ['start -> RECORDING_STOPPED', 'stop -> ok']);
});

test('a recorder that becomes ready while it stops stays stopping, and its audio goes to the stop', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  const stop = h.stop();
  await h.write({ type: 'event', event: 'recording_started' });
  assert.equal(answer.settled, false);
  const running = h.state();
  assert.deepEqual([running.published, running.heartbeat, running.diskMonitor, running.stopPromise], ['stopping', false, false, true]);
  const audioPath = h.audioFile('stopped.opus');
  await h.write({ success: true, outputPath: audioPath, duration: 1 });
  await h.close(0);
  assert.equal(stop.value.audioPath, audioPath);
  assert.deepEqual(answer.value, STOPPED);
  assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
});

test('the start time-out leaves a recorder that is stopping alone', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  const stop = h.stop();
  await flush();
  h.restart();
  await h.tick(10_000);
  await h.fail('kill EPERM');
  await h.tick(10_000);
  assert.deepEqual(h.log, []);
  assert.deepEqual([answer.settled, stop.settled, h.state().process, h.state().published], [false, false, 1, 'stopping']);
  const audioPath = h.audioFile('saved.opus');
  await h.write({ success: true, outputPath: audioPath, duration: 1 });
  await h.close(0);
  assert.equal(stop.value.audioPath, audioPath);
  assert.equal(answer.value.code, 'RECORDING_STOPPED');
});

test('a stop that cannot be sent leaves the recording running and watched', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  h.procs[0].stdin.write = () => { throw new Error('EPIPE'); };
  const stop = h.stop();
  await flush();
  assert.match(stop.error.message, /Could not send stop command/);
  assert.deepEqual([h.state().process, h.state().published, h.state().heartbeat], [1, 'recording', true]);
});

test('a forced quit before ready answers the start when the killed recorder closes', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start();
  h.restart();
  h.service.forceKillRecordingOnShutdown();
  h.service.clearRecordingRuntimeState('forced quit');
  await h.close(null);
  assert.equal(answer.value.code, 'STARTUP_FAILED');
  assert.deepEqual(h.log, ['kill 1 SIGKILL', ...CLEARED, 'start -> STARTUP_FAILED']);
  assert.deepEqual(h.pendingTimeouts(), []);
  assert.deepEqual(h.state(), { ...IDLE, counter: 1 });
});

// ----- The countdown: the recorder opens the devices, and keeps audio from its end -----

const STARTED = { type: 'event', event: 'capture_started', message: 'Recording started!' };
const HELD = { countdownMs: 3000 };

test('a recorder that is ready before the countdown ends keeps no audio until then', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start(HELD);
  assert.ok(h.spawned[0].args.includes('--hold-capture'));
  await h.wait(1000);
  await h.write({ ...READY });
  await h.write({ type: 'levels', mic: 0.1, desktop: 0.1 });
  h.restart();
  await h.wait(1000);
  assert.deepEqual([h.log, answer.settled, h.state().published, h.state().heartbeat], [[], false, 'starting', false]);
  await h.wait(1000);
  assert.deepEqual(h.log, ['stdin 1: begin_capture']);
  assert.equal(answer.settled, false, 'only the recorder knows when it began');
  await h.tick(40);
  await h.write(STARTED);
  assert.deepEqual([answer.value.success, answer.value.startedAt], [true, NOW + 3040]);
  assert.deepEqual([h.state().published, h.state().startedAt, h.state().heartbeat], ['recording', NOW + 3040, true]);
  await h.write(STARTED);
  assert.equal(h.log.filter((line) => line.startsWith('start ->')).length, 1);
});

test('a recorder that is slower than the countdown begins as soon as it is ready', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start(HELD);
  await h.wait(8000);
  assert.equal(h.log.includes('stdin 1: begin_capture'), false);
  await h.write({ ...READY });
  assert.equal(h.log.filter((line) => line === 'stdin 1: begin_capture').length, 1);
  await h.write(STARTED);
  assert.equal(answer.value.startedAt, NOW + 8000);
});

test('a recorder that begins by itself is shown at once', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start(HELD);
  await h.write({ ...READY });
  h.procs[0].stdin.write = () => { throw new Error('EPIPE'); };
  await h.wait(3000);
  assert.equal(answer.settled, false);
  await h.write(STARTED);
  assert.equal(answer.value.success, true);
});

test('the countdown counts from the start call, also while it waits for admission', async (t) => {
  let admit;
  const gate = { admitStartRecording: () => new Promise((resolve) => { admit = () => resolve({ ok: true, owner: 'start' }); }), release() {} };
  const h = createStartHarness(t, { overrides: { recordingsMaintenanceGate: gate } });
  h.start(HELD);
  await h.wait(2000);
  admit();
  await flush();
  await h.write({ ...READY });
  await h.wait(1000);
  assert.equal(h.log.at(-1), 'stdin 1: begin_capture');
});

test('the start time-out leaves room for the countdown, which has a limit itself', async (t) => {
  for (const [countdownMs, held, timeout] of [[3000, true, 13_000], [60_000, true, 20_000], [0, false, 10_000], ['x', false, 10_000], [undefined, false, 10_000]]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(String(countdownMs), async (t2) => {
      const h = createStartHarness(t2);
      h.start({ countdownMs });
      assert.equal(h.spawned[0].args.includes('--hold-capture'), held);
      assert.ok(h.pendingTimeouts().includes(timeout));
      assert.equal(h.pendingTimeouts().length, held ? 2 : 1);
    });
  }
});

test('a recorder that is told to begin and never does is ended', async (t) => {
  const h = createStartHarness(t);
  const answer = h.start(HELD);
  await h.write({ ...READY });
  await h.wait(13_000);
  assert.equal(h.log.at(-1), 'stdin 1: cancel');
  await h.write({ success: true, cancelled: true });
  await h.close(0);
  assert.equal(answer.value.code, 'STARTUP_FAILED');
});

test('a discard, a stop or a quit during the countdown ends as a discard, and the recorder never begins', async (t) => {
  for (const [command, code] of [['cancel', 'RECORDING_CANCELLED'], ['stop', 'RECORDING_STOPPED'], ['quit', 'RECORDING_STOPPED']]) {
    for (const [end, result, exitCode] of [['confirmed', { success: true, cancelled: true }, 0], ...(command === 'cancel' ? [] : [['failed', { success: false, message: 'No audio.' }, 1], ['silent', null, 1]])]) {
      // eslint-disable-next-line no-await-in-loop
      await t.test(`${command}, ${end}`, async (t2) => {
        const dialogs = [];
        const h = createStartHarness(t2, { overrides: { dialog: { showMessageBox: async () => { dialogs.push(1); return { response: 0 }; } } } });
        const answer = h.start(HELD);
        await h.write({ ...READY });
        const call = command === 'quit' ? null : h[command]();
        const quit = command === 'quit' ? h.service.handleQuitDuringRecording({ state: 'starting' }) : null;
        await h.wait(5000);
        assert.equal(h.log.includes('stdin 1: begin_capture'), false);
        if (result) await h.write(result);
        await h.close(exitCode);
        await quit;
        if (call) assert.deepEqual(call.value, { success: true, cancelled: true });
        assert.equal(answer.value.code, code);
        assert.equal(answer.value.cancelled, true);
        assert.equal(h.log.includes('app.quit'), command === 'quit');
        assert.deepEqual([dialogs, h.meetings, h.notifications], [[], [], []]);
        assert.equal(h.spawned.length, 1);
      });
    }
  }
});

test('a microphone that sends nothing during the countdown is told with the start', async (t) => {
  const h = createStartHarness(t);
  h.start(HELD);
  await h.write({ ...READY });
  await h.write({ type: 'warning', code: 'MIC_NO_DATA', message: 'No microphone audio.' });
  assert.deepEqual(h.notifications, []);
  await h.wait(3000);
  await h.write(STARTED);
  assert.deepEqual(h.notifications.map((copy) => copy.title), ['AvaNevis lost the microphone']);
  assert.deepEqual(h.payloads('recording-warning').map((warning) => Boolean(warning.alert)), [false, true]);
});
