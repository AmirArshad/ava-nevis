'use strict';

/** What the Record page shows and says while main and the clock do unexpected things around a recording. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const PASSED = { canStart: true, errors: [], warnings: [], warningMessage: '', errorMessage: '', permissionStatus: null };
const SAVED = { id: '7', title: 'Standup', audioPath: '/r/a.opus', transcriptionStatus: 'pending' };

const CHANNELS = ['onAudioLevels', 'onRecordingWarning', 'onRecordingFailed', 'onRecordingMuteStateChanged', 'onRecordingProgress', 'onRecordingSavedDuringQuit', 'onRecordingInitProgress'];

/** The Record page with a clock and timers that the test moves. `api` answers for main. */
function open({ api = {}, values = {}, settings = {} } = {}) {
  const clock = { wall: 1_000_000, steady: 500 };
  const timers = new Map();
  let nextTimer = 0;
  /** A channel can have more than one listener on the page. */
  const heard = Object.fromEntries(CHANNELS.map((name) => [name, []]));
  const send = Object.fromEntries(CHANNELS.map((name) => [name, (payload) => heard[name].forEach((handler) => handler(payload))]));
  const messages = [];
  const logs = [];
  const loaded = loadRendererPage({
    electronAPI: {
      ...Object.fromEntries(CHANNELS.map((name) => [name, (handler) => { heard[name].push(handler); return () => {}; }])),
      getRecordingRecoveryState: async () => ({ status: 'idle' }), listMeetings: async () => [SAVED], scanRecordings: async () => ({ added: 0 }),
      runRecordingPreflight: async () => ({ ...PASSED }),
      ...api,
    },
    globals: {
      Date: class extends Date { constructor(...args) { super(...(args.length ? args : [clock.wall])); } static now() { return clock.wall; } },
      performance: { now: () => clock.steady },
      setTimeout: (run, ms) => { nextTimer += 1; timers.set(nextTimer, { run, ms }); return nextTimer; },
      clearTimeout: (id) => { timers.delete(id); },
      setInterval: (run, ms) => { nextTimer += 1; timers.set(nextTimer, { run, ms, again: true }); return nextTimer; },
      clearInterval: (id) => { timers.delete(id); },
    },
  });
  const { page, set, run, byId, document } = loaded;
  for (const name of ['button-icon', 'button-text']) {
    const part = document.createElement('span');
    part.className = name;
    byId('record-btn').append(part);
  }
  byId('record-tab').classList.add('active');
  page.registerCleanup = () => {};
  page.showAppToast = (message, variant) => { messages.push([variant, message]); return () => {}; };
  const { addLog } = page;
  page.addLog = (text, level) => { logs.push(text); addLog(text, level); };
  page.saveSettings({ recordingReminderSeen: true, ...settings });
  page.setupCaptureEvents();
  page.setupRecordingProgressEvents();
  set({
    recordingHydrated: true, isInitializing: false, recordingState: 'idle', isFirstRecording: false, parakeetEngineStatus: { status: 'ready' },
    transcriptionEnginePreferences: { activeEngine: 'parakeet', transcriptionLanguage: 'en' },
    audioVisualizer: { start() {}, stop() {}, setSourceMuted() {}, updateLevels() {} }, ...values,
  });
  run('micSelect').value = 'alsa_input.usb-1';
  run('desktopSelect').value = 'monitor-1';
  return {
    ...loaded, clock, timers, send, messages, logs,
    state: () => run('recordingState'),
    count: (ms) => [...timers.values()].filter((timer) => timer.ms === ms).length,
    /** Runs every timer of this length once. */
    fire: async (ms) => {
      for (const [id, timer] of [...timers]) {
        if (timer.ms !== ms || !timers.has(id)) continue;
        if (!timer.again) timers.delete(id);
        void timer.run();
      }
      await settle();
    },
    /** Shows a recording of main. */
    record: (more = {}) => page.showRecordingFromMain({ sessionId: 4, startedAt: clock.wall - 5000, captureMode: 'mic-and-desktop', mutedSources: { mic: false, desktop: false }, ...more }),
    pass: (ms, { wall = ms } = {}) => { clock.steady += ms; clock.wall += wall; },
  };
}

