'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  MIC_PREFLIGHT_STATES,
  isMicPreflightAvailable,
  computeRmsLevel,
  classifyMicPreflightResult,
  buildMicPreflightConstraints,
  resolveMicPreflightTarget,
  MIC_PREFLIGHT_MATCH,
  createMicPreflightController,
} = require('../../src/renderer/mic-preflight-helpers');

test('isMicPreflightAvailable blocks desktop-only mode and active/stopping/cancelling recordings', () => {
  assert.equal(isMicPreflightAvailable({ captureMode: 'desktop-only' }), false);
  assert.equal(isMicPreflightAvailable({ captureMode: 'mic-and-desktop', isRecording: true }), false);
  assert.equal(isMicPreflightAvailable({ captureMode: 'mic-only', isRecordingStopping: true }), false);
  assert.equal(isMicPreflightAvailable({ captureMode: 'mic-only', isRecordingCancelling: true }), false);
  assert.equal(isMicPreflightAvailable({ captureMode: 'mic-and-desktop' }), true);
  assert.equal(isMicPreflightAvailable({ captureMode: 'mic-only' }), true);
});

test('computeRmsLevel computes normalized 0..1 RMS for Float32Array and Uint8Array buffers', () => {
  assert.equal(computeRmsLevel(null), 0);
  assert.equal(computeRmsLevel(new Float32Array(0)), 0);
  assert.equal(computeRmsLevel(new Float32Array([0, 0, 0, 0])), 0);
  assert.ok(Math.abs(computeRmsLevel(new Float32Array([0.5, -0.5, 0.5, -0.5])) - 0.5) < 1e-6);
  assert.equal(computeRmsLevel(new Float32Array([2, -2])), 1);

  // Uint8Array silence is 128, full swing is 0 or 255
  assert.equal(computeRmsLevel(new Uint8Array([128, 128, 128, 128])), 0);
  assert.ok(computeRmsLevel(new Uint8Array([192, 64, 192, 64])) > 0.45);
});

test('classifyMicPreflightResult classifies listening, detected, and silent accurately', () => {
  const listening = classifyMicPreflightResult({
    peakLevel: 0.002,
    activeSampleCount: 0,
    elapsedMs: 500,
    minSignalThreshold: 0.015,
    minElapsedMs: 2500,
  });
  assert.equal(listening.state, MIC_PREFLIGHT_STATES.LISTENING);
  assert.equal(listening.message, 'Speak into your microphone…');

  const detected = classifyMicPreflightResult({
    peakLevel: 0.08,
    activeSampleCount: 3,
    elapsedMs: 400,
    minSignalThreshold: 0.015,
    minElapsedMs: 2500,
  });
  assert.equal(detected.state, MIC_PREFLIGHT_STATES.DETECTED);
  assert.equal(detected.message, 'Audio detected');

  const silent = classifyMicPreflightResult({
    peakLevel: 0.001,
    activeSampleCount: 0,
    elapsedMs: 2500,
    minSignalThreshold: 0.015,
    minElapsedMs: 2500,
  });
  assert.equal(silent.state, MIC_PREFLIGHT_STATES.SILENT);
  assert.equal(silent.message, 'No signal. Check your mic or mute switch.');
});

test('buildMicPreflightConstraints safely resolves browser deviceId without passing raw Linux Pulse IDs as exact', () => {
  const browserAudioInputs = [
    { kind: 'audioinput', deviceId: 'browser-dev-1', label: 'Shure MV7 (USB Audio)' },
    { kind: 'audioinput', deviceId: 'browser-dev-2', label: 'Built-in Microphone' },
    { kind: 'audiooutput', deviceId: 'browser-out-1', label: 'Speakers' },
  ];

  // Exact browser deviceId match uses ideal (never exact)
  assert.deepEqual(
    buildMicPreflightConstraints({ selectedMicId: 'browser-dev-1', browserAudioInputs }),
    { audio: { deviceId: { ideal: 'browser-dev-1' } } },
  );

  // Linux opaque PulseAudio ID does NOT match browser deviceId, falls back to label match
  assert.deepEqual(
    buildMicPreflightConstraints({
      selectedMicId: 'alsa_input.usb-Shure_MV7-00.mono-fallback',
      selectedMicLabel: 'Shure MV7 (USB Audio)',
      browserAudioInputs,
    }),
    { audio: { deviceId: { ideal: 'browser-dev-1' } } },
  );

  // Unknown Linux PulseAudio ID with no matching label falls back to { audio: true }
  assert.deepEqual(
    buildMicPreflightConstraints({
      selectedMicId: 'alsa_input.pci-0000_00_1f.3.analog-stereo',
      selectedMicLabel: 'Unknown Virtual Sink',
      browserAudioInputs,
    }),
    { audio: true },
  );
});

