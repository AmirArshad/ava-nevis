'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');

const {
  MIC_PREFLIGHT_STATES,
  isMicPreflightAvailable,
  computeRmsLevel,
  classifyMicPreflightResult,
  buildMicPreflightConstraints,
  resolveMicPreflightTarget,
  MIC_PREFLIGHT_MATCH,
  createMicPreflightController,
  cleanMicDisplayName,
  mapRmsToMeterRatio,
  smoothMeterRatio,
} = require('../../src/renderer/mic-preflight-helpers');
const { resolveParakeetRecordStatus } = require('../../src/renderer/record-banner-helpers');

const RAW_DSP_OFF = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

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

  assert.equal(computeRmsLevel(new Uint8Array([128, 128, 128, 128])), 0);
  assert.ok(computeRmsLevel(new Uint8Array([192, 64, 192, 64])) > 0.45);
});

test('mapRmsToMeterRatio and smoothMeterRatio apply -60 to -6 dB mapping and attack/release smoothing', () => {
  assert.equal(mapRmsToMeterRatio(0), 0);
  assert.equal(mapRmsToMeterRatio(0.0005), 0); // below -60 dB
  assert.equal(mapRmsToMeterRatio(0.55), 1); // above -6 dB
  const mid = mapRmsToMeterRatio(0.05); // ~ -26 dB
  assert.ok(mid > 0.55 && mid < 0.7);

  // Attack coefficient 0.55, release coefficient 0.18
  assert.ok(Math.abs(smoothMeterRatio(0, 1) - 0.55) < 1e-6);
  assert.ok(Math.abs(smoothMeterRatio(1, 0) - 0.82) < 1e-6);
});

test('cleanMicDisplayName strips synthetic prefixes, sample rates, and hardware suffixes', () => {
  assert.equal(cleanMicDisplayName('Default - MacBook Pro Microphone (Built-in)'), 'MacBook Pro Microphone');
  assert.equal(cleanMicDisplayName('Shure MV7 USB Podcast Microphone (14ed:1012)'), 'Shure MV7 USB Podcast Microphone');
  assert.equal(cleanMicDisplayName('MacBook Pro Microphone (48000 Hz)'), 'MacBook Pro Microphone');
  assert.equal(cleanMicDisplayName('Communications - USB Mic (USB Audio)'), 'USB Mic');
});

test('classifyMicPreflightResult classifies listening, detected, and silent accurately', () => {
  const listening = classifyMicPreflightResult({
    peakLevel: 0.002,
    activeSampleCount: 0,
    elapsedMs: 500,
    minSignalThreshold: 0.015,
    minElapsedMs: 3000,
    minActiveSamples: 3,
  });
  assert.equal(listening.state, MIC_PREFLIGHT_STATES.LISTENING);

  const detected = classifyMicPreflightResult({
    peakLevel: 0.08,
    activeSampleCount: 3,
    elapsedMs: 600,
    minSignalThreshold: 0.015,
    minElapsedMs: 3000,
    minActiveSamples: 3,
  });
  assert.equal(detected.state, MIC_PREFLIGHT_STATES.DETECTED);
  assert.equal(detected.message, 'Sound detected');

  const silent = classifyMicPreflightResult({
    peakLevel: 0.001,
    activeSampleCount: 0,
    elapsedMs: 3000,
    minSignalThreshold: 0.015,
    minElapsedMs: 3000,
    minActiveSamples: 3,
  });
  assert.equal(silent.state, MIC_PREFLIGHT_STATES.SILENT);
  assert.equal(silent.message, 'No sound yet · Speak or check mute');
});

