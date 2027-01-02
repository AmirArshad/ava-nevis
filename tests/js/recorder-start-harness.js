'use strict';

/**
 * Runs the real recorder service for the start-recording pins: a fake recorder process whose
 * stdout and stderr are real streams, a fixed platform, fake timers, and one log that keeps
 * every publish, send, spawn, kill and answer in order.
 */

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

// The state object is private to the service, so take it where the service hands it to a job.
let capturedState = null;
const stopCancel = require('../../src/main/recorder/stop-cancel');
const { createStopCancel } = stopCancel;
stopCancel.createStopCancel = (context) => {
  capturedState = context.recorderState;
  return createStopCancel(context);
};
const { createRecorderService } = require('../../src/main/recorder-service');

const NOW = 1_700_000_000_000;
const READY = { type: 'event', event: 'recording_started', message: 'Recording started!' };
const ARCH = { linux: 'x64', win32: 'x64', darwin: 'arm64' };
const EVENT = { sender: {} };

/** Every field the start handler can leave behind, when nothing is recording. */
const IDLE = Object.freeze({
  process: null,
  session: null,
  startedAt: null,
  powerSaveId: null,
  heartbeat: false,
  lastLevelUpdate: null,
  heartbeatLost: false,
  diskMonitor: false,
  stopPromise: false,
  cancelPromise: false,
  stopSent: false,
  cancelSent: false,
  cancelSettle: false,
  suppressExit: false,
  liveResult: null,
  mode: 'mic-and-desktop',
  muted: { mic: false, desktop: false },
  acks: { mic: 0, desktop: 0 },
  degraded: false,
  request: null,
  audioOnly: false,
  published: 'idle',
  generation: 0,
  counter: 0,
});

/** The same fields while the first recorder is starting. */
const STARTING = Object.freeze({
  ...IDLE, process: 1, session: 1, powerSaveId: 7, cancelSettle: true, published: 'starting', counter: 1,
});

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function fixPlatform(t, platform) {
  for (const [key, value] of [['platform', platform], ['arch', ARCH[platform]]]) {
    const original = Object.getOwnPropertyDescriptor(process, key);
    Object.defineProperty(process, key, { ...original, value });
    t.after(() => Object.defineProperty(process, key, original));
  }
}

/** Keeps the delay of every setTimeout that has neither fired nor been cleared. */
function trackTimeouts(t) {
  const pending = new Map();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  globalThis.setTimeout = (callback, delay, ...args) => {
    const handle = set(() => {
      pending.delete(handle);
      callback(...args);
    }, delay);
    pending.set(handle, delay);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    pending.delete(handle);
    clear(handle);
  };
  t.after(() => { Object.assign(globalThis, { setTimeout: set, clearTimeout: clear }); });
  return () => [...pending.values()];
}

/**
 * `overrides` may be a function of the harness, for a dependency that calls back into the service.
 */
