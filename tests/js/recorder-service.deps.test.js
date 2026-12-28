'use strict';

/**
 * Regression coverage for Phase 3c recorder-service DI wiring.
 *
 * Successful stop builds `{ existsSync, getRecordingsDir }` before calling
 * parseRecordingStopResult. A missing getRecordingsDir binding is a
 * ReferenceError that Phase 0 source-scans cannot see.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const { makeTempDir } = require('./temp-dir');
const { createRecorderService } = require('../../src/main/recorder-service');
const { getRecorderModule } = require('../../src/main-process-helpers');

function resolveTestRecorderModule(platform = process.platform) {
  return getRecorderModule(platform);
}

function createMinimalDeps(overrides = {}) {
  const userData = makeTempDir('avanevis-recorder-deps-');
  const recordingsDir = path.join(userData, 'recordings');
  fs.mkdirSync(recordingsDir);
  return {
    deps: {
      app: { getPath: () => userData, quit() {} },
      path,
      fs,
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      powerSaveBlocker: { start: () => 1, stop() {} },
      pythonConfig: { pythonExe: 'python', backendPath: recordingsDir, ffmpegPath: 'ffmpeg' },
      spawnTrackedPython() {
        throw new Error('spawnTrackedPython should not run in this unit test');
      },
      sendToRenderer() {},
      assertTrustedRendererSender() {},
      getMainWindow: () => null,
      setIsQuitting() {},
      getAllowImmediateQuit: () => false,
      setAllowImmediateQuit() {},
      getQuitWorkflowPromise: () => null,
      setQuitWorkflowPromise() {},
      validateSelectedDevices: async () => ({ ok: true }),
      checkDiskSpace: async () => ({ ok: true }),
      checkAudioOutputSupport: async () => ({ ok: true }),
      getMacOSPermissionStatus: async () => ({ ok: true }),
      addMeetingToHistory: async () => ({}),
      formatDurationForTranscript: () => '0:00',
      getRecordingsDir: () => recordingsDir,
      resolveRecorderModule: resolveTestRecorderModule,
      ...overrides,
    },
    recordingsDir,
  };
}

test('createRecorderService requires getRecordingsDir', () => {
  const { deps } = createMinimalDeps();
  delete deps.getRecordingsDir;
  assert.throws(() => createRecorderService(deps), /getRecordingsDir/);
});

test('recorder publishes starting/recording/stopping/idle lifecycle and returns startedAt', async () => {
  const { EventEmitter } = require('node:events');
  const captureStates = [];
  const { deps } = createMinimalDeps({
    onCaptureStateChanged: (state) => captureStates.push(state),
    isQuitCommitted: () => false,
  });

  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write() {} };
  proc.killed = false;
  proc.pid = 4242;
  proc.kill = () => { proc.killed = true; };
  deps.spawnTrackedPython = () => proc;

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const startPromise = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(captureStates[0].state, 'starting');
  assert.equal(typeof captureStates[0].sessionId, 'number');

  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  const startResult = await startPromise;
  assert.equal(startResult.success, true);
  assert.equal(Number.isFinite(startResult.startedAt), true);
  assert.equal(captureStates.at(-1).state, 'recording');
  assert.equal(captureStates.at(-1).startedAt, startResult.startedAt);

  const hydrated = await handlers['get-recording-state']({ sender: {} });
  assert.equal(hydrated.state, 'recording');
  assert.equal(hydrated.startedAt, startResult.startedAt);

  const stopPromise = handlers['stop-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(captureStates.at(-1).state, 'stopping');

  const audioPath = path.join(deps.getRecordingsDir(), 'lifecycle.wav');
  fs.writeFileSync(audioPath, 'x');
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    audioPath,
    duration: 1,
  })}\n`));
  proc.emit('close', 0);
  await stopPromise;
  assert.equal(captureStates.at(-1).state, 'idle');
  assert.equal(captureStates.at(-1).sessionId, null);
});

test('stale process close cannot publish idle over a newer recording session', async () => {
  const { EventEmitter } = require('node:events');
  const captureStates = [];
  const { deps } = createMinimalDeps({
    onCaptureStateChanged: (state) => captureStates.push(state),
    isQuitCommitted: () => false,
  });

  function makeProc() {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = { write() {} };
    proc.killed = false;
    proc.pid = Math.floor(Math.random() * 100000) + 1;
    proc.kill = () => { proc.killed = true; };
    return proc;
  }

  const firstProc = makeProc();
  const secondProc = makeProc();
  let spawnCount = 0;
  deps.spawnTrackedPython = () => {
    spawnCount += 1;
    return spawnCount === 1 ? firstProc : secondProc;
  };

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  // Start first session then force-clear runtime without going idle through stop,
  // simulating a replacement start after the first child is abandoned.
  const firstStart = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  firstProc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  await firstStart;

  // Simulate busy check bypass by clearing process pointer is not allowed;
  // instead stop the first session to idle, then start second, then emit stale close.
  const stopFirst = handlers['stop-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  const audioPath = path.join(deps.getRecordingsDir(), 'first.wav');
  fs.writeFileSync(audioPath, 'x');
  firstProc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    audioPath,
    duration: 1,
  })}\n`));
  firstProc.emit('close', 0);
  await stopFirst;

  const secondStart = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  secondProc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  const secondResult = await secondStart;
  assert.equal(secondResult.success, true);
  const statesBeforeStale = captureStates.length;

  // Stale close from the first process must not clear the second session.
  firstProc.emit('close', 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(captureStates.length, statesBeforeStale);
  assert.equal(service.getCaptureState().state, 'recording');
  assert.equal(service.getCaptureState().sessionId, secondResult.sessionId);

  const stopSecond = handlers['stop-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  const secondAudio = path.join(deps.getRecordingsDir(), 'second.wav');
  fs.writeFileSync(secondAudio, 'x');
  secondProc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    audioPath: secondAudio,
    duration: 1,
  })}\n`));
  secondProc.emit('close', 0);
  await stopSecond;
  assert.equal(service.getCaptureState().state, 'idle');
});

test('late recording_started from a timed-out startup cannot overwrite a newer session', async () => {
  const { EventEmitter } = require('node:events');
  const captureStates = [];
  const { deps } = createMinimalDeps({
    onCaptureStateChanged: (state) => captureStates.push(state),
    isQuitCommitted: () => false,
  });

  function makeProc() {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = { write() {} };
    proc.killed = false;
    proc.pid = Math.floor(Math.random() * 100000) + 1;
    proc.kill = () => { proc.killed = true; };
    return proc;
  }

  const firstProc = makeProc();
  const secondProc = makeProc();
  let spawnCount = 0;
  deps.spawnTrackedPython = () => {
    spawnCount += 1;
    return spawnCount === 1 ? firstProc : secondProc;
  };

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const firstStart = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));

  // Force-settle the first attempt as a startup failure (timeout path).
  firstProc.kill();
  firstProc.emit('close', 1);
  const firstResult = await firstStart;
  assert.equal(firstResult.success, false);
  assert.equal(service.getCaptureState().state, 'idle');

  const secondStart = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  secondProc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  const secondResult = await secondStart;
  assert.equal(secondResult.success, true);
  const secondSessionId = secondResult.sessionId;
  const statesBeforeStale = captureStates.length;

  // Late stdout from the abandoned first child must not republish its session.
  firstProc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(captureStates.length, statesBeforeStale);
  assert.equal(service.getCaptureState().state, 'recording');
  assert.equal(service.getCaptureState().sessionId, secondSessionId);

  const stopSecond = handlers['stop-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  const secondAudio = path.join(deps.getRecordingsDir(), 'stale-stdout.wav');
  fs.writeFileSync(secondAudio, 'x');
  secondProc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    audioPath: secondAudio,
    duration: 1,
  })}\n`));
  secondProc.emit('close', 0);
  await stopSecond;
});

test('cancel-recording publishes cancelling and returns cancelled without audio', async () => {
  const { EventEmitter } = require('node:events');
  const captureStates = [];
  const { deps } = createMinimalDeps({
    onCaptureStateChanged: (state) => captureStates.push(state),
    isQuitCommitted: () => false,
  });

  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const stdinWrites = [];
  proc.stdin = {
    write(chunk) {
      stdinWrites.push(String(chunk));
    },
  };
  proc.killed = false;
  proc.pid = 4242;
  proc.kill = () => { proc.killed = true; };
  deps.spawnTrackedPython = () => proc;

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const startPromise = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  await startPromise;

  const cancelPromise = handlers['cancel-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(captureStates.at(-1).state, 'cancelling');
  assert.deepEqual(stdinWrites, ['cancel\n']);

  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    cancelled: true,
  })}\n`));
  proc.emit('close', 0);
  const cancelResult = await cancelPromise;
  assert.deepEqual(cancelResult, { success: true, cancelled: true });
  assert.equal(captureStates.at(-1).state, 'idle');
});

test('cancel-recording rejects a stale session id without cancelling the live recorder', async () => {
  const { EventEmitter } = require('node:events');
  const stdinWrites = [];
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write(chunk) { stdinWrites.push(String(chunk)); } };
  proc.killed = false;
  proc.pid = 4248;
  proc.kill = () => { proc.killed = true; };

  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
    spawnTrackedPython: () => proc,
  });
  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  const startPromise = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event', event: 'recording_started', message: 'Recording started!',
  })}\n`));
  const startResult = await startPromise;

  await assert.rejects(
    () => handlers['cancel-recording'](
      { sender: {} },
      { sessionId: startResult.sessionId + 1 },
    ),
    (error) => error && error.code === 'RECORDING_SESSION_MISMATCH',
  );
  assert.deepEqual(stdinWrites, []);
  assert.equal(service.getCaptureState().state, 'recording');

  const cancelPromise = handlers['cancel-recording'](
    { sender: {} },
    { sessionId: startResult.sessionId },
  );
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({ success: true, cancelled: true })}\n`));
  proc.emit('close', 0);
  await cancelPromise;
  assert.deepEqual(stdinWrites, ['cancel\n']);
});

test('cancel timeout retires the attempt so a second cancel can force-kill again', async () => {
  const { EventEmitter } = require('node:events');
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write() {} };
  proc.killed = false;
  proc.pid = 4249;
  proc.kill = () => { proc.killed = true; };
  let terminateCalls = 0;

  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
    spawnTrackedPython: () => proc,
    getRecordingStopTimeoutMs: () => 10,
    recordingCancelSettleGraceMs: 10,
    terminateProcessBestEffort: async () => { terminateCalls += 1; },
  });
  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  const startPromise = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event', event: 'recording_started', message: 'Recording started!',
  })}\n`));
  const startResult = await startPromise;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await assert.rejects(
      () => handlers['cancel-recording'](
        { sender: {} },
        { sessionId: startResult.sessionId },
      ),
      (error) => error && error.code === 'RECORDING_CANCEL_TIMEOUT',
    );
    assert.equal(terminateCalls, attempt);
    assert.equal(service.getCaptureState().state, 'cancelling');
  }

  proc.emit('close', 1);
  await new Promise((resolve) => setImmediate(resolve));
  service.clearRecordingRuntimeState('test teardown');
});

test('cancel-recording rejects when stop is already in progress', async () => {
  const { EventEmitter } = require('node:events');
  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
  });

  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write() {} };
  proc.killed = false;
  proc.pid = 4243;
  proc.kill = () => { proc.killed = true; };
  deps.spawnTrackedPython = () => proc;

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const startPromise = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  await startPromise;

  const stopPromise = handlers['stop-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(
    () => handlers['cancel-recording']({ sender: {} }),
    (error) => error && error.code === 'RECORDING_STOP_IN_PROGRESS',
  );

  const audioPath = path.join(deps.getRecordingsDir(), 'cancel-after-stop.wav');
  fs.writeFileSync(audioPath, 'x');
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    audioPath,
    duration: 1,
  })}\n`));
  proc.emit('close', 0);
  await stopPromise;
});

test('cancel-recording rejects structured failure payloads instead of claiming discard', async () => {
  const { EventEmitter } = require('node:events');
  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
  });

  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write() {} };
  proc.killed = false;
  proc.pid = 4244;
  proc.kill = () => { proc.killed = true; };
  deps.spawnTrackedPython = () => proc;

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const startPromise = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  await startPromise;

  const cancelPromise = handlers['cancel-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: false,
    code: 'RECORDING_CANCEL_FAILED',
    message: 'Cancel failed',
  })}\n`));
  proc.emit('close', 1);
  await assert.rejects(
    () => cancelPromise,
    // The page shows this message as it is.
    (error) => error && error.code === 'RECORDING_CANCEL_FAILED' && error.message === 'Cancel failed',
  );
});

test('cancel while awaiting maintenance admission aborts start before spawn', async () => {
  const { createRecordingsMaintenanceGate } = require('../../src/main/recordings-maintenance-gate');
  let spawnCount = 0;
  const gate = createRecordingsMaintenanceGate();
  assert.equal((await gate.acquire('scan')).ok, true);

  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
    recordingsMaintenanceGate: gate,
    spawnTrackedPython() {
      spawnCount += 1;
      throw new Error('spawn must not run after discard during admission');
    },
  });

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const startPromise = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.getCaptureState().state, 'idle');

  const cancelResult = await handlers['cancel-recording']({ sender: {} });
  assert.deepEqual(cancelResult, { success: true, cancelled: true });

  gate.release('scan');
  const startResult = await startPromise;
  assert.equal(startResult.cancelled, true);
  assert.equal(startResult.code, 'RECORDING_CANCELLED');
  assert.equal(spawnCount, 0);
  assert.equal(service.getCaptureState().state, 'idle');
});

test('cancel Start A then Start B before gate release only admits the newer start', async () => {
  const { EventEmitter } = require('node:events');
  const { createRecordingsMaintenanceGate } = require('../../src/main/recordings-maintenance-gate');
  let spawnCount = 0;
  const gate = createRecordingsMaintenanceGate({ scanWaitMs: 5000 });
  assert.equal((await gate.acquire('scan')).ok, true);

  const procB = new EventEmitter();
  procB.stdout = new EventEmitter();
  procB.stderr = new EventEmitter();
  procB.stdin = { write() {} };
  procB.killed = false;
  procB.pid = 5150;
  procB.kill = () => { procB.killed = true; };

  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
    recordingsMaintenanceGate: gate,
    spawnTrackedPython() {
      spawnCount += 1;
      return procB;
    },
  });

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const startA = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));

  const cancelResult = await handlers['cancel-recording']({ sender: {} });
  assert.deepEqual(cancelResult, { success: true, cancelled: true });

  // Start B begins after cancel and clears renderer-style "fresh start" semantics,
  // but must not clear Start A's cancel ownership (generation snapshot).
  const startB = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));

  gate.release('scan');

  const [resultA, resultB] = await Promise.all([startA, (async () => {
    // Allow admission scheduling, then finish Start B startup.
    for (let i = 0; i < 20 && spawnCount === 0; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (spawnCount > 0) {
      procB.stdout.emit('data', Buffer.from(`${JSON.stringify({
        type: 'event',
        event: 'recording_started',
        message: 'Recording started!',
      })}\n`));
    }
    return startB;
  })()]);

  assert.equal(resultA.cancelled, true);
  assert.equal(resultA.code, 'RECORDING_CANCELLED');
  assert.equal(resultB.success, true);
  assert.equal(spawnCount, 1);
  assert.equal(service.getCaptureState().state, 'recording');

  // Tear down the live session so heartbeat/disk monitors do not keep the test alive.
  const cancelLive = handlers['cancel-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  procB.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    cancelled: true,
  })}\n`));
  procB.emit('close', 0);
  await cancelLive;
  assert.equal(service.getCaptureState().state, 'idle');
});

test('cancel-recording rejects missing cancelled JSON', async () => {
  const { EventEmitter } = require('node:events');
  // createRecorderService closes over spawnTrackedPython at construction time.
  let activeProc = null;
  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
    spawnTrackedPython() {
      if (!activeProc) {
        throw new Error('spawnTrackedPython called without an active proc');
      }
      return activeProc;
    },
  });

  function makeProc() {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = { write() {} };
    proc.killed = false;
    proc.pid = Math.floor(Math.random() * 100000) + 1;
    proc.kill = () => { proc.killed = true; };
    return proc;
  }

  async function startOnce(handlers, proc) {
    activeProc = proc;
    const startPromise = handlers['start-recording'](
      { sender: {} },
      { micId: 0, loopbackId: 1, isFirstRecording: false },
    );
    await new Promise((resolve) => setImmediate(resolve));
    proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
      type: 'event',
      event: 'recording_started',
      message: 'Recording started!',
    })}\n`));
    const startResult = await startPromise;
    assert.equal(startResult.success, true, startResult.message || startResult.code);
  }

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const missingProc = makeProc();
  await startOnce(handlers, missingProc);
  const missingCancel = handlers['cancel-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  missingProc.emit('close', 1);
  await assert.rejects(
    () => missingCancel,
    (error) => error && /did not return a cancelled result/i.test(error.message),
  );
});

test('cancel-recording rejects when stdin write fails and child exits without cancelled JSON', async () => {
  const { EventEmitter } = require('node:events');
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = {
    write() {
      throw new Error('stdin closed');
    },
  };
  proc.killed = false;
  proc.pid = 4246;
  proc.kill = () => { proc.killed = true; };

  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
    spawnTrackedPython: () => proc,
    terminateProcessBestEffort: async (current) => {
      current.emit('close', 1);
    },
  });

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const startPromise = handlers['start-recording'](
    { sender: {} },
    { micId: 0, loopbackId: 1, isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  await startPromise;

  await assert.rejects(
    () => handlers['cancel-recording']({ sender: {} }),
    (error) => error
      && error.code === 'RECORDING_CANCEL_FAILED'
      && /did not return a cancelled result/i.test(error.message),
  );
});

async function withProcessPlatform(platform, fn) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: platform });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
}

/**
 * Drive one full start/stop cycle and return the spawned argv.
 * `startOptions` is passed to `start-recording` verbatim so tests can omit
 * `captureMode` to characterize a legacy caller.
 */