test('resolveMicPreflightTarget resolves system default numeric ID 0, strips suffixes, excludes synthetic candidates, and disables WebRTC DSP', () => {
  const chromiumMacInputs = [
    { kind: 'audioinput', deviceId: 'default', label: 'Default - MacBook Pro Microphone (Built-in)' },
    { kind: 'audioinput', deviceId: '8f3a9d2c1b0e4f7a', label: 'MacBook Pro Microphone (Built-in)' },
    { kind: 'audioinput', deviceId: 'communications', label: 'Communications - Shure MV7 (14ed:1012)' },
    { kind: 'audioinput', deviceId: '4c1b7e9a2d5f8a3c', label: 'Shure MV7 USB Podcast Microphone (14ed:1012)' },
    { kind: 'audiooutput', deviceId: 'browser-out-1', label: 'Speakers' },
  ];

  // OS numeric default ID "0" with isSystemDefault=true resolves cleanly as DEFAULT, never FALLBACK.
  const defaultRes = resolveMicPreflightTarget({
    selectedMicId: '0',
    selectedMicLabel: 'MacBook Pro Microphone',
    isSystemDefault: true,
    browserAudioInputs: chromiumMacInputs,
  });
  assert.equal(defaultRes.match, MIC_PREFLIGHT_MATCH.DEFAULT);
  assert.deepEqual(defaultRes.constraints, {
    audio: { deviceId: { ideal: 'default' }, ...RAW_DSP_OFF },
  });

  // Non-default specific device with (48000 Hz) suffix matches real browser device while ignoring synthetic 'communications'.
  const specificRes = resolveMicPreflightTarget({
    selectedMicId: '1',
    selectedMicLabel: 'Shure MV7 USB Podcast Microphone (48000 Hz)',
    isSystemDefault: false,
    browserAudioInputs: chromiumMacInputs,
  });
  assert.equal(specificRes.match, MIC_PREFLIGHT_MATCH.LABEL);
  assert.deepEqual(specificRes.constraints, {
    audio: { deviceId: { ideal: '4c1b7e9a2d5f8a3c' }, ...RAW_DSP_OFF },
  });

  // Exact browser deviceId match uses ideal (never exact) + DSP off.
  assert.deepEqual(
    buildMicPreflightConstraints({ selectedMicId: '4c1b7e9a2d5f8a3c', browserAudioInputs: chromiumMacInputs }),
    { audio: { deviceId: { ideal: '4c1b7e9a2d5f8a3c' }, ...RAW_DSP_OFF } },
  );

  // Unknown Linux PulseAudio ID with no matching label falls back honestly with DSP off.
  const unknownRes = resolveMicPreflightTarget({
    selectedMicId: 'pulse-source:alsa_input.pci-0000_00_1f.3.analog-stereo',
    selectedMicLabel: 'Unknown Virtual Sink',
    isSystemDefault: false,
    browserAudioInputs: chromiumMacInputs,
  });
  assert.equal(unknownRes.match, MIC_PREFLIGHT_MATCH.FALLBACK);
  assert.deepEqual(unknownRes.constraints, { audio: { ...RAW_DSP_OFF } });
});

test('createMicPreflightController blocks desktop-only and empty selection without calling getUserMedia', async () => {
  let getUserMediaCalled = false;
  const controller = createMicPreflightController({
    getUserMedia: async () => {
      getUserMediaCalled = true;
      return { getTracks: () => [] };
    },
    enumerateDevices: async () => [],
    createAudioContext: () => ({}),
  });

  const desktopOnly = await controller.start({ captureMode: 'desktop-only', selectedMicId: '0', isSystemDefault: true });
  assert.equal(desktopOnly.started, false);
  assert.equal(desktopOnly.reason, 'unavailable');

  const noSelection = await controller.start({ captureMode: 'mic-and-desktop', selectedMicId: '', isSystemDefault: false });
  assert.equal(noSelection.started, false);
  assert.equal(noSelection.reason, 'no-selection');
  assert.equal(getUserMediaCalled, false);
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.IDLE);
});

test('createMicPreflightController ignores first 300ms, latches after 3 consecutive samples, keeps meter live until Stop or 15s timeout', async () => {
  let trackStopped = 0;
  let contextClosed = 0;
  let currentTime = 0;
  let scheduledCallback = null;
  let sampleValue = 0.25;

  const mockStream = {
    getAudioTracks: () => [{ label: 'Default - MacBook Pro Microphone (Built-in)', stop: () => { trackStopped += 1; } }],
    getTracks: () => [{ stop: () => { trackStopped += 1; } }],
  };

  const mockAudioContext = {
    state: 'running',
    createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
    createAnalyser: () => ({
      fftSize: 16,
      disconnect() {},
      getFloatTimeDomainData: (buf) => { buf.fill(sampleValue); },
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
    setTimer: (fn) => { scheduledCallback = fn; return 1; },
    clearTimer: () => { scheduledCallback = null; },
    now: () => currentTime,
  });

  const started = await controller.start({
    captureMode: 'mic-and-desktop',
    selectedMicId: '0',
    selectedMicLabel: 'MacBook Pro Microphone',
    isSystemDefault: true,
  });
  assert.equal(started.started, true);
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.LISTENING);
  assert.equal(controller.getState().active, true);
  assert.equal(controller.getState().message, 'Listening · MacBook Pro Microphone');
  assert.equal(controller.getState().detailMessage, 'System default · MacBook Pro Microphone');

  // First 300ms ticks are ignored for detection even with loud signal.
  for (const t of [80, 160, 240]) {
    currentTime = t;
    scheduledCallback();
    assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.LISTENING);
  }

  // Require 3 consecutive qualifying samples after 300ms.
  currentTime = 320; scheduledCallback();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.LISTENING);
  currentTime = 400; scheduledCallback();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.LISTENING);
  // A quiet dip resets the consecutive streak!
  sampleValue = 0.001;
  currentTime = 480; scheduledCallback();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.LISTENING);

  // Now 3 consecutive active samples latch DETECTED — while keeping stream LIVE!
  sampleValue = 0.20;
  currentTime = 560; scheduledCallback();
  currentTime = 640; scheduledCallback();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.LISTENING);
  currentTime = 720; scheduledCallback();

  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.DETECTED);
  assert.equal(controller.getState().active, true, 'monitoring continues live after latching detection');
  assert.equal(controller.getState().message, 'Sound detected · MacBook Pro Microphone');
  assert.equal(trackStopped, 0, 'tracks remain open while user watches live meter');
  assert.equal(contextClosed, 0);

  // Silence later keeps DETECTED latched while meter drops smoothly.
  sampleValue = 0;
  currentTime = 800; scheduledCallback();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.DETECTED);
  assert.equal(controller.getState().active, true);

  // 15-second safety timeout stops, releases tracks/AudioContext, clears meter, and retains result.
  currentTime = 15000;
  scheduledCallback();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.DETECTED);
  assert.equal(controller.getState().active, false);
  assert.equal(controller.getState().meterRatio, 0);
  assert.equal(trackStopped, 1);
  assert.equal(contextClosed, 1);
});

