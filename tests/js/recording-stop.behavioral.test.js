'use strict';

/** What the screen shows after a stop or discard, also when it fails while main is still busy. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const RUNNING = { state: 'recording', sessionId: 4, startedAt: 5000, captureMode: 'desktop-only', mutedSources: { mic: false, desktop: true }, desktopDegraded: false };

/** A page that records session 4. `states` holds what main answers each time it is asked for its state. */
function open({ states = [], stop, cancel } = {}) {
  const asked = [];
  let poll = null;
  const loaded = loadRendererPage({
    globals: {
      confirm: () => true,
      setInterval: (tick, delay) => { if (delay === 1000) poll = tick; return 1; },
    },
    electronAPI: {
      stopRecording: async () => { if (stop instanceof Error) throw stop; return stop; },
      cancelRecording: async () => { if (cancel instanceof Error) throw cancel; return cancel; },
      getRecordingState: async () => {
        asked.push('state');
        const state = states.length > 1 ? states.shift() : states[0];
        if (state instanceof Error) throw state;
        return state;
      },
      getRecordingRecoveryState: async () => ({ status: 'idle' }),
    },
  });
  const { page, run, set } = loaded;
  for (const name of ['button-icon', 'button-text']) {
    const part = page.document.createElement('span');
    part.className = name;
    loaded.byId('record-btn').append(part);
  }
  const visualizer = [];
  const loads = [];
  page.loadMeetingHistory = async (options) => { loads.push(plain(options)); };
  set({
    recordingHydrated: true, recordingState: 'recording', activeRecordingSessionId: 4, recordingStartTime: 5000, activeCaptureMode: 'desktop-only',
    audioVisualizer: { start: (mode) => { visualizer.push(mode); }, stop() {}, setSourceMuted() {} },
  });
  return {
    ...loaded, asked, visualizer, loads, state: () => run('recordingState'),
    tick: async () => { await poll(); await settle(); },
  };
}

const LOST = new Error('Could not send stop command to recorder: EPIPE');

test('after a stop or discard that failed, a recording that still runs is shown and can be stopped', async () => {
  for (const [command, options] of [['stopRecording', { stop: LOST }], ['discardRecording', { cancel: LOST }], ['discardRecording', { cancel: { success: true } }]]) {
    const page = open({ ...options, states: [RUNNING] });
    await page.page[command]();
    assert.deepEqual([page.state(), page.asked.length, page.run('activeRecordingSessionId'), page.run('recordingStartTime')], ['recording', 1, 4, 5000], command);
    assert.deepEqual([page.visualizer, page.run('activeRecordingMutedSources.desktop')], [['desktop-only'], true]);
    assert.equal(page.byId('record-btn').disabled, false);
  }
});

test('after a stop or discard that failed, the screen stays busy until main is idle', async () => {
  for (const [command, options, busy] of [
    ['stopRecording', { stop: new Error('Recording stop timeout') }, 'stopping'],
    ['discardRecording', { cancel: new Error('Recording cancel timeout') }, 'cancelling'],
  ]) {
    // No answer keeps the screen busy as well: the microphone may still be on.
    const page = open({ ...options, states: [new Error('no answer'), { ...RUNNING, state: busy }, { state: 'idle' }] });
    await page.page[command]();
    assert.equal(page.state(), busy);
    await page.tick();
    assert.equal(page.state(), busy);
    await page.tick();
    assert.equal(page.state(), 'idle');
  }
});

test('after a stop or discard that failed, an idle main makes the screen idle', async () => {
  for (const [command, options] of [['stopRecording', { stop: LOST }], ['discardRecording', { cancel: LOST }]]) {
    const page = open({ ...options, states: [{ state: 'idle' }] });
    await page.page[command]();
    assert.deepEqual([page.state(), page.asked.length], ['idle', 1], command);
  }
});

test('a recording that could not be added to History is looked for again', () => {
  const page = open();
  let failed = null;
  Object.assign(page.page.electronAPI, { onAudioLevels() {}, onRecordingWarning() {}, onRecordingFailed: (handler) => { failed = handler; } });
  page.page.registerCleanup = () => {};
  page.page.setupCaptureEvents();
  failed({ sessionId: 4, code: 'RECORDING_HISTORY_SAVE_FAILED', message: 'Kept.' });
  assert.deepEqual([page.state(), page.loads], ['idle', [{ scan: true }]]);
  page.set({ recordingState: 'recording' });
  failed({ code: 'RECORDER_EXITED', message: 'Gone.' });
  assert.equal(page.loads.length, 1);
});