async function captureStartArgv(startOptions, { stopFileName = 'argv-probe.wav', ffmpegPath = null } = {}) {
  const { EventEmitter } = require('node:events');
  const spawned = [];
  const spawnedOptions = [];
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write() {} };
  proc.killed = false;
  proc.pid = 9101;
  proc.kill = () => { proc.killed = true; };

  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
    spawnTrackedPython(args, options) {
      spawned.push(args);
      spawnedOptions.push(options);
      return proc;
    },
  });
  if (ffmpegPath) {
    deps.pythonConfig = { ...deps.pythonConfig, ffmpegPath };
  }

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const startPromise = handlers['start-recording']({ sender: {} }, startOptions);
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  const result = await startPromise;

  if (result.success) {
    const stopPromise = handlers['stop-recording']({ sender: {} });
    await new Promise((resolve) => setImmediate(resolve));
    const audioPath = path.join(deps.getRecordingsDir(), stopFileName);
    fs.writeFileSync(audioPath, 'x');
    proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
      success: true,
      audioPath,
      duration: 1,
    })}\n`));
    proc.emit('close', 0);
    await stopPromise;
  }

  return { result, spawned, spawnedOptions, handlers, deps };
}

test('start-recording passes the resolved ffmpeg path to the recorder child', async () => {
  const ffmpegPath = '/opt/AvaNevis/ffmpeg/ffmpeg';
  const { result, spawnedOptions, deps } = await captureStartArgv({
    micId: 0,
    loopbackId: 2,
    captureMode: 'mic-and-desktop',
    isFirstRecording: false,
  }, { stopFileName: 'ffmpeg-env.wav', ffmpegPath });

  assert.equal(result.success, true);
  assert.equal(spawnedOptions.length, 1);
  assert.equal(spawnedOptions[0].cwd, deps.pythonConfig.backendPath);
  assert.equal(spawnedOptions[0].env.AVANEVIS_FFMPEG, ffmpegPath);
});

test('mic-only argv keeps the mic id and replaces the unrequested loopback id', async () => {
  await withProcessPlatform('win32', async () => {
    const { result, spawned } = await captureStartArgv({
      micId: 4,
      loopbackId: 7,
      captureMode: 'mic-only',
      isFirstRecording: false,
    }, { stopFileName: 'mic-only.wav' });

    assert.equal(result.success, true);
    const args = spawned[0];
    assert.equal(args[args.indexOf('--capture-mode') + 1], 'mic-only');
    assert.equal(args[args.indexOf('--mic') + 1], '4');
    // The unrequested desktop id must never reach the recorder child, and the
    // placeholder must parse as an int for argparse on Windows/macOS.
    assert.equal(args[args.indexOf('--loopback') + 1], '-1');
  });
});

test('desktop-only argv keeps the loopback id and replaces the unrequested mic id', async () => {
  await withProcessPlatform('win32', async () => {
    const { result, spawned } = await captureStartArgv({
      micId: 5,
      loopbackId: 9,
      captureMode: 'desktop-only',
      isFirstRecording: false,
    }, { stopFileName: 'desktop-only.wav' });

    assert.equal(result.success, true);
    const args = spawned[0];
    assert.equal(args[args.indexOf('--capture-mode') + 1], 'desktop-only');
    assert.equal(args[args.indexOf('--loopback') + 1], '9');
    assert.equal(args[args.indexOf('--mic') + 1], '-1');
  });
});

test('single-source argv placeholders stay opaque on linux', async () => {
  await withProcessPlatform('linux', async () => {
    const { result, spawned } = await captureStartArgv({
      micId: 'pulse-source:alsa_input.usb-mic',
      loopbackId: 'pulse-monitor:alsa_output.pci.monitor',
      captureMode: 'desktop-only',
      isFirstRecording: false,
    }, { stopFileName: 'linux-desktop-only.wav' });

    assert.equal(result.success, true);
    const args = spawned[0];
    assert.equal(args[args.indexOf('--loopback') + 1], 'pulse-monitor:alsa_output.pci.monitor');
    // Linux ids are opaque strings, so the placeholder must be the Pulse
    // "off" sentinel rather than a numeric -1 the recorder would try to parse.
    assert.equal(args[args.indexOf('--mic') + 1], 'none');
  });
});

test('start-recording rejects a missing requested device selection before spawning', async () => {
  const cases = [
    { options: { micId: '', loopbackId: 2, captureMode: 'mic-only' }, code: 'MISSING_MICROPHONE_SELECTION' },
    { options: { micId: 0, loopbackId: '', captureMode: 'desktop-only' }, code: 'MISSING_DESKTOP_SELECTION' },
  ];

  for (const { options, code } of cases) {
    let spawnCount = 0;
    const { deps } = createMinimalDeps({
      isQuitCommitted: () => false,
      spawnTrackedPython() {
        spawnCount += 1;
        throw new Error('recorder should not be spawned without a requested device');
      },
    });
    const service = createRecorderService(deps);
    const handlers = {};
    service.registerIpc({
      handle(channel, handler) {
        handlers[channel] = handler;
      },
    });

    const result = await handlers['start-recording'](
      { sender: {} },
      { ...options, isFirstRecording: false },
    );

    assert.equal(result.success, false, `${code}: expected failure`);
    assert.equal(result.code, code);
    assert.equal(spawnCount, 0);
  }
});

test('an unrequested empty device selection still starts', async () => {
  // desktop-only on a machine with no input devices at all: micSelect is empty,
  // and that must not reach argparse as an empty --mic value.
  await withProcessPlatform('win32', async () => {
    const { result, spawned } = await captureStartArgv({
      micId: '',
      loopbackId: 2,
      captureMode: 'desktop-only',
      isFirstRecording: false,
    }, { stopFileName: 'no-mic-hardware.wav' });

    assert.equal(result.success, true);
    assert.equal(spawned[0][spawned[0].indexOf('--mic') + 1], '-1');
  });
});

test('capture state exposes the active capture mode for a hydrated renderer', async () => {
  const { handlers } = await captureStartArgv({
    micId: 5,
    loopbackId: 9,
    captureMode: 'desktop-only',
    isFirstRecording: false,
  }, { stopFileName: 'capture-mode-state.wav' });

  // Back to idle after the stop cycle: the mode resets to the default.
  const idleState = await handlers['get-recording-state']({ sender: {} });
  assert.equal(idleState.state, 'idle');
  assert.equal(idleState.captureMode, 'mic-and-desktop');
});

test('capture state reports a single-source mode while recording', async () => {
  const { EventEmitter } = require('node:events');
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write() {} };
  proc.killed = false;
  proc.pid = 9102;
  proc.kill = () => { proc.killed = true; };

  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
    spawnTrackedPython() { return proc; },
  });
  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const startPromise = handlers['start-recording'](
    { sender: {} },
    { micId: 5, loopbackId: 9, captureMode: 'desktop-only', isFirstRecording: false },
  );
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  await startPromise;

  const state = await handlers['get-recording-state']({ sender: {} });
  assert.equal(state.state, 'recording');
  assert.equal(state.captureMode, 'desktop-only');

  // Always drain the recording: a live session keeps heartbeat timers and the
  // power-save blocker alive and would stall the test runner.
  const stopPromise = handlers['stop-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  const audioPath = path.join(deps.getRecordingsDir(), 'capture-mode-live.wav');
  fs.writeFileSync(audioPath, 'x');
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    audioPath,
    duration: 1,
  })}\n`));
  proc.emit('close', 0);
  await stopPromise;
});