test('an older poll does not end a new start on the screen', async () => {
  let answer;
  const page = open({ api: { getRecordingState: async () => ({ state: 'idle' }), startRecording: () => new Promise((resolve) => { answer = resolve; }) } });
  page.record();
  page.page.setRecordingState('cancelling');
  page.page.startRecordingPresencePoll();
  // Main saved it meanwhile and said so.
  page.send.onRecordingSavedDuringQuit({ sessionId: 4, audioPath: '/r/a.opus', duration: 5, message: 'Saved.' });
  await settle();
  assert.equal(page.state(), 'idle');
  const polls = page.count(1000);
  void page.page.startRecording('mic-only');
  assert.equal(page.state(), 'starting');
  await page.fire(1000);
  assert.notEqual(page.state(), 'idle');
  assert.equal(polls, 0, 'the poll ended with the recording');
  answer({ success: true, sessionId: 5, startedAt: page.clock.wall });
  await settle();
  assert.equal(page.state(), 'recording');
});

test('a poll asks main until the page is idle, and no longer', async () => {
  let asked = 0;
  const states = [{ state: 'stopping' }, { state: 'idle' }];
  const page = open({ api: { getRecordingState: async () => { asked += 1; return states.shift(); } } });
  page.record();
  page.page.stopTimer();
  page.page.setRecordingState('stopping');
  page.page.startRecordingPresencePoll();
  await page.fire(1000);
  assert.deepEqual([page.state(), page.count(1000)], ['stopping', 1]);
  await page.fire(1000);
  assert.deepEqual([page.state(), page.count(1000), asked], ['idle', 0, 2]);

  // Another answer has shown the recording again meanwhile.
  page.page.setRecordingState('stopping');
  page.page.startRecordingPresencePoll();
  page.set({ recordingState: 'recording' });
  await page.fire(1000);
  assert.deepEqual([page.count(1000), asked], [0, 2]);
});

test('news of the recording before does not end or change a start, and is only logged', async () => {
  for (const state of ['starting', 'countdown']) {
    const page = open();
    page.record();
    page.page.setRecordingState('idle');
    page.page.createStartAttempt();
    page.page.setRecordingState(state);
    const before = page.byId('status-text').textContent;
    page.send.onRecordingFailed({ sessionId: 4, code: 'RECORDER_EXITED', message: 'Gone.' });
    page.send.onRecordingWarning({ sessionId: 4, code: 'LOW', level: 'warning', message: 'Disk is slow.', alert: true });
    assert.deepEqual([page.state(), page.messages, page.byId('status-text').textContent], [state, [], before], state);
    assert.deepEqual(page.logs.slice(-2), ['From the recording before: Gone.', 'From the recording before: Disk is slow.']);
    // A failure of this start, whose number the page does not know yet, still ends it.
    page.send.onRecordingFailed({ sessionId: 5, code: 'RECORDER_EXITED', message: 'Gone.' });
    assert.equal(page.state(), 'idle');
  }
});

test('the length goes on when the clock of the computer is set, and stays where Stop was pressed', async () => {
  let stop;
  const page = open({ api: { stopRecording: () => new Promise((resolve) => { stop = resolve; }) } });
  const shown = () => [page.byId('timer').textContent, page.byId('recording-presence-time').textContent];
  page.record();
  assert.deepEqual(shown(), ['00:05', '00:05']);
  for (const [wall, text] of [[1000, '00:06'], [-600_000, '00:07'], [3_600_000, '00:08']]) {
    page.pass(1000, { wall });
    await page.fire(1000);
    assert.deepEqual(shown(), [text, text]);
  }
  page.pass(1000, { wall: -900_000 });
  const stopped = page.page.stopRecording();
  await settle();
  assert.equal(page.count(1000), 0, 'nothing counts on while it is saved');
  page.pass(20_000);
  page.page.updateRecordingPresenceUI();
  assert.equal(page.byId('recording-presence-time').textContent, '00:09');
  stop({ success: true, alreadyPersistedForQuit: true, audioPath: '/r/a.opus' });
  await stopped;
  // The next recording starts from its own beginning.
  page.record({ sessionId: 5, startedAt: page.clock.wall - 2000 });
  assert.deepEqual(shown(), ['00:02', '00:02']);
});