function createStartHarness(t, { platform = 'linux', overrides = {} } = {}) {
  fixPlatform(t, platform);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW });
  const pendingTimeouts = trackTimeouts(t);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-start-'));
  const recordingsDir = path.join(userData, 'recordings');
  // A failure is still read from these files after it was answered, and Windows deletes no open file.
  t.after(() => fs.rmSync(userData, { recursive: true, force: true, maxRetries: 10 }));

  const h = {
    log: [], sent: [], meetings: [], procs: [], spawned: [], notifications: [], window: null, warnings: [], output: [], userData, recordingsDir, pendingTimeouts, flush,
  };
  for (const method of ['warn', 'error']) t.mock.method(console, method, (...args) => { h.warnings.push(args.join(' ')); });
  t.mock.method(console, 'log', (...args) => { h.output.push(args.join(' ')); });

  h.createProc = () => {
    const number = h.procs.length + 1;
    const proc = new EventEmitter();
    Object.assign(proc, { number, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new EventEmitter(), killed: false, pid: 4000 + number });
    proc.stdin.write = (text) => { h.log.push(`stdin ${number}: ${text.trim()}`); };
    proc.kill = (signal) => {
      proc.killed = true;
      h.log.push(`kill ${number}${signal ? ` ${signal}` : ''}`);
    };
    h.procs.push(proc);
    return proc;
  };

  const deps = {
    app: { getPath: () => userData, quit() { h.log.push('app.quit'); } },
    path,
    fs: {
      ...fs,
      // Done when flush() returns, however slow the disk is.
      promises: {
        ...fs.promises,
        writeFile: async (...args) => fs.writeFileSync(...args),
        rename: async (...args) => fs.renameSync(...args),
        link: async (...args) => fs.linkSync(...args),
        access: async (...args) => fs.accessSync(...args),
        rm: async (...args) => fs.rmSync(...args),
      },
    },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    powerSaveBlocker: {
      start: (type) => { h.log.push(`power on ${type}`); return 7; },
      stop: (id) => { h.log.push(`power off ${id}`); },
    },
    pythonConfig: { pythonExe: 'python', backendPath: userData, ffmpegPath: 'ffmpeg' },
    spawnTrackedPython: (args, options) => {
      const proc = h.createProc();
      h.spawned.push({ args, options });
      h.log.push(`spawn ${proc.number}`);
      return proc;
    },
    sendToRenderer: (channel, payload) => {
      h.sent.push({ channel, payload });
      h.log.push(`send ${channel}`);
    },
    assertTrustedRendererSender() {},
    getMainWindow: () => h.window,
    notifyRecordingSafety: (copy) => { h.notifications.push(copy); },
    setIsQuitting() {},
    getAllowImmediateQuit: () => false,
    setAllowImmediateQuit() {},
    getQuitWorkflowPromise: () => null,
    setQuitWorkflowPromise() {},
    checkDiskSpace: async () => ({ level: null }),
    addMeetingToHistory: async (meeting) => {
      h.meetings.push(meeting);
      h.log.push('save meeting');
      return { id: 'meeting-1', ...meeting };
    },
    formatDurationForTranscript: () => '0:00',
    getRecordingsDir: () => recordingsDir,
    onCaptureStateChanged: (state) => { h.log.push(`state ${state.state} ${state.sessionId}`); },
    ...(typeof overrides === 'function' ? overrides(h) : overrides),
  };
  const service = createRecorderService(deps);
  const state = capturedState;
  t.after(() => service.clearRecordingRuntimeState('test finished'));

  h.service = service;
  h.rawState = state;
  h.handlers = {};
  service.registerIpc({ handle: (channel, handler) => { h.handlers[channel] = handler; } });

  h.state = () => ({
    process: state.pythonProcess ? state.pythonProcess.number : null,
    session: state.activeRecordingSessionId,
    startedAt: state.recordingStartTime,
    powerSaveId: state.powerSaveId,
    heartbeat: Boolean(state.recordingHeartbeat),
    lastLevelUpdate: state.lastLevelUpdate,
    heartbeatLost: state.heartbeatLostWarningActive,
    diskMonitor: Boolean(state.diskSpaceMonitor),
    stopPromise: Boolean(state.recordingStopPromise),
    cancelPromise: Boolean(state.recordingCancelPromise),
    stopSent: state.stopCommandSent,
    cancelSent: state.cancelCommandSent,
    cancelSettle: Boolean(state.activeStartupCancelSettle),
    suppressExit: state.suppressUnexpectedExitAfterStopTimeout,
    liveResult: state.lastLiveRecorderResult && state.lastLiveRecorderResult.audioPath,
    mode: state.activeCaptureMode,
    muted: { ...state.activeMutedSources },
    acks: { ...state.pendingMuteAcks },
    degraded: state.activeDesktopDegraded,
    request: state.activeCaptureTranscriptionRequest,
    audioOnly: state.activeCaptureAudioOnly,
    published: state.publishedCaptureState.state,
    generation: state.startupCancelGeneration,
    counter: state.recordingSessionCounter,
  });

  // The answer of a call, readable while it is still pending.
  const call = (channel, label, options) => {
    const answer = { settled: false };
    h.handlers[channel](EVENT, options).then((value) => {
      Object.assign(answer, { settled: true, value });
      h.log.push(`${label} -> ${value?.code || (value?.success === false ? 'failed' : 'ok')}`);
    }, (error) => {
      Object.assign(answer, { settled: true, error });
      h.log.push(`${label} rejected`);
    });
    return answer;
  };
  h.start = (options = {}) => call('start-recording', 'start', { micId: 0, loopbackId: 1, isFirstRecording: false, ...options });
  h.stop = (options) => call('stop-recording', 'stop', options);
  h.cancel = () => call('cancel-recording', 'cancel');

  /** Writes text, or one JSON message with its newline, to the stdout of a recorder. */
  h.write = async (message, number = 1) => {
    h.procs[number - 1].stdout.write(Buffer.from(typeof message === 'string' ? message : `${JSON.stringify(message)}\n`));
    await flush();
  };
  h.close = async (code, number = 1) => {
    h.procs[number - 1].emit('close', code);
    await flush();
  };
  h.fail = async (message, number = 1) => {
    h.procs[number - 1].emit('error', new Error(message));
    await flush();
  };
  /** Node's error for a program that never ran: such a process has no pid. */
  h.failSpawn = async (error, number = 1) => {
    h.procs[number - 1].pid = undefined;
    h.procs[number - 1].emit('error', error);
    await flush();
  };
  h.tick = async (ms) => {
    t.mock.timers.tick(ms);
    await flush();
  };
  /** Lets time pass as it does while the computer is awake: a single tick() is a sleep to the timers. */
  h.wait = async (ms) => {
    for (let passed = 0; passed < ms; passed += 1000) {
      t.mock.timers.tick(1000);
    }
    await flush();
  };
  /** Starts a recording and brings it to ready. */
  h.record = async (options, ready = READY) => {
    const answer = h.start(options);
    await h.write(ready, h.procs.length);
    return answer;
  };
  h.audioFile = (name) => {
    const file = path.join(recordingsDir, name);
    fs.mkdirSync(recordingsDir, { recursive: true });
    fs.writeFileSync(file, 'audio');
    return file;
  };
  /** The log from here on, without what came before. */
  h.restart = () => {
    h.log.length = 0;
    h.sent.length = 0;
  };
  h.payloads = (channel) => h.sent.filter((entry) => entry.channel === channel).map((entry) => entry.payload);
  return h;
}

module.exports = { ARCH, EVENT, IDLE, NOW, READY, STARTING, createStartHarness, flush };