test('createMicPreflightController shows non-destructive silent hint at 3s and updates copy on explicit Stop', async () => {
  let currentTime = 0;
  let scheduledCallback = null;
  let trackStopped = 0;

  const controller = createMicPreflightController({
    getUserMedia: async () => ({
      getAudioTracks: () => [{ label: 'Shure MV7 (14ed:1012)', stop: () => { trackStopped += 1; } }],
      getTracks: () => [{ stop: () => { trackStopped += 1; } }],
    }),
    enumerateDevices: async () => [
      { kind: 'audioinput', deviceId: 'b-shure', label: 'Shure MV7 (14ed:1012)' },
    ],
    createAudioContext: () => ({
      state: 'running',
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData: (buf) => buf.fill(0) }),
      close: () => Promise.resolve(),
    }),
    setTimer: (fn) => { scheduledCallback = fn; return 1; },
    clearTimer: () => { scheduledCallback = null; },
    now: () => currentTime,
  });

  await controller.start({ captureMode: 'mic-only', selectedMicId: '1', selectedMicLabel: 'Shure MV7', isSystemDefault: false });
  currentTime = 3000;
  scheduledCallback();

  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.SILENT);
  assert.equal(controller.getState().active, true, 'continues listening after 3s silent hint');
  assert.equal(controller.getState().message, 'No sound yet · Speak or check mute');
  assert.equal(trackStopped, 0);

  await controller.stop({ retainResult: true });
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.SILENT);
  assert.equal(controller.getState().active, false);
  assert.equal(controller.getState().message, 'No sound detected · Check mute');
  assert.equal(trackStopped, 1);
});

test('createMicPreflightController re-enumerates after blank pre-permission labels and reopens matched browser device', async () => {
  let enumCalls = 0;
  const gumCalls = [];
  let tempTrackStopped = 0;

  const controller = createMicPreflightController({
    enumerateDevices: async () => {
      enumCalls += 1;
      if (enumCalls === 1) {
        return [{ kind: 'audioinput', deviceId: '', label: '' }];
      }
      return [
        { kind: 'audioinput', deviceId: 'default', label: 'Default - MacBook Pro Microphone (Built-in)' },
        { kind: 'audioinput', deviceId: 'id-mac', label: 'MacBook Pro Microphone (Built-in)' },
        { kind: 'audioinput', deviceId: 'id-shure', label: 'Shure MV7 (14ed:1012)' },
      ];
    },
    getUserMedia: async (constraints) => {
      gumCalls.push(constraints);
      if (gumCalls.length === 1) {
        return {
          getAudioTracks: () => [{ label: 'MacBook Pro Microphone (Built-in)', getSettings: () => ({ deviceId: 'id-mac' }) }],
          getTracks: () => [{ stop: () => { tempTrackStopped += 1; } }],
        };
      }
      return {
        getAudioTracks: () => [{ label: 'Shure MV7 (14ed:1012)', getSettings: () => ({ deviceId: 'id-shure' }) }],
        getTracks: () => [{ stop() {} }],
      };
    },
    createAudioContext: () => ({
      state: 'running',
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData: (buf) => buf.fill(0) }),
      close: () => Promise.resolve(),
    }),
    setTimer: () => 1,
    clearTimer: () => {},
  });

  const res = await controller.start({
    captureMode: 'mic-only',
    selectedMicId: '1',
    selectedMicLabel: 'Shure MV7',
    isSystemDefault: false,
  });

  assert.equal(res.started, true);
  assert.equal(enumCalls, 2);
  assert.equal(gumCalls.length, 2);
  assert.equal(tempTrackStopped, 1, 'temporary stream released before reopening matched device');
  assert.equal(gumCalls[1].audio.deviceId.ideal, 'id-shure');
  assert.equal(controller.getState().deviceMatch, MIC_PREFLIGHT_MATCH.LABEL);
  assert.equal(controller.getState().message, 'Listening · Shure MV7');
});