test('the state at the top right is written only when its word changes', async () => {
  const page = open();
  const label = page.byId('recording-presence-label');
  const written = [];
  let text = '';
  Object.defineProperty(label, 'textContent', { get: () => text, set: (value) => { text = value; written.push(value); } });
  page.record();
  const first = written.length;
  for (let second = 0; second < 3; second += 1) { page.pass(1000); await page.fire(1000); }
  assert.deepEqual([first, written.length], [1, 1]);
  assert.equal(page.byId('recording-presence-time').textContent, '00:08');
  page.page.setRecordingState('stopping');
  assert.equal(written.length, 2);
});

test('a state that main could not tell is asked for again until it is known', async () => {
  const states = [new Error('no answer'), new Error('no answer'), { state: 'idle' }];
  let asked = 0;
  const page = open({ values: { recordingHydrated: false }, api: { getRecordingState: async () => { asked += 1; const state = states.shift(); if (state instanceof Error) throw state; return state; } } });
  page.page.setupEventListeners = () => {};
  await page.page.ensureRecordingHydration();
  assert.equal(page.byId('status-text').textContent, 'Recording state not known. Restart AvaNevis.');
  assert.equal(page.run('recordingHydrated'), false);
  await page.fire(5000);
  assert.deepEqual([asked, page.run('recordingHydrated')], [2, false]);
  await page.fire(5000);
  await settle();
  assert.deepEqual([asked, page.run('recordingHydrated'), page.byId('record-btn').disabled, page.count(5000)], [3, true, false, 0]);
  assert.notEqual(page.byId('status-text').textContent, 'Recording state not known. Restart AvaNevis.');
  assert.equal(page.logs.filter((line) => line.startsWith('Could not confirm whether')).length, 1);
});

test('a mute that main refuses, and devices, a cancel or a resume that fail, are said in one sentence', async () => {
  const lost = new Error("Error invoking remote method 'x': Error: EPIPE");
  const mic = (muted) => async (page) => { page.set({ activeRecordingMutedSources: { mic: !muted, desktop: false } }); await page.page.toggleRecordingSourceMute('mic'); };
  for (const [name, api, act, sentence] of [
    ['mute refused', { setRecordingSourceMute: async () => ({ success: false, message: 'no' }) }, mic(true), 'The microphone could not be muted and may still be recorded. Try again.'],
    ['mute not answered', { setRecordingSourceMute: async () => { throw lost; } }, mic(true), 'The microphone could not be muted and may still be recorded. Try again.'],
    ['unmute refused', { setRecordingSourceMute: async () => ({ success: false }) }, mic(false), 'The microphone could not be unmuted and may still be silent. Try again.'],
    ['desktop is gone', { setRecordingSourceMute: async () => ({ success: false, code: 'RECORDING_SOURCE_UNAVAILABLE' }) }, (page) => page.page.toggleRecordingSourceMute('desktop'), 'Desktop audio is no longer being recorded.'],
    ['devices', { getAudioDevices: async () => { throw lost; } }, (page) => page.page.loadAudioDevices({ refresh: true }), 'The audio devices could not be read. Select Refresh Devices to try again.'],
    ['cancel refused', { cancelPendingTranscription: async () => ({ success: false, message: 'no' }) }, (page) => page.page.cancelActivityTranscription('7'), 'The transcription could not be cancelled. Try again.'],
    ['cancel not answered', { cancelPendingTranscription: async () => { throw lost; } }, (page) => page.page.cancelActivityTranscription('7'), 'The transcription could not be cancelled. Try again.'],
    ['resume', { resumePendingTranscriptions: async () => { throw lost; } }, (page) => page.page.resumePendingTranscriptionsFromBanner(), 'The waiting transcriptions could not be started. Try again.'],
  ]) {
    const page = open({ api });
    page.record();
    await act(page);
    await settle();
    assert.deepEqual(page.messages, [['error', sentence]], name);
  }
});