test('createMicPreflightController blocks desktop-only mode without calling getUserMedia', async () => {
  let getUserMediaCalled = false;
  let enumerateCalled = false;
  const controller = createMicPreflightController({
    getUserMedia: async () => {
      getUserMediaCalled = true;
      return { getTracks: () => [] };
    },
    enumerateDevices: async () => {
      enumerateCalled = true;
      return [];
    },
    createAudioContext: () => ({}),
  });

  const result = await controller.start({ captureMode: 'desktop-only' });
  assert.equal(result.started, false);
  assert.equal(result.reason, 'unavailable');
  assert.equal(getUserMediaCalled, false);
  assert.equal(enumerateCalled, false);
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.IDLE);
});

test('createMicPreflightController detects signal, releases all tracks, and closes AudioContext', async () => {
  let trackStopped = 0;
  let contextClosed = 0;
  let currentTime = 0;
  let scheduledCallback = null;
  let sampleValue = 0.25;
  const states = [];

  const mockStream = {
    getTracks: () => [
      { stop: () => { trackStopped += 1; } },
      { stop: () => { trackStopped += 1; } },
    ],
  };

  const mockAudioContext = {
    state: 'running',
    createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
    createAnalyser: () => ({
      fftSize: 16,
      disconnect() {},
      getFloatTimeDomainData: (buf) => {
        buf.fill(sampleValue);
      },
    }),
    close: () => {
      contextClosed += 1;
      mockAudioContext.state = 'closed';
      return Promise.resolve();
    },
  };

  const controller = createMicPreflightController({
    getUserMedia: async () => mockStream,
    enumerateDevices: async () => [],
    createAudioContext: () => mockAudioContext,
    setTimer: (fn) => {
      scheduledCallback = fn;
      return 1;
    },
    clearTimer: () => {
      scheduledCallback = null;
    },
    now: () => currentTime,
    onStateChange: (snap) => states.push(snap.state),
    minSignalThreshold: 0.015,
    minElapsedMs: 2500,
    minActiveSamples: 2,
  });

  const started = await controller.start({ captureMode: 'mic-and-desktop' });
  assert.equal(started.started, true);
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.LISTENING);

  // Tick 1: first active sample -> still listening
  currentTime += 100;
  scheduledCallback();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.LISTENING);
  assert.equal(trackStopped, 0);

  // Tick 2: second active sample -> detected, tracks & AudioContext released immediately
  currentTime += 100;
  scheduledCallback();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.DETECTED);
  assert.equal(controller.getState().message, 'Audio detected');
  assert.equal(trackStopped, 2);
  assert.equal(contextClosed, 1);
  assert.ok(states.includes(MIC_PREFLIGHT_STATES.REQUESTING));
  assert.ok(states.includes(MIC_PREFLIGHT_STATES.LISTENING));
  assert.ok(states.includes(MIC_PREFLIGHT_STATES.DETECTED));
});