test('createMicPreflightController reports honest amber fallback copy when selection cannot be matched', async () => {
  let scheduled = null;
  let t = 0;
  const controller = createMicPreflightController({
    getUserMedia: async () => ({
      getAudioTracks: () => [{ label: 'Default - MacBook Pro Microphone (Built-in)' }],
      getTracks: () => [{ stop() {} }],
    }),
    enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'b1', label: 'MacBook Pro Microphone (Built-in)' }],
    createAudioContext: () => ({
      state: 'running',
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData: (buf) => buf.fill(0.25) }),
      close: () => Promise.resolve(),
    }),
    setTimer: (fn) => { scheduled = fn; return 1; },
    clearTimer: () => { scheduled = null; },
    now: () => t,
  });

  await controller.start({
    captureMode: 'mic-only',
    selectedMicId: 'pulse-source:alsa_input.usb-Shure',
    selectedMicLabel: 'Shure MV7',
    isSystemDefault: false,
  });
  assert.equal(controller.getState().deviceMatch, MIC_PREFLIGHT_MATCH.FALLBACK);
  assert.equal(controller.getState().message, 'Using system default · MacBook Pro Microphone');

  t = 320; scheduled();
  t = 400; scheduled();
  t = 480; scheduled();
  const snap = controller.getState();
  assert.equal(snap.state, MIC_PREFLIGHT_STATES.DETECTED);
  assert.equal(snap.deviceMatch, MIC_PREFLIGHT_MATCH.FALLBACK);
  assert.equal(snap.message, 'Sound detected · Default mic');
  assert.equal(snap.detailMessage, 'Couldn’t verify the selected mic. Testing MacBook Pro Microphone instead.');
});

test('createMicPreflightController stops late-resolving getUserMedia streams and awaits AudioContext.close()', async () => {
  let resolveGUM;
  let audioContextCreated = false;
  let trackStopped = 0;

  const controller = createMicPreflightController({
    getUserMedia: () => new Promise((resolve) => { resolveGUM = resolve; }),
    enumerateDevices: async () => [],
    createAudioContext: () => { audioContextCreated = true; return {}; },
  });

  const startPromise = controller.start({ captureMode: 'mic-only', selectedMicId: '0', isSystemDefault: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.REQUESTING);

  await controller.stop();
  assert.equal(controller.getState().state, MIC_PREFLIGHT_STATES.IDLE);

  resolveGUM({ getTracks: () => [{ stop: () => { trackStopped += 1; } }, { stop: () => { trackStopped += 1; } }] });
  const result = await startPromise;
  assert.equal(result.started, false);
  assert.equal(result.reason, 'cancelled');
  assert.equal(trackStopped, 2);
  assert.equal(audioContextCreated, false);
});

test('renderMicPreflightState keeps 18px reserved status line, uses scaleX, marks fallback amber, and disables empty mic selection', () => {
  const appSource = readAppSource();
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
    title: '',
    attrs: {},
    classList: {
      toggle: (cls, force) => (force ? classes.add(cls) : classes.delete(cls)),
      contains: (cls) => classes.has(cls),
    },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    removeAttribute(name) { delete this.attrs[name]; },
  };
  const statusEl = {
    hidden: false,
    title: '',
    dataset: { state: 'idle' },
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = String(value); },
    removeAttribute(name) { delete this.attrs[name]; },
  };
  const meterFill = { style: { transform: 'scaleX(0)' } };
  const textEl = {};
  Object.defineProperty(textEl, 'textContent', {
    get() { return currentText; },
    set(value) { textWrites += 1; currentText = String(value); },
  });
  const micSelectEl = { value: '0' };
  const nodes = {
    'mic-preflight-btn': btn,
    'mic-preflight-status': statusEl,
    'mic-preflight-meter-fill': meterFill,
    'mic-preflight-text': textEl,
    'mic-select': micSelectEl,
  };
  const ctx = vm.createContext({
    document: { getElementById: (id) => nodes[id] || null },
    micSelect: micSelectEl,
    getDefaultCaptureMode: () => 'mic-and-desktop',
    isMicPreflightAvailable,
    mapRmsToMeterRatio,
    smoothMeterRatio,
    recordingState: 'idle',
    isInitializing: false,
    recordingHydrated: true,
    rendererQuitCommitted: false,
  });
  vm.runInContext(appSource.slice(start, end), ctx);

  // Repeated listening samples with identical message & device write textContent only once.
  ctx.renderMicPreflightState({ state: 'listening', active: true, level: 0.05, meterRatio: 0.4, deviceMatch: 'default', testedDeviceName: 'MacBook Pro Microphone', message: 'Listening · MacBook Pro Microphone', detailMessage: 'System default · MacBook Pro Microphone' });
  ctx.renderMicPreflightState({ state: 'listening', active: true, level: 0.12, meterRatio: 0.7, deviceMatch: 'default', testedDeviceName: 'MacBook Pro Microphone', message: 'Listening · MacBook Pro Microphone', detailMessage: 'System default · MacBook Pro Microphone' });
  assert.equal(textWrites, 1);
  assert.equal(btn.textContent, 'Stop test');
  assert.equal(btn.attrs['aria-pressed'], 'true');
  assert.equal(meterFill.style.transform, 'scaleX(0.7000)');
  assert.equal(statusEl.dataset.fallback, undefined);

  // Fallback detection sets data-fallback="true" so amber styling wins over green detected.
  ctx.renderMicPreflightState({ state: 'detected', active: true, level: 0.2, meterRatio: 0.85, deviceMatch: 'fallback', testedDeviceName: 'MacBook Pro Microphone', message: 'Sound detected · Default mic', detailMessage: 'Couldn’t verify the selected mic. Testing MacBook Pro Microphone instead.' });
  assert.equal(statusEl.dataset.state, 'detected');
  assert.equal(statusEl.dataset.fallback, 'true');
  assert.equal(btn.textContent, 'Stop test');

  // Empty selection disables Test mic with explanatory title.
  micSelectEl.value = '';
  ctx.updateMicPreflightControlsVisibility();
  assert.equal(btn.disabled, true);
  assert.equal(btn.title, 'Select a microphone first');
  assert.equal(statusEl.hidden, false, 'reserved status line stays present while mic testing is available');

  // Switching to desktop-only hides both button and reserved status line.
  ctx.getDefaultCaptureMode = () => 'desktop-only';
  ctx.updateMicPreflightControlsVisibility();
  assert.equal(btn.hidden, true);
  assert.equal(statusEl.hidden, true);
});