test('start-recording passes opaque Pulse IDs and explicit capture mode on argv unchanged', async () => {
  const { EventEmitter } = require('node:events');
  const spawned = [];
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write() {} };
  proc.killed = false;
  proc.pid = 9001;
  proc.kill = () => { proc.killed = true; };

  const { deps } = createMinimalDeps({
    isQuitCommitted: () => false,
    spawnTrackedPython(args) {
      spawned.push(args);
      return proc;
    },
  });

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  const startPromise = handlers['start-recording'](
    { sender: {} },
    {
      micId: 'pulse-source:alsa_input.usb-mic',
      loopbackId: 'pulse-monitor:alsa_output.pci.monitor',
      captureMode: 'mic-and-desktop',
      isFirstRecording: false,
    },
  );
  await new Promise((resolve) => setImmediate(resolve));
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  const result = await startPromise;
  assert.equal(result.success, true);

  const stopPromise = handlers['stop-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  const audioPath = path.join(deps.getRecordingsDir(), 'pulse-ids.wav');
  fs.writeFileSync(audioPath, 'x');
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    audioPath,
    duration: 1,
  })}\n`));
  proc.emit('close', 0);
  await stopPromise;

  assert.equal(spawned.length, 1);
  const args = spawned[0];
  assert.equal(args[args.indexOf('--mic') + 1], 'pulse-source:alsa_input.usb-mic');
  assert.equal(args[args.indexOf('--loopback') + 1], 'pulse-monitor:alsa_output.pci.monitor');
  assert.equal(args[args.indexOf('--capture-mode') + 1], 'mic-and-desktop');
});

/** Build a preflight-only service with recording call spies. */
function createPreflightHarness({ permissionCheck } = {}) {
  const deviceOptions = [];
  const permissionCalls = [];
  const { deps } = createMinimalDeps({
    validateSelectedDevices: async (options) => {
      deviceOptions.push(options);
      return { valid: true, errors: [], warnings: [] };
    },
    checkDiskSpace: async () => ({ success: true, warning: null }),
    checkAudioOutputSupport: async () => ({ supported: true, warning: null }),
    getMacOSPermissionStatus: async (micId, options) => {
      permissionCalls.push({ micId, options });
      return permissionCheck || { microphone: { granted: true } };
    },
  });
  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });
  return { handlers, deviceOptions, permissionCalls };
}

const MIC = { id: '3', name: 'USB Mic', hostApi: 'Core Audio' };

test('desktop-only preflight skips only the microphone probe, not desktop diagnostics', async () => {
  const { handlers, deviceOptions, permissionCalls } = createPreflightHarness();

  await withProcessPlatform('darwin', async () => {
    const result = await handlers['run-recording-preflight'](
      { sender: {} },
      { micId: 3, micDevice: MIC, loopbackId: -1, captureMode: 'desktop-only' },
    );
    assert.equal(result.canStart, true);
  });

  assert.deepEqual(deviceOptions, [{
    micId: 3,
    micDevice: MIC,
    loopbackId: -1,
    loopbackDevice: undefined,
    captureMode: 'desktop-only',
  }]);
  // The probe still runs (desktop-audio backend + Screen Recording stay
  // diagnosed) but the microphone open-test is suppressed, and the mic id is
  // not even forwarded, so no macOS microphone prompt can appear.
  assert.equal(permissionCalls.length, 1);
  assert.equal(permissionCalls[0].micId, null);
  assert.deepEqual(permissionCalls[0].options, { skipMicrophoneCheck: true, micDevice: MIC });
});

test('mic-and-desktop and mic-only preflight still open-test the microphone', async () => {
  for (const captureMode of ['mic-and-desktop', 'mic-only']) {
    const { handlers, permissionCalls } = createPreflightHarness();
    await withProcessPlatform('darwin', async () => {
      await handlers['run-recording-preflight'](
        { sender: {} },
        { micId: 3, micDevice: MIC, loopbackId: -1, captureMode },
      );
    });
    assert.equal(permissionCalls.length, 1, captureMode);
    assert.equal(permissionCalls[0].micId, 3, captureMode);
    assert.deepEqual(permissionCalls[0].options, { skipMicrophoneCheck: false, micDevice: MIC }, captureMode);
  }
});

test('mic-only preflight is not blocked by an absent desktop audio backend', async () => {
  const { handlers } = createPreflightHarness({
    permissionCheck: {
      microphone: { granted: true },
      // macOS 12 / missing-or-unsigned helper: both desktop signals fail.
      screen_recording: { granted: false, error: 'denied' },
      desktop_audio: { available: false, error: 'no backend' },
    },
  });

  await withProcessPlatform('darwin', async () => {
    const micOnly = await handlers['run-recording-preflight'](
      { sender: {} },
      { micId: 3, loopbackId: -1, captureMode: 'mic-only' },
    );
    assert.equal(micOnly.canStart, true);
    assert.deepEqual(micOnly.errors, []);

    // The same environment must still block a recording that wants desktop audio.
    const dual = await handlers['run-recording-preflight'](
      { sender: {} },
      { micId: 3, loopbackId: -1, captureMode: 'mic-and-desktop' },
    );
    assert.equal(dual.canStart, false);
    assert.equal(dual.errors.length, 2);
  });
});

