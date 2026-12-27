'use strict';

/**
 * Behavioral renderer tests for live recording source mute controls (Slice H-17):
 * - live Mic / Desktop mute toggling + in-flight double-click guard
 * - IPC rejection rollback + warning log
 * - window-reload hydration restoring mutedSources & desktopDegraded
 * - disabling mute buttons on stopping/cancelling and late desktop degradation
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');
const recordingStateHelpers = require('../../src/renderer/recording-state-helpers');
const {
  getIdleStatusPillText,
  getRecordButtonLabel,
} = require('../../src/renderer/transcription-activity-helpers');

const appSource = readAppSource();

function extractFn(name) {
  const fnSource = extractTopLevelFunctionSource(appSource, name);
  assert.ok(fnSource, `missing function: ${name}`);
  return fnSource;
}

function makeClassList() {
  const set = new Set();
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (name, force) => {
      if (typeof force === 'boolean') {
        if (force) set.add(name);
        else set.delete(name);
        return force;
      }
      if (set.has(name)) {
        set.delete(name);
        return false;
      }
      set.add(name);
      return true;
    },
    contains: (name) => set.has(name),
    values: () => [...set],
  };
}

function makeSvgIcon(initiallyHidden) {
  const attrs = initiallyHidden ? { hidden: '' } : {};
  // Model real Chromium SVGElement: no .hidden IDL reflection, only content attributes!
  return {
    attrs,
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    setAttribute(k, v) { attrs[k] = String(v); },
    removeAttribute(k) { delete attrs[k]; },
    toggleAttribute(k, force) {
      if (typeof force === 'boolean') {
        if (force) attrs[k] = '';
        else delete attrs[k];
        return force;
      }
      if (Object.prototype.hasOwnProperty.call(attrs, k)) {
        delete attrs[k];
        return false;
      }
      attrs[k] = '';
      return true;
    },
  };
}

function makeMuteButton() {
  const unmutedIcon = makeSvgIcon(false);
  const mutedIcon = makeSvgIcon(true);
  const actionSpan = { textContent: '' };
  const attrs = {};
  return {
    disabled: false,
    title: '',
    classList: makeClassList(),
    attrs,
    unmutedIcon,
    mutedIcon,
    actionSpan,
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k]; },
    querySelector(sel) {
      if (sel === '.icon-unmuted') return unmutedIcon;
      if (sel === '.icon-muted') return mutedIcon;
      if (sel === '.track-mute-action') return actionSpan;
      return null;
    },
  };
}

function createMuteRendererHarness({ setMuteImpl, getStateImpl } = {}) {
  const muteCalls = [];
  const visualizerMuteCalls = [];
  const logs = [];
  const messages = [];

  const micMuteBtn = makeMuteButton();
  const desktopMuteBtn = makeMuteButton();
  const micVisualizerTrackEl = { classList: makeClassList() };
  const desktopVisualizerTrackEl = { classList: makeClassList() };
  const micWaveformCanvas = {
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
  };
  const desktopWaveformCanvas = {
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
  };
  const statusIndicator = { classList: makeClassList() };
  const statusText = { textContent: 'Ready' };
  const recordingPresenceEl = { hidden: true, classList: makeClassList() };
  const recordingPresenceLabel = { textContent: 'Recording' };
  const recordingPresenceTime = { hidden: true, textContent: '00:00' };
  const recordBtn = {
    disabled: false,
    className: 'record-button idle',
    classList: makeClassList(),
    querySelector: () => ({ textContent: '' }),
  };

  const context = {
    console,
    ...recordingStateHelpers,
    closeDiscardQuestion() {},
    isCaptureEnded: () => false,
    captureEndedEpoch: null,
    getIdleStatusPillText,
    getRecordButtonLabel,
    micMuteBtn,
    desktopMuteBtn,
    micVisualizerTrackEl,
    desktopVisualizerTrackEl,
    micWaveformCanvas,
    desktopWaveformCanvas,
    statusIndicator,
    statusText,
    recordingPresenceEl,
    recordingPresenceLabel,
    recordingPresenceTime,
    recordBtn,
    timer: { textContent: '00:00' },
    recordingState: 'recording',
    activeCaptureMode: 'mic-and-desktop',
    activeRecordingSessionId: 42,
    recordingStartTime: Date.now() - 5000,
    frozenPresenceElapsedText: null,
    activeRecordingMutedSources: { mic: false, desktop: false },
    activeDesktopDegraded: false,
    muteToggleInFlight: { mic: false, desktop: false },
    recordingHydrated: true,
    rendererQuitCommitted: false,
    lastStopProgressMessage: '',
    pausedWarningShown: false,
    countdownValue: 0,
    transcriptionQueueState: {},
    audioVisualizer: {
      startedModes: [],
      start(mode) { this.startedModes.push(mode); },
      setSourceMuted(source, muted) { visualizerMuteCalls.push({ source, muted }); },
    },
    window: {
      electronAPI: {
        setRecordingSourceMute: async (opts) => {
          muteCalls.push(opts);
          if (setMuteImpl) return setMuteImpl(opts);
          return {
            success: true,
            sessionId: opts.sessionId,
            mutedSources: {
              ...context.activeRecordingMutedSources,
              [opts.source]: opts.muted,
            },
          };
        },
        getRecordingState: async () => (
          getStateImpl ? getStateImpl() : { state: 'idle' }
        ),
      },
    },
    cancelActiveCountdown: () => {},
    stopTimer: () => {},
    stopRecordingPresencePoll: () => {},
    getRecordingElapsedMs: () => 5000,
    freezePresenceClock: () => {},
    stripIpcErrorPrefix: String,
    setTranscriptMessage: (msg, isError) => messages.push([msg, isError]),
    startTimer: () => {},
    startRecordingPresencePoll: () => {},
    updateControlsState: () => {},
    updateDiscardRecordingButtonVisibility: () => {},
    updateRecordingRecoveryBanner: () => {},
    applyRecoveryPromptView: () => {},
    shouldRequeryRecoveryAfterCaptureIdle: () => false,
    queryRecordingRecoveryState: async () => {},
    formatElapsedDuration: () => '00:05',
    addLog: (msg, level = 'info') => logs.push({ msg, level }),
  };

  vm.createContext(context);
  const sources = [
    extractFn('resetActiveRecordingMuteState'),
    extractFn('applySourceMuteButtonView'),
    extractFn('syncSourceMuteControlsUI'),
    extractFn('applyAuthoritativeMuteState'),
    extractFn('toggleRecordingSourceMute'),
    extractFn('tellMuteFailed'),
    extractFn('setPausedWarning'),
    extractFn('setRecordingState'),
    extractFn('updateRecordingPresenceUI'),
    extractFn('updateButtonUI'),
    extractFn('showRecordingFromMain'),
    extractFn('hydrateRecordingStateFromMain'),
  ];
  vm.runInContext(sources.join('\n'), context);

  return {
    context,
    muteCalls,
    visualizerMuteCalls,
    logs,
    messages,
    micMuteBtn,
    desktopMuteBtn,
    micVisualizerTrackEl,
    desktopVisualizerTrackEl,
    micWaveformCanvas,
    desktopWaveformCanvas,
    statusIndicator,
    statusText,
    recordingPresenceEl,
    recordingPresenceLabel,
  };
}

test('live mute toggle updates buttons, visualizer, status pill, presence pill, and guards double-clicks', async () => {
  let resolveMicCall;
  const h = createMuteRendererHarness({
    setMuteImpl: (opts) => {
      if (opts.source === 'mic' && opts.muted) {
        return new Promise((resolve) => {
          resolveMicCall = () => resolve({
            success: true,
            sessionId: opts.sessionId,
            mutedSources: { mic: true, desktop: false },
          });
        });
      }
      return Promise.resolve({
        success: true,
        sessionId: opts.sessionId,
        mutedSources: { mic: true, desktop: true },
      });
    },
  });

  // Start mic mute; second rapid click while in-flight is ignored.
  const firstClick = h.context.toggleRecordingSourceMute('mic');
  assert.equal(h.micMuteBtn.disabled, true, 'button disabled while IPC in-flight');
  assert.equal(h.micMuteBtn.classList.contains('is-pending'), true, 'pending class applied while IPC in-flight');
  assert.equal(h.micMuteBtn.actionSpan.textContent, 'Mute mic', 'pending never predicts result');
  await h.context.toggleRecordingSourceMute('mic');
  assert.equal(h.muteCalls.length, 1, 'duplicate click blocked while in-flight');

  resolveMicCall();
  await firstClick;

  assert.equal(h.micMuteBtn.disabled, false);
  assert.equal(h.micMuteBtn.classList.contains('is-pending'), false);
  assert.equal(h.micMuteBtn.actionSpan.textContent, 'Unmute mic');
  assert.equal(h.micMuteBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(h.micMuteBtn.getAttribute('aria-label'), 'Unmute microphone');
  assert.equal(h.micMuteBtn.classList.contains('is-muted'), true);
  assert.equal(h.micMuteBtn.unmutedIcon.hasAttribute('hidden'), true);
  assert.equal(h.micMuteBtn.mutedIcon.hasAttribute('hidden'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(h.micMuteBtn.unmutedIcon, 'hidden'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(h.micMuteBtn.mutedIcon, 'hidden'), false);
  assert.equal(h.micVisualizerTrackEl.classList.contains('is-muted'), true);
  assert.equal(h.micWaveformCanvas.attrs['aria-label'], 'Microphone muted');
  assert.equal(h.statusText.textContent, 'Recording desktop audio (mic muted)\u2026');
  assert.equal(h.statusIndicator.classList.contains('muted'), false);
  assert.equal(h.recordingPresenceLabel.textContent, 'Recording · Mic muted');
  assert.equal(h.recordingPresenceEl.classList.contains('is-all-muted'), false);
  assert.deepEqual(h.visualizerMuteCalls.at(-2), { source: 'mic', muted: true });
  assert.deepEqual(h.visualizerMuteCalls.at(-1), { source: 'desktop', muted: false });

  // Now mute desktop too -> all active sources muted!
  await h.context.toggleRecordingSourceMute('desktop');
  assert.equal(h.desktopMuteBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(h.statusText.textContent, 'Recording muted (silence)\u2026');
  assert.equal(h.statusIndicator.classList.contains('muted'), true);
  assert.equal(h.recordingPresenceLabel.textContent, 'Recording · Muted');
  assert.equal(h.recordingPresenceEl.classList.contains('recording-muted'), true);
  assert.equal(h.recordingPresenceEl.classList.contains('is-all-muted'), true);

  // Entering stopping immediately disables both mute buttons.
  h.context.setRecordingState('stopping');
  assert.equal(h.micMuteBtn.disabled, true);
  assert.equal(h.desktopMuteBtn.disabled, true);
  assert.equal(h.statusIndicator.classList.contains('muted'), false);
});

test('rejected mute IPC keeps authoritative state and marks degraded desktop unavailable', async () => {
  const h = createMuteRendererHarness({
    setMuteImpl: async () => ({
      success: false,
      code: 'RECORDING_SOURCE_UNAVAILABLE',
      message: 'Desktop audio is no longer active for this recording.',
    }),
  });

  await h.context.toggleRecordingSourceMute('desktop');
  assert.equal(h.context.activeDesktopDegraded, true);
  assert.equal(h.desktopMuteBtn.disabled, true);
  assert.equal(h.desktopMuteBtn.classList.contains('is-unavailable'), true);
  assert.equal(h.desktopMuteBtn.actionSpan.textContent, 'Desktop unavailable');
  assert.equal(h.desktopMuteBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(h.desktopMuteBtn.getAttribute('aria-label'), 'Desktop audio unavailable');
  assert.deepEqual(h.messages, [['Desktop audio is no longer being recorded.', true]]);
});

test('hydrateRecordingStateFromMain restores mutedSources and desktopDegraded after reload', async () => {
  const h = createMuteRendererHarness({
    getStateImpl: async () => ({
      state: 'recording',
      sessionId: 99,
      startedAt: Date.now() - 12000,
      captureMode: 'mic-and-desktop',
      mutedSources: { mic: true, desktop: false },
      desktopDegraded: true,
    }),
  });
  h.context.recordingState = 'idle';
  h.context.activeRecordingSessionId = null;

  const ok = await h.context.hydrateRecordingStateFromMain();
  assert.equal(ok, true);
  assert.equal(h.context.recordingState, 'recording');
  assert.equal(h.micMuteBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(h.micMuteBtn.disabled, false);
  assert.equal(h.desktopMuteBtn.disabled, true);
  assert.equal(h.desktopMuteBtn.getAttribute('aria-label'), 'Desktop audio unavailable');
  assert.equal(h.statusText.textContent, 'Recording muted (silence)\u2026');
  assert.equal(h.statusIndicator.classList.contains('muted'), true);
  assert.equal(h.recordingPresenceEl.classList.contains('is-all-muted'), true);
  assert.ok(h.visualizerMuteCalls.some((c) => c.source === 'mic' && c.muted === true));
});

test('applyAuthoritativeMuteState clamps stale desktopMuted when desktopDegraded is true and app.js handles countdown degradation', () => {
  const h = createMuteRendererHarness();
  h.context.applyAuthoritativeMuteState({ mic: true, desktop: true }, { desktopDegraded: true });

  assert.equal(h.context.activeDesktopDegraded, true);
  assert.equal(h.context.activeRecordingMutedSources.mic, true);
  assert.equal(h.context.activeRecordingMutedSources.desktop, false);
  assert.equal(h.desktopMuteBtn.disabled, true);
  assert.equal(h.desktopMuteBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(h.statusText.textContent, 'Recording muted (silence)\u2026');
  assert.equal(h.statusIndicator.classList.contains('muted'), true);
  assert.equal(h.recordingPresenceEl.classList.contains('is-all-muted'), true);

  // Verify app.js wires DESKTOP_AUDIO_RESOURCE_EXHAUSTED, countdown degradation latching, and startup desktopDegraded
  assert.match(appSource, /'DESKTOP_AUDIO_RESOURCE_EXHAUSTED'/);
  assert.match(appSource, /recordingState !== 'recording' && recordingState !== 'countdown'/);
  assert.match(appSource, /recordingState === 'recording' \|\| recordingState === 'countdown'/);
  assert.match(appSource, /if \(recordingResult\?\.desktopDegraded\)/);
});

test('stale session mute settlement does not clear a newer session muteToggleInFlight flag', async () => {
  const resolvers = [];
  const h = createMuteRendererHarness({
    setMuteImpl: () => new Promise((resolve) => {
      resolvers.push(resolve);
    }),
  });

  // Session 42 starts a mic mute toggle that stays pending.
  const staleCall = h.context.toggleRecordingSourceMute('mic');
  assert.equal(h.micMuteBtn.disabled, true);

  // Session 42 ends and Session 43 starts and begins its own mic mute toggle.
  h.context.setRecordingState('idle');
  h.context.recordingState = 'recording';
  h.context.activeRecordingSessionId = 43;
  const newCall = h.context.toggleRecordingSourceMute('mic');
  assert.equal(h.micMuteBtn.disabled, true);

  // Session 42 resolves late; Session 43's button must stay disabled while its IPC is still in flight.
  resolvers[0]({ success: true, sessionId: 42, mutedSources: { mic: true, desktop: false } });
  await staleCall;
  assert.equal(h.micMuteBtn.disabled, true);

  resolvers[1]({ success: true, sessionId: 43, mutedSources: { mic: true, desktop: false } });
  await newCall;
  assert.equal(h.micMuteBtn.disabled, false);
  assert.equal(h.micMuteBtn.getAttribute('aria-pressed'), 'true');
});