test('stale AudioContext.resume() settlement does not tear down a newer live mic preflight run', async () => {
  const timers = new Map();
  let nextTimerId = 1;
  let resume1Resolve;
  let ctx1Closed = 0;
  let ctx2Closed = 0;
  let stream1Stopped = 0;
  let stream2Stopped = 0;
  let runNum = 0;
  const states = [];

  const controller = createMicPreflightController({
    now: () => 0,
    setTimer: (fn) => {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimer: (id) => { timers.delete(id); },
    enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'default', label: 'Built-in Mic' }],
    getUserMedia: async () => {
      runNum += 1;
      const myRun = runNum;
      return {
        getTracks: () => [{
          kind: 'audio',
          label: `Mic ${myRun}`,
          readyState: 'live',
          stop() { if (myRun === 1) stream1Stopped += 1; else stream2Stopped += 1; },
        }],
      };
    },
    createAudioContext: () => {
      const myRun = runNum;
      return {
        state: myRun === 1 ? 'suspended' : 'running',
        createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
        createAnalyser: () => ({
          fftSize: 256,
          disconnect() {},
          getFloatTimeDomainData(buf) { buf.fill(0.1); },
        }),
        resume: () => new Promise((res) => { resume1Resolve = res; }),
        close: async () => { if (myRun === 1) ctx1Closed += 1; else ctx2Closed += 1; },
      };
    },
    onStateChange: (snap) => states.push(snap),
  });

  const p1 = controller.start({ selectedMicId: '0', selectedMicLabel: 'Built-in Mic', isSystemDefault: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof resume1Resolve, 'function', 'run 1 should be paused inside AudioContext.resume()');

  // Run 2 starts while run 1 is still awaiting resume().
  const res2 = await controller.start({ selectedMicId: '0', selectedMicLabel: 'Built-in Mic', isSystemDefault: true });
  assert.equal(res2.started, true);
  assert.equal(timers.size, 1, 'run 2 should have an active poll timer');

  // Now run 1 settles late — it must close ONLY run 1's resources and leave run 2 intact.
  resume1Resolve();
  const res1 = await p1;
  assert.equal(res1.started, false);
  assert.equal(res1.reason, 'cancelled');
  assert.equal(stream1Stopped, 1);
  assert.equal(ctx1Closed, 1);
  assert.equal(stream2Stopped, 0, 'run 2 stream must not be stopped by stale run 1');
  assert.equal(ctx2Closed, 0, 'run 2 AudioContext must not be closed by stale run 1');
  assert.equal(timers.size, 1, 'run 2 poll timer must remain scheduled');

  await controller.stop();
  assert.equal(stream2Stopped, 1);
  assert.equal(ctx2Closed, 1);
});