test('waiting transcriptions cannot be started during a countdown', () => {
  const page = open({ values: { meetings: [SAVED] } });
  const usable = (state) => { page.set({ recordingState: state }); page.page.updateResumePendingBanner(); return !page.byId('resume-pending-btn').disabled; };
  const idle = usable('idle');
  assert.deepEqual([idle, ...['starting', 'countdown', 'recording', 'stopping', 'cancelling'].map(usable)], [true, false, false, false, false, false]);
});

test('a key that is still held does not answer the question about the engine', async () => {
  const starts = [];
  const page = open({ values: { parakeetEngineStatus: { status: 'not-installed' } }, api: { startRecording: async (request) => { starts.push(plain(request)); return { success: true, sessionId: 5, startedAt: 1 }; } } });
  const modal = page.byId('parakeet-pre-record-modal');
  void page.page.startRecording('mic-only');
  await settle();
  assert.equal(page.run('parakeetPreRecordModalOpen'), true);
  const key = (repeat) => { let stopped = false; modal.fire('keydown', { key: 'Enter', repeat, preventDefault: () => { stopped = true; } }); return stopped; };
  assert.deepEqual([key(true), key(false)], [true, false], 'only a new press reaches the button');
  assert.equal(page.run('parakeetPreRecordModalOpen'), true);
  page.byId('parakeet-pre-record-audio-only-btn').click();
  await settle();
  assert.deepEqual(starts.map(({ audioOnly }) => audioOnly), [true]);
});

const SELECTION = { engine: 'parakeet', language: 'de' };

test('a stop hands main the file, its length, its tag and what went wrong', async () => {
  for (const [options, tag, rest] of [
    [{ stopErrorNote: 'Desktop audio was lost.' }, 'lecture', { tag: 'lecture', transcriptionErrorNote: 'Desktop audio was lost.' }],
    [{ skipTranscription: true }, null, { transcriptionErrorNote: '', skipTranscription: true }],
  ]) {
    const sent = [];
    const page = open({
      values: { currentAudioFile: '/r/a.opus', currentRecordingDurationSeconds: 61, activeRecordingTranscriptionSelection: SELECTION, activeRecordingTag: tag, recordingState: 'stopping' },
      api: { finalizeRecordingTranscription: async (request) => { sent.push(plain(request)); return { success: true, enqueued: true, meeting: SAVED }; } },
    });
    await page.page.transcribeAudio(options);
    assert.deepEqual(sent, [{ audioPath: '/r/a.opus', duration: 61, language: 'de', modelSize: 'Parakeet v3', transcriptionSelection: SELECTION, ...rest }]);
  }
});

test('the checks before a recording name what will be recorded, can stop it, and ask about a warning', async () => {
  for (const [name, given, answer, passes, alerts, asks, opened] of [
    ['all is well', {}, true, true, [], [], []],
    ['refused', { canStart: false, errorMessage: 'No microphone.' }, true, false, ['No microphone.'], [], []],
    ['refused without a reason', { canStart: false }, true, false, ['Recording checks failed.'], [], []],
    ['a warning, and the person says no', { warningMessage: 'Low space.' }, false, false, [], ['Low space.'], []],
    ['a warning, and the person goes on', { warningMessage: 'Low space.' }, true, true, [], ['Low space.'], []],
    ['macOS does not allow the microphone', { canStart: false, permissionStatus: { missingMicrophone: true, settingsTarget: 'microphone' } }, false, false, [], ['Microphone'], []],
    ['macOS does not allow it, and the person opens its settings', { canStart: false, permissionStatus: { missingMicrophone: true, settingsTarget: 'microphone' } }, true, false, [], ['Microphone'], ['microphone']],
  ]) {
    const said = { alerts: [], asks: [], opened: [], requests: [] };
    const { page } = open({ api: {
      runRecordingPreflight: async (request) => { said.requests.push(plain(request)); return { ...PASSED, ...given }; },
      openSystemSettings: (pane) => { said.opened.push(pane); },
    } });
    page.alert = (text) => { said.alerts.push(text); };
    page.confirm = (text) => { said.asks.push(given.permissionStatus ? /Grant (\w+) access/.exec(text)[1] : text); return answer; };
    assert.equal(await page.runRecordingPreflightChecks({ micId: 'alsa_input.usb-1', desktopId: 'monitor-1', captureMode: 'mic-only' }, () => false), passes, name);
    assert.equal(said.requests.length, 1);
    assert.deepEqual([said.requests[0].micId, said.requests[0].captureMode], ['alsa_input.usb-1', 'mic-only']);
    assert.deepEqual([said.alerts, said.asks, said.opened], [alerts, asks, opened], name);
  }
});

