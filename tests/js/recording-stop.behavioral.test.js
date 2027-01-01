'use strict';

/**
 * What the screen shows after a stop or discard, also when it fails while main is still busy, and
 * what the user is told when a recording fails or loses a source.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const RUNNING = { state: 'recording', sessionId: 4, startedAt: 5000, captureMode: 'desktop-only', mutedSources: { mic: false, desktop: true }, desktopDegraded: false };

/** A page that records session 4. `states` holds what main answers each time it is asked for its state. */
function open({ states = [], stop, cancel } = {}) {
  const asked = [];
  let poll = null;
  let discarding = false;
  const loaded = loadRendererPage({
    globals: {
      setInterval: (tick, delay) => { if (delay === 1000) poll = tick; return 1; },
    },
    electronAPI: {
      stopRecording: async () => { if (stop instanceof Error) throw stop; return stop; },
      cancelRecording: async () => { if (cancel instanceof Error) throw cancel; return cancel; },
      getRecordingState: async () => {
        // Before it discards, the page checks that the recording still runs.
        if (discarding) { discarding = false; return RUNNING; }
        asked.push('state');
        const state = states.length > 1 ? states.shift() : states[0];
        if (state instanceof Error) throw state;
        return state;
      },
      getRecordingRecoveryState: async () => ({ status: 'idle' }),
    },
  });
  const { page, run, set } = loaded;
  page.showQuestionDialog = async () => { discarding = true; return 'discard'; };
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

/** The page while it records, with the handlers of its events and every toast it shows. */
function watch(options) {
  const page = open(options);
  const send = {};
  const toasts = [];
  for (const name of ['onAudioLevels', 'onRecordingWarning', 'onRecordingFailed', 'onRecordingMuteStateChanged', 'onRecordingProgress', 'onRecordingSavedDuringQuit', 'onRecordingInitProgress']) {
    page.page.electronAPI[name] = (handler) => { send[name] = handler; };
  }
  page.page.registerCleanup = () => {};
  const { showAppToast } = page.page;
  page.page.showAppToast = (message, variant, ...rest) => {
    showAppToast(message, variant, ...rest);
    // The sentences only: the raw text behind Details is not what is said.
    toasts.push([variant, page.byId('app-toast').querySelectorAll('.app-toast-text').map((text) => text.textContent).join('')]);
  };
  page.page.setupCaptureEvents();
  page.page.setupRecordingProgressEvents();
  page.run('audioVisualizer').updateLevels = () => {};
  return { ...page, send, toasts };
}

test('a failed recording and a lost source are shown once, and small warnings only go to the log', () => {
  const page = watch();
  page.send.onRecordingWarning({ sessionId: 4, code: 'SMALL', message: 'Small.' });
  assert.deepEqual(page.toasts, []);
  page.send.onRecordingWarning({ sessionId: 4, code: 'MIC_NO_DATA', message: 'No microphone audio.', help: 'Check the microphone.', alert: true });
  assert.deepEqual(page.toasts.splice(0), [['warning', 'No microphone audio. Check the microphone.']]);
  // Main sends a warning and the failure for one event.
  page.send.onRecordingWarning({ sessionId: 4, code: 'RECORDER_EXITED', level: 'error', message: 'It ended.' });
  page.send.onRecordingFailed({ sessionId: 4, code: 'RECORDER_EXITED', message: 'It ended.' });
  assert.deepEqual(page.toasts, [['error', 'Recording failed. The recorder stopped unexpectedly.']]);
  assert.ok(page.byId('progress-log').textContent.includes('Recording failed. The recorder stopped unexpectedly. It ended.'));
});

test('a failed stop says whether the recording still runs or its audio may be recovered', async () => {
  const lost = 'The recording could not be saved.';
  const hint = 'AvaNevis will check whether the audio can be recovered. If it can, you’ll see Recover here.';
  for (const [options, expected, logged = expected] of [
    [{ stop: new Error("Error invoking remote method 'stop-recording': Error: Could not send stop command to recorder: EPIPE"), states: [RUNNING] },
      'The recording could not be stopped and is still running. Try again.', 'The recording could not be stopped and is still running. Try again. Could not send stop command to recorder: EPIPE'],
    [{ stop: new Error(`Recording stopped with exit code 1: \n${'x'.repeat(5000)}`), states: [{ state: 'idle' }] }, `${lost} The recorder stopped unexpectedly. ${hint}`, `${lost} The recorder stopped unexpectedly. ${hint} Recording stopped with exit code 1:`],
    [{ stop: { success: false, code: 'CAPTURE_FINALIZE_FAILED', message: 'Disk full.' } }, `${lost} ${hint}`, `${lost} ${hint} Disk full.`],
    [{ stop: { success: true } }, `${lost} No audio file was found. ${hint}`],
  ]) {
    const page = watch(options);
    await page.page.stopRecording();
    assert.deepEqual(page.toasts, [['error', expected]]);
    assert.ok(page.byId('progress-log').textContent.includes(logged), logged);
  }
});

test('a recording that ended early is shown as saved', () => {
  const page = watch();
  page.send.onRecordingWarning({ sessionId: 4, code: 'DESKTOP_ONLY_SOURCE_LOST', level: 'error', message: 'Lost.' });
  assert.equal(page.byId('status-text').textContent, 'Desktop audio was lost. Saving the recording…');
  page.send.onRecordingSavedDuringQuit({ audioPath: '/r/a.opus', message: 'Ended early. Saved.', alert: true });
  assert.deepEqual([page.toasts, page.state(), page.loads], [[['warning', 'Ended early. Saved.']], 'idle', [{ scan: true }]]);
});

test('what happens while the user is elsewhere is shown when they come back', () => {
  const page = watch();
  page.page.document.hasFocus = () => false;
  page.send.onRecordingWarning({ sessionId: 4, message: 'No microphone audio.', alert: true });
  page.send.onRecordingFailed({ sessionId: 4, message: 'It ended.' });
  page.toasts.length = 0;
  page.page.document.hasFocus = () => true;
  page.page.fire('focus');
  // The error stayed open. The warning had made room for it, and is shown under it.
  assert.deepEqual(page.toasts.splice(0), [['warning', 'Recording failed.No microphone audio.']]);
  page.page.listeners = page.page.listeners.filter((entry) => !entry.options?.once);
  page.send.onRecordingFailed({ message: 'Again.' });
  assert.equal(page.toasts.length, 1);
});

test('the paused warning goes when sound returns or the recording ends, and leaves no colour behind', () => {
  const colour = (page) => page.byId('status-indicator').style.backgroundColor || '';
  const lost = { sessionId: 4, type: 'heartbeat_lost', message: 'No audio.', alert: true };
  const back = watch();
  back.page.syncSourceMuteControlsUI();
  const normal = back.byId('status-text').textContent;
  back.send.onRecordingWarning(lost);
  assert.deepEqual([back.byId('status-text').textContent, colour(back)], ['Warning: Recording may be paused', 'var(--warn)']);
  back.send.onAudioLevels({ sessionId: 4, mic: 0, desktop: 0 });
  assert.deepEqual([back.byId('status-text').textContent, colour(back)], [normal, '']);

  const ended = watch();
  ended.send.onRecordingWarning(lost);
  ended.send.onRecordingFailed({ sessionId: 4, message: 'It ended.' });
  assert.deepEqual([ended.state(), colour(ended)], ['idle', '']);
});

test('a recording that could not be queued for transcription says so', async () => {
  const page = watch({ stop: { success: true, audioPath: '/r/a.opus', duration: 3 } });
  page.page.electronAPI.finalizeRecordingTranscription = async () => ({ success: false, code: 'TRANSCRIPTION_FAILED', error: 'Queue is closed.' });
  page.set({ activeRecordingTranscriptionSelection: { engine: 'parakeet', language: 'en' } });
  await page.page.stopRecording();
  assert.deepEqual(page.toasts, [['error', 'The recording could not be queued for transcription.']]);
  assert.ok(page.byId('progress-log').textContent.includes('The recording could not be queued for transcription. Queue is closed.'));
});

test('a recording that was not added to History is shown again once main has stored its request', async () => {
  const order = [];
  const watched = (options) => {
    const page = watch(options);
    page.page.loadMeetingHistory = async (load) => { order.push(plain(load)?.scan ? 'scan' : 'load'); };
    page.page.electronAPI.resumePendingTranscriptions = async () => { order.push('resume'); };
    return page;
  };
  const unsaved = watched({ stop: { success: true, audioPath: '/r/a.opus', duration: 3 } });
  unsaved.page.electronAPI.finalizeRecordingTranscription = async () => ({ success: false, code: 'PENDING_MEETING_PERSIST_FAILED', error: 'Failed to save meeting: Traceback (most recent call last):\n  File "/private/x.py", line 1\nPermissionError' });
  unsaved.set({ activeRecordingTranscriptionSelection: { engine: 'parakeet', language: 'en' } });
  await unsaved.page.stopRecording();
  await settle();
  assert.deepEqual(order.splice(0), ['scan', 'resume', 'load']);
  assert.deepEqual(unsaved.toasts, [['error', 'Recording was saved on disk, but could not be added to Library yet. Scanning for it now.']]);

  // It ended by itself, and the user pressed Stop while main was still adding it.
  const ended = watched({ stop: { success: false, code: 'RECORDING_HISTORY_SAVE_FAILED', message: 'Not added.' } });
  await ended.page.stopRecording();
  await settle();
  assert.deepEqual([order.splice(0), ended.state(), ended.toasts], [['scan', 'resume', 'load'], 'idle', [['error', 'Not added.']]]);

  watched().send.onRecordingFailed({ sessionId: 4, code: 'RECORDING_HISTORY_SAVE_FAILED', message: 'Not added.' });
  await settle();
  assert.deepEqual(order, ['scan', 'resume', 'load']);
});

test('lost desktop audio and an error during the countdown show no text of an exception', () => {
  const help = 'Desktop audio capture failed. The saved file will contain microphone audio only.';
  const message = 'Desktop audio recording failed: [Errno -9999] Unanticipated host error. Continuing with microphone audio only.';
  const page = watch();
  page.send.onRecordingWarning({ sessionId: 4, code: 'DESKTOP_RECORDING_FAILED', level: 'warning', message, help, alert: true });
  assert.deepEqual(page.toasts, [['warning', help]]);
  assert.ok(page.byId('progress-log').textContent.includes(message));

  const starting = watch();
  starting.set({ recordingState: 'countdown' });
  starting.byId('status-text').textContent = 'Preparing…';
  starting.send.onRecordingWarning({ sessionId: 4, code: 'MIC_START_FAILED', level: 'error', message: 'Failed to open microphone stream (device 3): [Errno -9996]' });
  assert.equal(starting.byId('status-text').textContent, 'Preparing…');
  starting.send.onRecordingWarning({ sessionId: 4, code: 'MIC_WARMING', level: 'warning', message: 'The microphone is still starting.' });
  assert.equal(starting.byId('status-text').textContent, 'The microphone is still starting.');
});

test('after the only source of a recording is lost, nothing goes on as if it records, and its end is still told', async () => {
  const LOST_SOURCE = { sessionId: 4, code: 'DESKTOP_ONLY_SOURCE_LOST', level: 'error', message: 'Lost.' };
  const lose = () => {
    const page = watch({ states: [{ ...RUNNING, state: 'stopping' }], stop: { success: false, code: 'RECORDER_EXITED', message: 'It ended.' } });
    const ticks = new Map();
    page.page.setInterval = (tick) => { ticks.set(ticks.size + 1, tick); return ticks.size; };
    page.page.clearInterval = (id) => ticks.delete(id);
    const visualizer = [];
    page.set({ recordingStartTime: Date.now() - 65000, audioVisualizer: { start() {}, stop: () => visualizer.push('stop'), updateLevels: () => visualizer.push('levels'), setSourceMuted() {} } });
    page.page.updateDiscardRecordingButtonVisibility();
    page.page.startTimer();
    assert.deepEqual([page.run('discardRecordingBtn').hidden, page.byId('timer').textContent], [false, '01:05']);
    page.send.onRecordingWarning(LOST_SOURCE);
    return { ...page, ticks, visualizer };
  };

  const page = lose();
  page.run('recordingStartTime -= 10000');
  for (const tick of page.ticks.values()) tick();
  page.send.onAudioLevels({ sessionId: 4 });
  page.page.updateRecordingPresenceUI();
  assert.deepEqual([page.byId('timer').textContent, page.visualizer], ['01:05', ['stop']], 'the time and the levels stand still');
  assert.deepEqual([page.run('recordingPresenceLabel').textContent, page.run('recordingPresenceTime').textContent], ['Finishing recording…', '01:05']);
  assert.equal(page.page.getLiveActivity().status, 'saving');
  assert.equal(page.run('discardRecordingBtn').hidden, true);
  await page.page.discardRecording();
  assert.equal(page.state(), 'recording', 'a discard does not ask about a recording that has ended');
  assert.equal(page.byId('status-text').textContent, 'Desktop audio was lost. Saving the recording…');
  // The save fails: main says so, and the page tells it.
  page.send.onRecordingFailed({ sessionId: 4, code: 'RECORDER_EXITED', message: 'It ended.' });
  assert.deepEqual([page.state(), page.toasts], ['idle', [['error', 'Recording failed. Desktop audio was lost.']]]);

  // Stop still works meanwhile, and the next recording is shown as usual.
  const stopped = lose();
  assert.equal(stopped.byId('record-btn').disabled, false);
  await stopped.page.stopRecording();
  assert.equal(stopped.state(), 'idle');
  stopped.page.showRecordingFromMain({ ...RUNNING, sessionId: 5 });
  assert.deepEqual([stopped.page.getLiveActivity().status, stopped.run('discardRecordingBtn').hidden], ['recording', false]);
});