test('mic preflight detects unplugged microphone via ended event and readyState and guards synchronous stop inside onStateChange', async () => {
  const timers = new Map();
  let nextTimerId = 1;
  let endedListener = null;
  let stopCount = 0;
  let ctxCloseCount = 0;
  const track = {
    kind: 'audio',
    label: 'USB Mic',
    readyState: 'live',
    stop() { stopCount += 1; this.readyState = 'ended'; },
    addEventListener(type, fn) { if (type === 'ended') endedListener = fn; },
    removeEventListener(type, fn) { if (type === 'ended' && endedListener === fn) endedListener = null; },
  };
  const states = [];
  const controller = createMicPreflightController({
    now: () => 500,
    setTimer: (fn) => { const id = nextTimerId++; timers.set(id, fn); return id; },
    clearTimer: (id) => { timers.delete(id); },
    enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'default', label: 'USB Mic' }],
    getUserMedia: async () => ({ getTracks: () => [track] }),
    createAudioContext: () => ({
      state: 'running',
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createAnalyser: () => ({
        fftSize: 256,
        disconnect() {},
        getFloatTimeDomainData(buf) { buf.fill(0.0); },
      }),
      close: async () => { ctxCloseCount += 1; },
    }),
    onStateChange: (snap) => states.push(snap),
  });

  const started = await controller.start({ selectedMicId: '0', selectedMicLabel: 'USB Mic', isSystemDefault: true });
  assert.equal(started.started, true);
  assert.equal(typeof endedListener, 'function');

  // Unplugging fires track 'ended' -> transitions immediately to ERROR and clears timers/resources.
  track.readyState = 'ended';
  endedListener();
  const last = states[states.length - 1];
  assert.equal(last.state, MIC_PREFLIGHT_STATES.ERROR);
  assert.equal(last.active, false);
  assert.equal(timers.size, 0);
  assert.equal(stopCount, 1);
  assert.equal(ctxCloseCount, 1);

  // Synchronous controller.stop() inside onStateChange during sampleAnalyser must not schedule a stray timer.
  const timers2 = new Map();
  let nextId2 = 1;
  let ctrl2;
  let sampleTickSeen = false;
  ctrl2 = createMicPreflightController({
    now: () => 500,
    setTimer: (fn) => { const id = nextId2++; timers2.set(id, fn); return id; },
    clearTimer: (id) => { timers2.delete(id); },
    enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'default', label: 'USB Mic' }],
    getUserMedia: async () => ({
      getTracks: () => [{ kind: 'audio', label: 'USB Mic', readyState: 'live', stop() {} }],
    }),
    createAudioContext: () => ({
      state: 'running',
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createAnalyser: () => ({
        fftSize: 256,
        disconnect() {},
        getFloatTimeDomainData(buf) { buf.fill(0.2); },
      }),
      close: async () => {},
    }),
    onStateChange: (snap) => {
      if (snap.active && snap.level > 0 && !sampleTickSeen) {
        sampleTickSeen = true;
        void ctrl2.stop();
      }
    },
  });
  await ctrl2.start({ selectedMicId: '0', selectedMicLabel: 'USB Mic', isSystemDefault: true });
  const [firstFn] = timers2.values();
  timers2.clear();
  firstFn();
  assert.equal(sampleTickSeen, true);
  assert.equal(timers2.size, 0, 'synchronous stop() inside onStateChange must prevent scheduling a stray poll timer');
});

// The functions startRecording reads the state of the chosen engine through.
function parakeetStateSource(appSource) {
  return appSource.slice(
    appSource.indexOf('function getUntrackedParakeetSetup('),
    appSource.indexOf('function updateHomeAiAddonCTA('),
  ) + extractTopLevelFunctionSource(appSource, 'getTranscriptionRetryContext');
}

const CHOSEN_PARAKEET = {
  document: {},
  // The reminder before the first recording was seen.
  recordingReminderOpen: false,
  hasSeenRecordingReminder: () => true,
  ENGINE_QWEN3_ASR: 'qwen3-asr',
  normalizeActiveEngine: require('../../src/renderer/transcription-engine-helpers').normalizeActiveEngine,
  describeChosenEngineStatus: require('../../src/renderer/transcription-retry-helpers').describeChosenEngineStatus,
  transcriptionEnginePreferences: { activeEngine: 'parakeet' },
  qwenEngineStatus: null,
  qwenEngineOperation: null,
  qwenEngineOperationModelId: '',
  askedProcessorMoves: new Map(),
  transcriptionQueueState: { jobs: [], waitingForUser: [] },
};