const LOST = { code: 'DESKTOP_ONLY_SOURCE_LOST', level: 'error', message: 'Lost.' };
const SAVING = 'Desktop audio was lost. Saving the recording…';

test('a source that is lost before main answers the start is shown when that start succeeds, without a clock or meters', async () => {
  for (const [title, lostSession, first, expected] of [
    ['this session', 5, null, [SAVING, false, 0, 0]],
    ['another session', 4, null, ['Recording desktop audio only…', true, 1, 1]],
    ['the first attempt', 5, { success: false, sessionId: 5, message: 'It is busy.' }, ['Recording desktop audio only…', true, 1, 1]],
  ]) {
    const answers = [];
    let meters = 0;
    const page = open({
      api: { startRecording: () => new Promise((resolve) => { answers.push(resolve); }) },
      values: { audioVisualizer: { start() { meters += 1; }, stop() {}, setSourceMuted() {}, updateLevels() {} } },
    });
    const starting = page.page.startRecording('desktop-only');
    for (let turn = 0; turn < 4; turn += 1) await settle();
    page.send.onRecordingWarning({ sessionId: lostSession, ...LOST });
    assert.equal(page.state(), 'countdown', title);
    if (first) {
      answers[0](first);
      await settle();
      await page.fire(1000);
      for (let turn = 0; turn < 4; turn += 1) await settle();
    }
    answers.at(-1)({ success: true, sessionId: 5, startedAt: page.clock.wall });
    await starting;
    const ended = page.page.isCaptureEnded();
    assert.deepEqual([
      page.byId('status-text').textContent, page.byId('status-indicator').classList.contains('recording'),
      meters, page.count(1000) + page.count(500) + page.count(250) > 0 ? 1 : 0,
    ], expected, title);
    assert.deepEqual([page.state(), ended, page.byId('record-btn').disabled, page.page.getRecordingEndReason()], ['recording', !expected[1], false, ended ? LOST.code : ''], title);
  }
});

test('nothing shows a recording as live again after its only source was lost, and Stop stays', async () => {
  let quit;
  let asked = 0;
  const page = open({ api: {
    onAppQuitProgress: (handler) => { quit = handler; return () => {}; },
    getRecordingTimeLeft: async () => { asked += 1; return { success: false }; },
  } });
  page.record({ captureMode: 'desktop-only' });
  await settle();
  page.send.onRecordingWarning({ sessionId: 4, ...LOST });
  const before = asked;
  const shown = () => [page.byId('status-text').textContent, page.byId('status-indicator').classList.contains('recording'), page.byId('record-btn').disabled];
  assert.deepEqual(shown(), [SAVING, false, false]);
  quit({ code: 'QUITTING' });
  assert.deepEqual(shown(), [SAVING, false, true]);
  quit({ code: 'QUIT_CANCELLED' });
  assert.deepEqual(shown(), [SAVING, false, false]);
  page.document.hidden = true;
  page.document.fire('visibilitychange', {});
  page.document.hidden = false;
  page.document.fire('visibilitychange', {});
  await settle();
  assert.equal(asked, before, 'the time left is not asked for');
  page.page.setRecordingState('idle');
  await settle();
  assert.equal(asked, before + 1);
});