test('createMicPreflightController stops all tracks on explicit stop() and mid-getUserMedia race cancellation', async () => {
  let resolveGUM;
  let audioContextCreated = false;
  let trackStopped = 0;

  const controller = createMicPreflightController({
    getUserMedia: () => new Promise((resolve) => {
      resolveGUM = resolve;
    }),
    enumerateDevices: async () => [],
    createAudioContext: () => {
      audioContextCreated = true;
      return {};
    },
  });

  const startPromise = controller.start({ captureMode: 'mic-only' });
  // Wait a microtask so enumerateDevices finishes and getUserMedia is pending.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.REQUESTING);

  // User starts recording or cancels while getUserMedia is still pending!
  controller.stop();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.IDLE);

  // Now getUserMedia resolves late with a live MediaStream.
  resolveGUM({
    getTracks: () => [
      { stop: () => { trackStopped += 1; } },
      { stop: () => { trackStopped += 1; } },
    ],
  });

  const result = await startPromise;
  assert.equal(result.started, false);
  assert.equal(result.reason, 'cancelled');
  assert.equal(trackStopped, 2, 'All tracks from late-resolving getUserMedia MUST be stopped immediately');
  assert.equal(audioContextCreated, false, 'AudioContext must never be created after cancellation');
});

test('createMicPreflightController stop() stops tracks synchronously and awaits async audioContext.close()', async () => {
  let trackStopped = 0;
  let resolveClose;
  let closeSettled = false;

  const mockStream = {
    getTracks: () => [{ stop: () => { trackStopped += 1; } }],
  };
  const mockAudioContext = {
    state: 'running',
    createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
    createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData() {} }),
    close: () => new Promise((resolve) => {
      resolveClose = () => {
        mockAudioContext.state = 'closed';
        closeSettled = true;
        resolve();
      };
    }),
  };

  const controller = createMicPreflightController({
    getUserMedia: async () => mockStream,
    enumerateDevices: async () => [],
    createAudioContext: () => mockAudioContext,
    setTimer: () => 1,
    clearTimer: () => {},
  });

  const started = await controller.start({ captureMode: 'mic-only' });
  assert.equal(started.started, true);

  let stopFinished = false;
  const stopPromise = controller.stop().then(() => {
    stopFinished = true;
  });

  // Tracks are stopped synchronously, but stop() must not resolve before close() settles.
  assert.equal(trackStopped, 1);
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.IDLE);
  await Promise.resolve();
  assert.equal(stopFinished, false, 'stop() must wait for async audioContext.close()');
  assert.equal(closeSettled, false);

  resolveClose();
  await stopPromise;
  assert.equal(closeSettled, true);
  assert.equal(stopFinished, true);
});

test('createMicPreflightController awaits suspended AudioContext.resume() before sampling and cleans up if stopped mid-resume', async () => {
  let resolveResume;
  let resumeCalls = 0;
  let timerScheduled = false;
  let trackStopped = 0;
  let contextClosed = 0;

  // Case 1: suspended AudioContext resumes cleanly before LISTENING and sampling.
  const mockAudioContext1 = {
    state: 'suspended',
    createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
    createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData() {} }),
    resume: () => {
      resumeCalls += 1;
      return new Promise((resolve) => {
        resolveResume = () => {
          mockAudioContext1.state = 'running';
          resolve();
        };
      });
    },
    close: () => {
      contextClosed += 1;
      mockAudioContext1.state = 'closed';
      return Promise.resolve();
    },
  };

  const controller1 = createMicPreflightController({
    getUserMedia: async () => ({ getTracks: () => [{ stop: () => { trackStopped += 1; } }] }),
    enumerateDevices: async () => [],
    createAudioContext: () => mockAudioContext1,
    setTimer: () => {
      timerScheduled = true;
      return 1;
    },
    clearTimer: () => {},
  });

  const startPromise1 = controller1.start({ captureMode: 'mic-only' });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(resumeCalls, 1);
  assert.equal(timerScheduled, false, 'Sampling must not start while AudioContext.resume() is pending');
  assert.equal(controller1.getState().state, MIC_PREFLIGHT_STATES.REQUESTING);

  resolveResume();
  const res1 = await startPromise1;
  assert.equal(res1.started, true);
  assert.equal(timerScheduled, true);
  assert.equal(controller1.getState().state, MIC_PREFLIGHT_STATES.LISTENING);
  await controller1.stop();
  assert.equal(trackStopped, 1);
  assert.equal(contextClosed, 1);

  // Case 2: stop() called while AudioContext.resume() is pending cancels cleanly.
  let resolveResume2;
  let timerScheduled2 = false;
  let trackStopped2 = 0;
  let contextClosed2 = 0;
  const mockAudioContext2 = {
    state: 'suspended',
    createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
    createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData() {} }),
    resume: () => new Promise((resolve) => {
      resolveResume2 = resolve;
    }),
    close: () => {
      contextClosed2 += 1;
      mockAudioContext2.state = 'closed';
      return Promise.resolve();
    },
  };

  const controller2 = createMicPreflightController({
    getUserMedia: async () => ({ getTracks: () => [{ stop: () => { trackStopped2 += 1; } }] }),
    enumerateDevices: async () => [],
    createAudioContext: () => mockAudioContext2,
    setTimer: () => {
      timerScheduled2 = true;
      return 2;
    },
    clearTimer: () => {},
  });

  const startPromise2 = controller2.start({ captureMode: 'mic-only' });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  await controller2.stop();
  resolveResume2();
  const res2 = await startPromise2;
  assert.equal(res2.started, false);
  assert.equal(res2.reason, 'cancelled');
  assert.equal(timerScheduled2, false, 'Cancelled preflight must never start sampling');
  assert.equal(trackStopped2, 1);
  assert.equal(contextClosed2, 1);
  assert.equal(controller2.getState().state, MIC_PREFLIGHT_STATES.IDLE);
});