test('startRecording transitions synchronously to starting before awaiting stopMicPreflight', async () => {
  const appSource = readAppSource();
  const start = appSource.indexOf('async function startRecording(');
  const end = appSource.indexOf('async function stopRecording(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  const states = [];
  let resolveStopMic;
  let stopCalledDuringState = null;
  let preflightCalled = false;

  const ctx = vm.createContext({
    askWaitingRecoveryQuestion: () => {},
    normalizeCaptureMode: (m) => m,
    getCaptureModeSources: () => ({ includeMic: true, includeDesktop: false }),
    isDesktopCaptureDisabledSelection: () => false,
    micSelect: { value: '0' },
    desktopSelect: { value: '' },
    activeCaptureMode: null,
    activeRecordingTag: null,
    selectedRecordingTag: null,
    activeRecordingAudioOnly: false,
    recordingState: 'idle',
    // Parakeet is ready, so no pre-recording prompt or status probe runs.
    parakeetPreRecordModalOpen: false,
    parakeetPreRecordCheckInFlight: false,
    parakeetEngineStatus: { status: 'ready' },
    parakeetEngineOperation: null,
    downloadsIndicatorState: { entries: {} },
    resolveParakeetRecordStatus,
    ...CHOSEN_PARAKEET,
    shouldShowPreRecordParakeetPrompt: (status) => status.status !== 'ready',
    promptParakeetBeforeRecording: () => assert.fail('Ready Parakeet must not prompt before recording'),
    startRecordingEpoch: 0,
    discardRequestedForStart: false,
    setRecordingState: (next) => { states.push(next); },
    stopMicPreflight: () => {
      stopCalledDuringState = states[states.length - 1] || null;
      return new Promise((res) => { resolveStopMic = res; });
    },
    runRecordingPreflightChecks: async () => {
      preflightCalled = true;
      return false;
    },
    addLog: () => {},
    alert: () => {},
    console,
  });
  vm.runInContext(parakeetStateSource(appSource) + appSource.slice(start, end), ctx);

  const pending = ctx.startRecording('mic-only');
  assert.deepEqual(states, ['starting'], 'recordingState must leave idle synchronously before awaiting stopMicPreflight');
  assert.equal(stopCalledDuringState, 'starting');
  assert.equal(preflightCalled, false);

  resolveStopMic();
  await pending;
  assert.equal(preflightCalled, true);
  assert.deepEqual(states, ['starting', 'idle']);
});

test('a Parakeet status check that hangs or fails never blocks Start', async () => {
  const { PRE_RECORD_STATUS_TIMEOUT_MS, readPreRecordParakeetStatus } = require('../../src/renderer/record-banner-helpers');
  assert.ok(PRE_RECORD_STATUS_TIMEOUT_MS > 0 && PRE_RECORD_STATUS_TIMEOUT_MS <= 5000);
  const appSource = readAppSource();
  const source = parakeetStateSource(appSource) + appSource.slice(
    appSource.indexOf('async function startRecording('),
    appSource.indexOf('async function stopRecording('),
  );
  for (const [label, probe, expectedPrompts] of [
    ['hanging', () => new Promise(() => {}), 0],
    ['failing', async () => { throw new Error('probe failed'); }, 0],
    ['answering', async () => ({ status: 'not-installed' }), 1],
  ]) {
    const states = [];
    let prompts = 0;
    const ctx = vm.createContext({
      normalizeCaptureMode: (m) => m,
      getCaptureModeSources: () => ({ includeMic: true, includeDesktop: false }),
      isDesktopCaptureDisabledSelection: () => false,
      micSelect: { value: '0' },
      desktopSelect: { value: '' },
      activeCaptureMode: null,
      activeRecordingTag: null,
      selectedRecordingTag: null,
      activeRecordingAudioOnly: false,
      recordingState: 'idle',
      parakeetPreRecordModalOpen: false,
      parakeetPreRecordCheckInFlight: false,
      // refreshTranscriptionEngineStatus clears the status while it re-checks.
      parakeetEngineStatus: null,
      parakeetEngineOperation: null,
      downloadsIndicatorState: { entries: {} },
      resolveParakeetRecordStatus,
      ...CHOSEN_PARAKEET,
      buildParakeetIpcOptions: (options) => options,
      readPreRecordParakeetStatus: (readStatus) => readPreRecordParakeetStatus(readStatus, 10),
      shouldShowPreRecordParakeetPrompt: (status) => Boolean(status) && status.status !== 'ready',
      promptParakeetBeforeRecording: async () => { prompts += 1; return { decision: 'cancel' }; },
      startRecordingEpoch: 0,
      discardRequestedForStart: false,
      setRecordingState: (next) => { states.push(next); },
      askWaitingRecoveryQuestion: () => {},
      runRecordingPreflightChecks: async () => false,
      addLog: () => {},
      alert: () => {},
      console,
      window: { electronAPI: { getTranscriptionEngineStatus: probe } },
    });
    vm.runInContext(source, ctx);
    await ctx.startRecording('mic-only');
    assert.equal(prompts, expectedPrompts, label);
    assert.deepEqual(states, expectedPrompts ? [] : ['starting', 'idle'], label);
    assert.equal(ctx.parakeetPreRecordCheckInFlight, false, label);
  }
});

test('the mic test follows the shown microphone when the system has another default now', () => {
  const target = (inputs, isSystemDefault = true) => {
    const { match, matchedDeviceId } = resolveMicPreflightTarget({
      selectedMicId: '0', selectedMicLabel: 'USB Mic', isSystemDefault, browserAudioInputs: inputs,
    });
    return [match, matchedDeviceId];
  };
  const usb = { kind: 'audioinput', deviceId: 'usb-1', label: 'USB Mic' };
  const nowDefault = (label) => ({ kind: 'audioinput', deviceId: 'default', label });
  assert.deepEqual(target([nowDefault('Default - USB Mic'), usb]), ['default', 'default']);
  assert.deepEqual(target([nowDefault('Default - Webcam'), usb]), ['label', 'usb-1']);
  assert.deepEqual(target([nowDefault('Default - Webcam')]), ['fallback', null], 'another one is not called the default');
});

test('Test mic opens the shown default by its name, or says that it could not', async () => {
  const input = (deviceId, label) => ({ kind: 'audioinput', deviceId, label });
  const USB = input('usb-1', 'USB Mic');
  const CAM = input('cam-1', 'Webcam');
  const CAM_IS_DEFAULT = [input('default', 'Default - Webcam'), CAM];
  const BLANK = [input('', '')];
  for (const [title, name, before, after, opened, match] of [
    ['the same default', 'USB Mic', [input('default', 'Default - USB Mic'), USB], null, ['default'], 'default'],
    ['the same default, named after permission', 'USB Mic', BLANK, [input('default', 'Default - USB Mic'), USB], ['default'], 'default'],
    ['another default', 'USB Mic', [...CAM_IS_DEFAULT, USB], null, ['usb-1'], 'label'],
    ['another default, named after permission', 'USB Mic', BLANK, [...CAM_IS_DEFAULT, USB], ['default', 'usb-1'], 'label'],
    ['another default with a longer name', 'USB Mic', BLANK, [input('default', 'Default - USB Mic Pro'), input('pro-1', 'USB Mic Pro'), USB], ['default', 'usb-1'], 'label'],
    ['two with that name', 'USB Mic', [...CAM_IS_DEFAULT, USB, input('usb-2', 'USB Mic')], null, [null], 'fallback'],
    ['two with that name, named after permission', 'USB Mic', BLANK, [...CAM_IS_DEFAULT, USB, input('usb-2', 'USB Mic')], ['default'], 'fallback'],
    ['two with that name beside a longer default', 'USB Mic', BLANK, [input('default', 'Default - USB Mic Pro'), USB, input('usb-2', 'USB Mic')], ['default'], 'fallback'],
    ['only the opened microphone tells', 'USB Mic', BLANK, BLANK, ['default'], 'fallback'],
    ['no name at all', '', BLANK, CAM_IS_DEFAULT, ['default'], 'default'],
  ]) {
    const asked = [];
    let lists = 0;
    let stopped = 0;
    const known = after || before;
    const controller = createMicPreflightController({
      enumerateDevices: async () => { lists += 1; return lists === 1 ? before : known; },
      getUserMedia: async ({ audio }) => {
        const wanted = audio.deviceId?.ideal ?? null;
        asked.push(wanted);
        const label = known.find(({ deviceId }) => deviceId === (wanted || 'default'))?.label || CAM.label;
        return { getAudioTracks: () => [{ label, getSettings: () => ({ deviceId: wanted || 'default' }) }], getTracks: () => [{ stop() { stopped += 1; } }] };
      },
      createAudioContext: () => ({
        state: 'running', close: async () => {},
        createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
        createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData: (buffer) => buffer.fill(0) }),
      }),
      setTimer: () => 1, clearTimer() {},
    });
    await controller.start({ captureMode: 'mic-only', selectedMicId: '0', selectedMicLabel: name, isSystemDefault: true });
    assert.deepEqual([asked, controller.getState().deviceMatch, stopped], [opened, match, opened.length - 1], title);
    if (match === 'fallback') assert.match(controller.getState().detailMessage, /^Couldn’t verify the selected mic\. Testing (Webcam|USB Mic Pro) instead/, title);
    await controller.stop();
  }
});

