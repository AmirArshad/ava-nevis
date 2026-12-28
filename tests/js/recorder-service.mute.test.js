'use strict';

/**
 * Behavioral tests for live recording source mute IPC (`set-recording-source-mute`)
 * and `source_mute_changed` / degraded desktop reconciliation in recorder-service.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./temp-dir');
const { createRecorderService } = require('../../src/main/recorder-service');
const { getRecorderModule } = require('../../src/main-process-helpers');

function createHarness(overrides = {}) {
  const userData = makeTempDir('avanevis-recorder-mute-');
  const recordingsDir = path.join(userData, 'recordings');
  fs.mkdirSync(recordingsDir);
  const sentToRenderer = [];
  const captureStates = [];
  const stdinWrites = [];
  let trustedChecks = 0;

  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const stdin = new EventEmitter();
  stdin.destroyed = false;
  stdin.writableEnded = false;
  stdin.write = (chunk) => {
    stdinWrites.push(String(chunk));
  };
  proc.stdin = stdin;
  proc.killed = false;
  proc.pid = 7777;
  proc.kill = () => { proc.killed = true; };

  const deps = {
    app: { getPath: () => userData, quit() {} },
    path,
    fs,
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    powerSaveBlocker: { start: () => 1, stop() {} },
    pythonConfig: { pythonExe: 'python', backendPath: recordingsDir, ffmpegPath: 'ffmpeg' },
    spawnTrackedPython: () => proc,
    sendToRenderer: (channel, payload) => sentToRenderer.push({ channel, payload }),
    assertTrustedRendererSender: () => { trustedChecks += 1; },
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
    resolveRecorderModule: (platform) => getRecorderModule(platform),
    onCaptureStateChanged: (state) => captureStates.push(state),
    ...overrides,
  };

  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });

  async function startSession(captureMode = 'mic-and-desktop', startedEventExtra = {}) {
    const startPromise = handlers['start-recording'](
      { sender: {} },
      {
        micId: process.platform === 'linux' ? 'pulse-source:mic0' : 0,
        loopbackId: process.platform === 'linux' ? 'pulse-monitor:sink0.monitor' : 1,
        captureMode,
        isFirstRecording: false,
      },
    );
    proc.stdout.emit(
      'data',
      Buffer.from(`${JSON.stringify({
        type: 'event',
        event: 'recording_started',
        message: 'Recording started!',
        ...startedEventExtra,
      })}\n`),
    );
    return startPromise;
  }

  return {
    service,
    handlers,
    proc,
    sentToRenderer,
    captureStates,
    stdinWrites,
    startSession,
    getTrustedChecks: () => trustedChecks,
    cleanup: () => {
      service.clearRecordingRuntimeState('test cleanup');
      fs.rmSync(recordingsDir, { recursive: true, force: true });
    },
  };
}

test('set-recording-source-mute validates active state, sessionId, payload, and writes exact stdin tokens', async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());

  // Idle -> RECORDING_NOT_ACTIVE
  const idleRes = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: 1, source: 'mic', muted: true },
  );
  assert.equal(idleRes.success, false);
  assert.equal(idleRes.code, 'RECORDING_NOT_ACTIVE');
  assert.equal(h.getTrustedChecks(), 1);

  const started = await h.startSession('mic-and-desktop');
  assert.equal(started.success, true);
  const sid = started.sessionId;

  // Session mismatch
  const mismatch = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: sid + 99, source: 'mic', muted: true },
  );
  assert.equal(mismatch.success, false);
  assert.equal(mismatch.code, 'RECORDING_SESSION_MISMATCH');

  // Invalid request shapes
  for (const bad of [
    { sessionId: sid, source: 'aux', muted: true },
    { sessionId: sid, source: 'mic', muted: 'yes' },
  ]) {
    const res = await h.handlers['set-recording-source-mute']({ sender: {} }, bad);
    assert.equal(res.success, false);
    assert.equal(res.code, 'INVALID_MUTE_REQUEST');
  }

  // Valid mute/unmute tokens
  const muteMic = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: sid, source: 'mic', muted: true },
  );
  assert.deepEqual(muteMic, {
    success: true,
    sessionId: sid,
    mutedSources: { mic: true, desktop: false },
  });

  const muteDesktop = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: sid, source: 'desktop', muted: true },
  );
  assert.deepEqual(muteDesktop, {
    success: true,
    sessionId: sid,
    mutedSources: { mic: true, desktop: true },
  });

  const unmuteMic = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: sid, source: 'mic', muted: false },
  );
  assert.deepEqual(unmuteMic, {
    success: true,
    sessionId: sid,
    mutedSources: { mic: false, desktop: true },
  });

  assert.deepEqual(h.stdinWrites, [
    'mute_mic\n',
    'mute_desktop\n',
    'unmute_mic\n',
  ]);
  assert.deepEqual(h.service.getCaptureState().mutedSources, {
    mic: false,
    desktop: true,
  });

  // Child stdout acknowledgement reconciles state and pushes recording-mute-state-changed
  h.proc.stdout.emit(
    'data',
    Buffer.from(
      `${JSON.stringify({
        type: 'event',
        event: 'source_mute_changed',
        source: 'desktop',
        muted: false,
        micMuted: false,
        desktopMuted: false,
        message: 'Desktop audio unmuted.',
      })}\n`,
    ),
  );
  assert.deepEqual(h.service.getCaptureState().mutedSources, {
    mic: false,
    desktop: false,
  });
  const mutePush = h.sentToRenderer.find((entry) => entry.channel === 'recording-mute-state-changed');
  assert.ok(mutePush);
  assert.deepEqual(mutePush.payload, {
    sessionId: sid,
    mutedSources: { mic: false, desktop: false },
    source: 'desktop',
    muted: false,
    desktopDegraded: false,
  });
  // Must not spam recording-progress for mute toggles.
  assert.equal(
    h.sentToRenderer.some(
      (entry) => entry.channel === 'recording-progress' && /muted/i.test(String(entry.payload)),
    ),
    false,
  );
});

test('set-recording-source-mute rejects unrequested sources in single-source capture modes', async (t) => {
  const micOnly = createHarness();
  t.after(() => micOnly.cleanup());
  const micStart = await micOnly.startSession('mic-only');
  const res1 = await micOnly.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: micStart.sessionId, source: 'desktop', muted: true },
  );
  assert.equal(res1.success, false);
  assert.equal(res1.code, 'RECORDING_SOURCE_UNAVAILABLE');
  assert.deepEqual(micOnly.stdinWrites, []);

  const deskOnly = createHarness();
  t.after(() => deskOnly.cleanup());
  const deskStart = await deskOnly.startSession('desktop-only');
  const res2 = await deskOnly.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: deskStart.sessionId, source: 'mic', muted: true },
  );
  assert.equal(res2.success, false);
  assert.equal(res2.code, 'RECORDING_SOURCE_UNAVAILABLE');
  assert.deepEqual(deskOnly.stdinWrites, []);
});

test('late desktop failure warning marks desktopDegraded and rejects desktop mute toggles', async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const started = await h.startSession('mic-and-desktop');
  const sid = started.sessionId;

  await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: sid, source: 'desktop', muted: true },
  );
  assert.equal(h.service.getCaptureState().mutedSources.desktop, true);

  // Late desktop failure arrives on stdout
  h.proc.stdout.emit(
    'data',
    Buffer.from(
      `${JSON.stringify({
        type: 'warning',
        code: 'DESKTOP_RECORDING_FAILED',
        message: 'Desktop audio capture failed. Continuing with microphone audio only.',
      })}\n`,
    ),
  );

  const state = h.service.getCaptureState();
  assert.equal(state.desktopDegraded, true);
  assert.equal(state.desktopFailed, true, 'a page that is loaded again can say so');
  assert.equal(state.mutedSources.desktop, false);

  const push = h.sentToRenderer
    .filter((entry) => entry.channel === 'recording-mute-state-changed')
    .at(-1);
  assert.ok(push);
  assert.equal(push.payload.desktopDegraded, true);
  assert.deepEqual(push.payload.mutedSources, { mic: false, desktop: false });

  // Further desktop mute requests fail with RECORDING_SOURCE_UNAVAILABLE
  const blocked = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: sid, source: 'desktop', muted: true },
  );
  assert.equal(blocked.success, false);
  assert.equal(blocked.code, 'RECORDING_SOURCE_UNAVAILABLE');

  // Mic mute still works, and a subsequent source_mute_changed reporting stale
  // desktopMuted: true stays clamped to false while desktopDegraded is true.
  const micOk = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: sid, source: 'mic', muted: true },
  );
  assert.equal(micOk.success, true);
  assert.deepEqual(micOk.mutedSources, { mic: true, desktop: false });

  h.proc.stdout.emit(
    'data',
    Buffer.from(
      `${JSON.stringify({
        type: 'event',
        event: 'source_mute_changed',
        source: 'mic',
        muted: true,
        micMuted: true,
        desktopMuted: true,
        message: 'Microphone muted.',
      })}\n`,
    ),
  );
  assert.deepEqual(h.service.getCaptureState().mutedSources, { mic: true, desktop: false });
  const clampedPush = h.sentToRenderer
    .filter((entry) => entry.channel === 'recording-mute-state-changed')
    .at(-1);
  assert.deepEqual(clampedPush.payload.mutedSources, { mic: true, desktop: false });
  assert.equal(clampedPush.payload.desktopDegraded, true);

  // Cancel resets mutedSources & desktopDegraded back to defaults on idle
  const cancelPromise = h.handlers['cancel-recording']({ sender: {} }, { sessionId: sid });
  h.proc.stdout.emit('data', Buffer.from('{"success":true,"cancelled":true}\n'));
  h.proc.emit('close', 0);
  await cancelPromise;

  assert.deepEqual(h.service.getCaptureState().mutedSources, { mic: false, desktop: false });
  assert.equal(h.service.getCaptureState().desktopDegraded, false);
  assert.equal(h.service.getCaptureState().desktopFailed, false);
});

test('startup desktopStatus unavailable returns desktopDegraded: true and blocks desktop mute', async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const started = await h.startSession('mic-and-desktop', { desktopStatus: 'unavailable' });
  assert.equal(started.success, true);
  assert.equal(started.desktopDegraded, true);
  assert.equal(h.service.getCaptureState().desktopDegraded, true);

  const blocked = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: started.sessionId, source: 'desktop', muted: true },
  );
  assert.equal(blocked.success, false);
  assert.equal(blocked.code, 'RECORDING_SOURCE_UNAVAILABLE');
});

test('DESKTOP_AUDIO_RESOURCE_EXHAUSTED degrades desktop and stdin error/writableEnded guards stay safe', async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const started = await h.startSession('mic-and-desktop');
  assert.equal(started.desktopDegraded, false);

  // stdin error listener prevents unhandled EventEmitter errors on EPIPE
  assert.doesNotThrow(() => {
    h.proc.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  });

  h.proc.stdout.emit(
    'data',
    Buffer.from(
      `${JSON.stringify({
        type: 'warning',
        code: 'DESKTOP_AUDIO_RESOURCE_EXHAUSTED',
        message: 'Desktop audio device busy (ENOSPC). Continuing with microphone only.',
      })}\n`,
    ),
  );
  assert.equal(h.service.getCaptureState().desktopDegraded, true);
  const blocked = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: started.sessionId, source: 'desktop', muted: true },
  );
  assert.equal(blocked.success, false);
  assert.equal(blocked.code, 'RECORDING_SOURCE_UNAVAILABLE');

  h.proc.stdin.writableEnded = true;
  const endedRes = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: started.sessionId, source: 'mic', muted: true },
  );
  assert.equal(endedRes.success, false);
  assert.equal(endedRes.code, 'RECORDING_NOT_ACTIVE');
});

test('set-recording-source-mute rejects self-exited child and async EPIPE write failures without flipping mute state', async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const started = await h.startSession('mic-and-desktop');
  const sid = started.sessionId;

  // Async EPIPE error via Node Writable callback must return failure and leave activeMutedSources false.
  h.proc.stdin.write = (_chunk, cb) => {
    setImmediate(() => cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
  };
  const epipeRes = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: sid, source: 'mic', muted: true },
  );
  assert.equal(epipeRes.success, false);
  assert.equal(epipeRes.code, 'RECORDING_MUTE_WRITE_FAILED');
  assert.deepEqual(h.service.getCaptureState().mutedSources, { mic: false, desktop: false });

  // Self-exited child (exitCode !== null even when proc.killed === false) must fail closed.
  h.proc.stdin.write = (chunk) => { h.stdinWrites.push(String(chunk)); };
  h.proc.exitCode = 0;
  const exitedRes = await h.handlers['set-recording-source-mute'](
    { sender: {} },
    { sessionId: sid, source: 'mic', muted: true },
  );
  assert.equal(exitedRes.success, false);
  assert.equal(exitedRes.code, 'RECORDING_NOT_ACTIVE');
});

test('out-of-order source_mute_changed acks do not flicker rapid single-source or parallel mic+desktop toggles', async (t) => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const started = await h.startSession('mic-and-desktop');
  const sid = started.sessionId;

  // Rapid single-source: mute mic then immediately unmute mic before first stdout ack arrives.
  const r1 = await h.handlers['set-recording-source-mute']({ sender: {} }, { sessionId: sid, source: 'mic', muted: true });
  const r2 = await h.handlers['set-recording-source-mute']({ sender: {} }, { sessionId: sid, source: 'mic', muted: false });
  assert.equal(r1.success, true);
  assert.equal(r2.success, true);
  assert.deepEqual(h.service.getCaptureState().mutedSources, { mic: false, desktop: false });

  const beforeStaleCount = h.sentToRenderer.filter((e) => e.channel === 'recording-mute-state-changed').length;
  // First stale ack (micMuted: true) must NOT overwrite active mic=false or push a flicker event.
  h.proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'source_mute_changed',
    source: 'mic',
    muted: true,
    micMuted: true,
    desktopMuted: false,
  })}\n`));
  assert.deepEqual(h.service.getCaptureState().mutedSources, { mic: false, desktop: false });
  assert.equal(h.sentToRenderer.filter((e) => e.channel === 'recording-mute-state-changed').length, beforeStaleCount);

  // Second ack (micMuted: false) reconciles cleanly and emits once.
  h.proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'source_mute_changed',
    source: 'mic',
    muted: false,
    micMuted: false,
    desktopMuted: false,
  })}\n`));
  assert.deepEqual(h.service.getCaptureState().mutedSources, { mic: false, desktop: false });
  assert.equal(h.sentToRenderer.filter((e) => e.channel === 'recording-mute-state-changed').length, beforeStaleCount + 1);

  // Parallel mic + desktop toggles: first ack for mic carries desktopMuted: false and must NOT clobber pending desktop=true.
  await h.handlers['set-recording-source-mute']({ sender: {} }, { sessionId: sid, source: 'mic', muted: true });
  await h.handlers['set-recording-source-mute']({ sender: {} }, { sessionId: sid, source: 'desktop', muted: true });
  assert.deepEqual(h.service.getCaptureState().mutedSources, { mic: true, desktop: true });

  h.proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'source_mute_changed',
    source: 'mic',
    muted: true,
    micMuted: true,
    desktopMuted: false,
  })}\n`));
  assert.deepEqual(h.service.getCaptureState().mutedSources, { mic: true, desktop: true });
  const latestPush = h.sentToRenderer.filter((e) => e.channel === 'recording-mute-state-changed').at(-1);
  assert.deepEqual(latestPush.payload.mutedSources, { mic: true, desktop: true });
});
