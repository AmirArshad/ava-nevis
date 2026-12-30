'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');

test('presence poll restores capture mode when starting transitions to recording', async () => {
  const appSource = readAppSource();
  const pollSource = extractTopLevelFunctionSource(appSource, 'startRecordingPresencePoll');
  assert.ok(pollSource);
  const showSource = extractTopLevelFunctionSource(appSource, 'showRecordingFromMain');
  assert.ok(showSource);

  let intervalCallback;
  const startedModes = [];
  let muteSyncCalls = 0;
  const hydrate = new Function('window', 'audioVisualizer', 'setInterval', `
    const states = [];
    let recordingPresencePollTimer = null;
    let recordingState = 'starting';
    let activeRecordingSessionId = null;
    let recordingStartTime = null;
    let frozenPresenceElapsedText = null;
    let activeCaptureMode = 'mic-and-desktop';
    let activeRecordingMutedSources = { mic: false, desktop: false };
    let activeDesktopDegraded = false;
    function stopRecordingPresencePoll() { recordingPresencePollTimer = null; }
    function normalizeCaptureMode(value) { return value === 'desktop-only' ? value : 'mic-and-desktop'; }
    function normalizeMutedSources(v) { return { mic: Boolean(v && v.mic), desktop: Boolean(v && v.desktop) }; }
    function syncSourceMuteControlsUI() { globalThis.__muteSyncCalls = (globalThis.__muteSyncCalls || 0) + 1; }
    function takeRunningRecordLanguage() {}
    function setRecordingState(value) { states.push(value); recordingState = value; }
    function startTimer() {}
    function addLog() {}
    const console = { warn() {} };
    ${showSource}
    ${pollSource}
    return {
      start: startRecordingPresencePoll,
      snapshot: () => ({
        activeCaptureMode,
        activeRecordingSessionId,
        activeRecordingMutedSources,
        activeDesktopDegraded,
        states,
      }),
    };
  `)(
    { electronAPI: { getRecordingState: async () => ({
      state: 'recording',
      sessionId: 12,
      startedAt: 100,
      captureMode: 'desktop-only',
      mutedSources: { mic: false, desktop: true },
      desktopDegraded: false,
    }) } },
    { start: (mode) => startedModes.push(mode) },
    (callback) => { intervalCallback = callback; return 1; },
  );

  globalThis.__muteSyncCalls = 0;
  hydrate.start();
  await intervalCallback();
  muteSyncCalls = globalThis.__muteSyncCalls;
  delete globalThis.__muteSyncCalls;

  assert.deepEqual(hydrate.snapshot(), {
    activeCaptureMode: 'desktop-only',
    activeRecordingSessionId: 12,
    activeRecordingMutedSources: { mic: false, desktop: true },
    activeDesktopDegraded: false,
    states: ['recording'],
  });
  assert.deepEqual(startedModes, ['desktop-only']);
  assert.equal(muteSyncCalls, 1);
});
