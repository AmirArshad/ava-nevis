'use strict';

/**
 * Pins every way start-recording can end before a recording runs: what the renderer gets, what
 * is left in the state object, what is cleared and whether the recorder is killed.
 */

const assert = require('node:assert/strict');
const os = require('node:os');
const test = require('node:test');
const { createRecordingsMaintenanceGate } = require('../../src/main/recordings-maintenance-gate');
const {
  EVENT, IDLE, STARTING, createStartHarness, flush,
} = require('./recorder-start-harness');

const FRENCH = { engine: 'parakeet', language: 'fr' };
const SPAWNED = ['state starting 1', 'mkdir recordings', 'power on prevent-display-sleep', 'spawn 1'];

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

test('known fault: a quit confirmed while a start waits for the gate does not stop the start', async (t) => {
  // A fix reads the quit flag again after the wait and changes this test on purpose.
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
  assert.deepEqual(h.log, SPAWNED);
  assert.equal(gate.getOwner(), 'idle');
  assert.equal(answer.settled, false);
});