test('resolveMicPreflightTarget reports how the selected mic was matched and refuses ambiguous partial labels', () => {
  const inputs = [
    { kind: 'audioinput', deviceId: 'b1', label: 'USB Mic' },
    { kind: 'audioinput', deviceId: 'b2', label: 'USB Mic Pro' },
    { kind: 'audioinput', deviceId: 'b3', label: 'Built-in Microphone (Analog Stereo)' },
  ];
  assert.deepEqual(resolveMicPreflightTarget({ selectedMicId: 'b2', browserAudioInputs: inputs }), {
    constraints: { audio: { deviceId: { ideal: 'b2' } } },
    match: MIC_PREFLIGHT_MATCH.DEVICE,
  });
  // Exact label wins even though it is also a prefix of another label.
  assert.deepEqual(
    resolveMicPreflightTarget({ selectedMicId: 'pulse-source:usb', selectedMicLabel: 'USB Mic', browserAudioInputs: inputs }),
    { constraints: { audio: { deviceId: { ideal: 'b1' } } }, match: MIC_PREFLIGHT_MATCH.LABEL },
  );
  // A single unambiguous partial label match is accepted.
  assert.equal(
    resolveMicPreflightTarget({
      selectedMicId: 'pulse-source:alsa_input.pci',
      selectedMicLabel: 'Built-in Microphone',
      browserAudioInputs: inputs,
    }).match,
    MIC_PREFLIGHT_MATCH.LABEL,
  );
  // "USB" is a prefix of two devices: ambiguous, so fall back to the system default and say so.
  assert.deepEqual(
    resolveMicPreflightTarget({ selectedMicId: 'pulse-source:usb2', selectedMicLabel: 'USB', browserAudioInputs: inputs }),
    { constraints: { audio: true }, match: MIC_PREFLIGHT_MATCH.FALLBACK },
  );
  // Choosing the system default is tested as the default, not as a fallback.
  assert.equal(resolveMicPreflightTarget({ selectedMicId: 'default', browserAudioInputs: inputs }).match, MIC_PREFLIGHT_MATCH.DEFAULT);
});

test('createMicPreflightController says the system default mic was tested when the selection could not be matched', async () => {
  let scheduled = null;
  let t = 0;
  const controller = createMicPreflightController({
    getUserMedia: async () => ({ getTracks: () => [] }),
    enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'b1', label: 'Some Other Mic' }],
    createAudioContext: () => ({
      state: 'running',
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData: (buf) => buf.fill(0.25) }),
      close: () => Promise.resolve(),
    }),
    setTimer: (fn) => { scheduled = fn; return 1; },
    clearTimer: () => { scheduled = null; },
    now: () => t,
    minActiveSamples: 1,
  });
  await controller.start({
    captureMode: 'mic-only',
    selectedMicId: 'pulse-source:alsa_input.usb-Shure',
    selectedMicLabel: 'Shure MV7',
  });
  t += 100;
  scheduled();
  const snap = controller.getState();
  assert.equal(snap.state, MIC_PREFLIGHT_STATES.DETECTED);
  assert.equal(snap.deviceMatch, MIC_PREFLIGHT_MATCH.FALLBACK);
  assert.equal(
    snap.message,
    'Audio detected from the system default microphone. The selected mic could not be tested.',
  );
  assert.doesNotMatch(snap.message, /your microphone is working/);
});