test('a part of a name that fits several microphones chooses none of them', () => {
  const target = (labels) => resolveMicPreflightTarget({
    selectedMicId: 'opaque-1', selectedMicLabel: 'USB Audio', isSystemDefault: false,
    browserAudioInputs: labels.map((label, index) => ({ kind: 'audioinput', deviceId: `d${index}`, label })),
  });
  const one = target(['USB Audio Front', 'Built-in']);
  assert.deepEqual([one.match, one.matchedDeviceId], [MIC_PREFLIGHT_MATCH.LABEL, 'd0']);
  const two = target(['USB Audio Front', 'USB Audio Rear']);
  assert.deepEqual([two.match, two.matchedDeviceId], [MIC_PREFLIGHT_MATCH.FALLBACK, null]);
});

test('a microphone that is not allowed is told as that, and another error as a general one', async () => {
  for (const [name, message] of [
    ['NotAllowedError', 'Microphone blocked · Allow access in system settings'],
    ['PermissionDeniedError', 'Microphone blocked · Allow access in system settings'],
    ['NotReadableError', 'Microphone unavailable · Try again'],
  ]) {
    const controller = createMicPreflightController({
      enumerateDevices: async () => [], createAudioContext: () => ({}), setTimer: () => 1, clearTimer() {},
      getUserMedia: async () => { throw Object.assign(new Error('refused'), { name }); },
    });
    await controller.start({ captureMode: 'mic-only', selectedMicId: '1', selectedMicLabel: 'USB Mic', isSystemDefault: false });
    assert.deepEqual([controller.getState().state, controller.getState().message], [MIC_PREFLIGHT_STATES.ERROR, message], name);
  }
});