test('renderMicPreflightState avoids redundant live-region updates and updateMicPreflightControlsVisibility clears stale results', async () => {
  const appSource = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'app.js'), 'utf8');
  const start = appSource.indexOf('let micPreflightController = null;');
  const end = appSource.indexOf('function setupMicPreflightControls()', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  let textWrites = 0;
  let currentText = '';
  const classes = new Set();
  const btn = {
    textContent: 'Test mic',
    hidden: false,
    disabled: false,
    attrs: {},
    classList: {
      toggle: (cls, force) => (force ? classes.add(cls) : classes.delete(cls)),
      contains: (cls) => classes.has(cls),
    },
    setAttribute(name, value) { this.attrs[name] = String(value); },
  };
  const statusEl = { hidden: true, dataset: { state: 'idle' } };
  const meterFill = { style: { width: '0%' } };
  const textEl = {};
  Object.defineProperty(textEl, 'textContent', {
    get() { return currentText; },
    set(value) {
      textWrites += 1;
      currentText = String(value);
    },
  });

  const nodes = {
    'mic-preflight-btn': btn,
    'mic-preflight-status': statusEl,
    'mic-preflight-meter-fill': meterFill,
    'mic-preflight-text': textEl,
  };
  const ctx = vm.createContext({
    document: { getElementById: (id) => nodes[id] || null },
    getDefaultCaptureMode: () => 'mic-and-desktop',
    isMicPreflightAvailable,
    recordingState: 'idle',
    isInitializing: false,
    recordingHydrated: true,
    rendererQuitCommitted: false,
  });
  vm.runInContext(appSource.slice(start, end), ctx);

  // Repeated listening samples with identical message write textContent only once.
  ctx.renderMicPreflightState({ state: 'listening', level: 0.05, message: 'Speak into your microphone…' });
  ctx.renderMicPreflightState({ state: 'listening', level: 0.12, message: 'Speak into your microphone…' });
  assert.equal(textWrites, 1);
  assert.equal(btn.textContent, 'Stop test');
  assert.equal(btn.classList.contains('is-active'), true);
  assert.equal(btn.attrs['aria-pressed'], 'true');

  // Terminal detected state returns button to idle Test mic.
  ctx.renderMicPreflightState({ state: 'detected', level: 0.18, message: 'Audio detected' });
  assert.equal(textWrites, 2);
  assert.equal(btn.textContent, 'Test mic');
  assert.equal(btn.classList.contains('is-active'), false);
  assert.equal(btn.attrs['aria-pressed'], 'false');
  assert.equal(statusEl.hidden, false);
  assert.equal(statusEl.dataset.state, 'detected');

  // Switching to desktop-only clears the stale detected result immediately.
  ctx.getDefaultCaptureMode = () => 'desktop-only';
  ctx.updateMicPreflightControlsVisibility();
  assert.equal(btn.hidden, true);
  assert.equal(statusEl.hidden, true);
  assert.equal(statusEl.dataset.state, 'idle');

  // Starting a recording also clears any stale silent/error result.
  ctx.getDefaultCaptureMode = () => 'mic-and-desktop';
  ctx.renderMicPreflightState({ state: 'silent', level: 0, message: 'No signal. Check your mic or mute switch.' });
  assert.equal(statusEl.hidden, false);
  ctx.recordingState = 'recording';
  ctx.updateMicPreflightControlsVisibility();
  assert.equal(btn.disabled, true);
  assert.equal(statusEl.hidden, true);
  assert.equal(statusEl.dataset.state, 'idle');
});
