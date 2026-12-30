'use strict';

/**
 * The recording time left in the head of the Record card and the alert for storage that is almost
 * full: when the page asks main, which answers count, and that no number outlives its moment.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const ALERT = (time) => `Storage is almost full. ${time}. If storage runs out, the recording ends early or cannot be saved. The audio so far stays on this computer.`;
const before = (secondsLeft, more = {}) => ({ success: true, secondsLeft, level: null, sessionId: null, ...more });
const during = (secondsLeft, level = null, sessionId = 4) => ({ success: true, secondsLeft, level, sessionId });

/** `requests` holds each call with its open reply. Timers run only by tick(). */
function open({ call = true, hydrated = true } = {}) {
  const requests = [];
  const timers = new Map();
  const send = {};
  let nextTimer = 1;
  const electronAPI = { ...(call ? { getRecordingTimeLeft: (options) => new Promise((resolve, reject) => { requests.push({ options: plain(options), resolve, reject }); }) } : {}) };
  // A channel can have more than one listener on the page; a message reaches each of them, as in the app.
  const handlers = {};
  for (const name of ['onAudioLevels', 'onRecordingWarning', 'onRecordingFailed', 'onRecordingMuteStateChanged']) {
    handlers[name] = [];
    electronAPI[name] = (handler) => { handlers[name].push(handler); return () => {}; };
    send[name] = (payload) => handlers[name].forEach((handler) => handler(payload));
  }
  const loaded = loadRendererPage({ electronAPI, globals: {
    setTimeout: (run, delay) => { timers.set(nextTimer, { run, delay }); return nextTimer++; },
    clearTimeout: (id) => { timers.delete(id); },
  } });
  const { page, byId, set, run, document } = loaded;
  for (const name of ['button-icon', 'button-text']) {
    const part = document.createElement('span');
    part.className = name;
    byId('record-btn').append(part);
  }
  page.registerCleanup = () => {};
  page.showAppToast = () => {};
  page.setupCaptureEvents();
  set({ recordingHydrated: hydrated, isInitializing: false, recordingState: 'initializing', audioVisualizer: { start() {}, stop() {}, setSourceMuted() {}, updateLevels() {} } });
  const lines = () => page.ensureRecordCardLines();
  const own = () => [...timers].filter(([, { delay }]) => [1000, 30000, 60000].includes(delay));
  return {
    ...loaded, requests, send, lines,
    head: () => lines().timeLeft.textContent,
    alert: () => lines().storage.textContent,
    /** The delays of the timers that are set. */
    delays: () => own().map(([, { delay }]) => delay),
    tick: async () => { for (const [id, { run: done }] of own()) { timers.delete(id); done(); } await settle(); },
    state: async (state, session = state === 'recording' ? 4 : undefined) => {
      if (session !== undefined) set({ activeRecordingSessionId: session });
      page.setRecordingState(state);
      await settle();
    },
    /** Answers the newest request, or the one at `index`. */
    answer: async (reply, index = requests.length - 1) => { requests[index].resolve(reply); await settle(); },
    fail: async () => { requests.at(-1).reject(new Error('gone')); await settle(); },
    warn: async (fields) => { send.onRecordingWarning({ type: 'disk_space', message: 'Less than 2 GB is available.', sessionId: 4, ...fields }); await settle(); },
    hide: async (hidden) => { document.hidden = hidden; document.fire('visibilitychange'); await settle(); },
    mode: async (defaultCaptureMode) => { page.saveSettings({ defaultCaptureMode }); document.fire('change'); await settle(); },
    /** Chooses a device, as the lists in Settings do. */
    choose: async (list, value) => { byId(list).value = value; document.fire('change'); await settle(); },
    stored: () => run('recordingState'),
  };
}

/** A page that shows `reply` for the state. */
async function showing(state, reply) {
  const page = open();
  await page.state(state);
  await page.answer(reply);
  return page;
}

test('before a start the time left of the button\'s mode and devices stands in the head, and is asked for once a minute', async () => {
  const page = open();
  page.byId('mic-select').value = '3';
  page.byId('desktop-select').value = 'alsa_output.usb.monitor';
  await page.state('idle');
  assert.deepEqual(page.requests.map(({ options }) => options), [{ captureMode: 'mic-and-desktop', micId: '3', loopbackId: 'alsa_output.usb.monitor' }]);
  assert.equal(page.head(), '');
  await page.answer(before(22000));
  assert.deepEqual([page.head(), page.alert(), page.delays()], ['About 6 hours of recording time available', '', [60000]]);
  await page.tick();
  assert.equal(page.head(), 'About 6 hours of recording time available', 'it stays until the next answer');
  await page.answer(before(3000));
  assert.deepEqual([page.head(), page.requests.length, page.delays()], ['About 50 minutes of recording time available', 2, [60000]]);
  // Nothing is recorded, so nothing can be lost.
  await page.tick();
  await page.answer(before(100, { level: 'critical' }));
  assert.deepEqual([page.head(), page.alert(), page.byId('record-btn').disabled], ['About 1 minute of recording time available', '', false]);
});

test('nothing is asked before it is known whether something is being recorded', async () => {
  const page = open({ hydrated: false });
  await page.state('idle');
  assert.deepEqual([page.requests.length, page.delays()], [0, [1000]]);
  await page.tick();
  assert.equal(page.requests.length, 0);
  page.set({ recordingHydrated: true });
  await page.tick();
  assert.deepEqual([page.requests.length, page.delays()], [1, [60000]]);

  const failed = open({ hydrated: false });
  failed.set({ recordingHydrationFailed: true });
  await failed.state('idle');
  assert.deepEqual([failed.requests.length, failed.delays()], [0, []]);
});

test('another device empties the place and asks for that device', async () => {
  const page = await showing('idle', before(14253));
  await page.choose('desktop-select', 'none');
  assert.deepEqual([page.head(), page.requests.length, page.requests[1].options.loopbackId], ['', 2, 'none']);
  await page.answer(before(14253));
  await page.choose('desktop-select', 'monitor');
  await page.choose('mic-select', '4');
  assert.deepEqual([page.head(), page.requests.length, page.requests[3].options], ['', 4, { captureMode: 'mic-and-desktop', micId: '4', loopbackId: 'monitor' }]);
  await page.answer(before(7200));
  await page.answer(before(14253), 1);
  assert.deepEqual([page.head(), page.delays()], ['About 2 hours of recording time available', [60000]]);
  // A running recording keeps its devices.
  await page.state('recording');
  await page.choose('mic-select', '5');
  assert.equal(page.requests.length, 5);
});

test('device lists that are filled by code ask again when another device is chosen by that', async () => {
  const page = await showing('idle', before(14253));
  const list = (inputs, loopbacks) => { page.page.electronAPI.getAudioDevices = async () => ({ inputs, loopbacks, defaults: {} }); };
  const device = (id) => ({ id, name: `Device ${id}` });
  const load = async () => { await page.page.loadAudioDevices({ refresh: true }); await settle(); };
  page.page.saveSettings({ micId: '3', desktopId: '8' });
  // The lists are ready after the page has asked for the first time.
  list([device('3')], [device('8')]);
  await load();
  assert.deepEqual([page.head(), page.requests.length, page.requests[1].options], ['', 2, { captureMode: 'mic-and-desktop', micId: '3', loopbackId: '8' }]);
  await page.answer(before(7200));
  await page.answer(before(14253), 0);
  assert.deepEqual([page.head(), page.delays()], ['About 2 hours of recording time available', [60000]]);
  // Refresh Devices with the same result asks nothing and keeps the time.
  await load();
  assert.deepEqual([page.head(), page.requests.length], ['About 2 hours of recording time available', 2]);
  // The microphone is gone, and nobody touched the list.
  list([], [device('8')]);
  await load();
  assert.deepEqual([page.head(), page.requests.length, page.requests[2].options.micId === '3'], ['', 3, false]);
  // A running recording keeps its devices.
  await page.state('recording');
  list([device('3')], [device('8')]);
  await load();
  assert.equal(page.requests.length, 4);
});

test('another capture mode empties the place and asks for that mode, and other changes do not', async () => {
  const page = await showing('idle', before(7200));
  page.document.fire('change');
  assert.equal(page.requests.length, 1);
  await page.mode('mic-only');
  assert.deepEqual([page.head(), page.requests.length, page.requests[1].options.captureMode], ['', 2, 'mic-only']);
  await page.answer(before(90000));
  assert.deepEqual([page.head(), page.delays()], ['24+ hours of recording time available', [60000]]);
  await page.mode('desktop-only');
  await page.mode('mic-and-desktop');
  await page.answer(before(60), 3);
  await page.answer(before(7200), 2);
  assert.equal(page.head(), 'About 1 minute of recording time available', 'an older reply that comes later is dropped');
});

test('while recording it shows the running recording, and the alert comes and goes with the level', async () => {
  const page = await showing('idle', before(7200));
  await page.state('starting');
  await page.state('countdown');
  assert.deepEqual([page.head(), page.delays(), page.requests.length], ['About 2 hours of recording time available', [], 1], 'no flicker and no question during the start');
  await page.state('recording');
  assert.deepEqual([page.head(), page.requests.length, page.delays()], ['', 2, [30000]], 'the number of the earlier moment is gone');
  await page.answer(during(600, 'warning'));
  assert.deepEqual([page.head(), page.alert()], ['About 10 minutes of recording time available', '']);
  await page.tick();
  await page.answer(during(299, 'critical'));
  // The alert has the time, so the head of the card does not say it a second time.
  assert.deepEqual([page.head(), page.alert()], ['', ALERT('About 4 minutes left')]);
  await page.tick();
  await page.answer(during(0, 'critical'));
  assert.deepEqual([page.head(), page.alert()], ['', ALERT('Less than a minute left')]);
  assert.equal(page.stored(), 'recording', 'nothing is stopped');
  // Space was freed.
  await page.tick();
  await page.answer(during(7200));
  assert.deepEqual([page.head(), page.alert()], ['About 2 hours of recording time available', '']);
});

test('the number in the alert is always the current one, and only its first and last step are announced', async () => {
  const page = await showing('recording', during(299, 'critical'));
  const storage = page.lines().storage;
  assert.equal(storage.getAttribute('role'), 'alert');
  const [text, number] = storage.childNodes;
  assert.equal(number.getAttribute('aria-live'), null, 'the first words are announced whole');
  await page.tick();
  await page.answer(during(290, 'critical'));
  assert.equal(number.getAttribute('aria-live'), null, 'the same words again change nothing');
  await page.tick();
  await page.answer(during(200, 'critical'));
  assert.deepEqual([storage.childNodes[0] === text, storage.childNodes[1] === number, number.textContent, number.getAttribute('aria-live')], [true, true, 'About 3 minutes left', 'off']);
  await page.tick();
  await page.answer(during(50, 'critical'));
  const last = storage.childNodes[1];
  assert.deepEqual([last === number, last.textContent, last.getAttribute('aria-live')], [false, 'Less than a minute left', null], 'announced again');
  // Going to and fro around the minute does not announce it again and again.
  for (const [seconds, words] of [[70, 'About 1 minute left'], [40, 'Less than a minute left']]) {
    await page.tick();
    await page.answer(during(seconds, 'critical'));
    assert.deepEqual([storage.childNodes[1] === last, last.textContent, last.getAttribute('aria-live')], [true, words, 'off']);
  }
});

test('an alert that begins in the last minute is announced once', async () => {
  const page = await showing('recording', during(30, 'critical'));
  const number = page.lines().storage.childNodes[1];
  await page.tick();
  await page.answer(during(90, 'critical'));
  await page.tick();
  await page.answer(during(10, 'critical'));
  assert.equal(page.lines().storage.childNodes[1], number);
});

test('a message of main counts at once, and the newer of message and reply wins', async () => {
  const page = open();
  await page.state('recording');
  await page.warn({ secondsLeft: 250, level: 'critical' });
  assert.deepEqual([page.head(), page.alert()], ['', ALERT('About 4 minutes left')]);
  await page.answer(during(180, 'critical'));
  assert.equal(page.alert(), ALERT('About 3 minutes left'));
  await page.warn({ secondsLeft: 100, level: 'critical' });
  assert.equal(page.alert(), ALERT('About 1 minute left'));
  await page.warn({ secondsLeft: 5, level: 'critical', sessionId: 3 });
  assert.equal(page.alert(), ALERT('About 1 minute left'), 'of another recording');
  await page.warn({ secondsLeft: 5, level: 'critical', sessionId: undefined });
  assert.equal(page.alert(), ALERT('About 1 minute left'), 'without its recording');
  // The message of a main that does not send the time.
  await page.warn({ level: 'critical' });
  assert.deepEqual([page.head(), page.alert()], ['', '']);

  for (const state of ['idle', 'countdown', 'stopping']) {
    const other = open();
    await other.state(state, 4);
    await other.warn({ secondsLeft: 5, level: 'critical' });
    assert.deepEqual([other.head(), other.alert()], ['', ''], state);
  }
});

test('what is not known empties both places', async () => {
  for (const reply of [undefined, null, {}, { success: false }, { success: false, secondsLeft: 100, level: 'critical', sessionId: 4 }, during(null, 'critical'), during(undefined, 'critical'), during(NaN, 'critical'), during(-1, 'critical'), during('30', 'critical')]) {
    const page = await showing('recording', during(299, 'critical'));
    await page.tick();
    await page.answer(reply);
    assert.deepEqual([page.head(), page.lines().storage.childNodes.length], ['', 0], JSON.stringify(reply));
  }
});

test('a call that fails or never answers leaves no old number, and the next tick asks again', async () => {
  for (const [state, reply] of [['idle', before(7200)], ['recording', during(299, 'critical')]]) {
    const page = await showing(state, reply);
    await page.tick();
    await page.fail();
    assert.deepEqual([page.head(), page.alert(), page.delays().length], ['', '', 1], state);
    await page.tick();
    await page.answer(reply);
    // Before a recording the head has the time, and at critical storage while recording the alert has it.
    const words = [page.head(), page.alert()];
    assert.ok(words.some(Boolean));
    await page.tick();
    assert.deepEqual([page.head(), page.alert()], words);
    await page.tick();
    assert.deepEqual([page.head(), page.alert(), page.requests.length], ['', '', 5], `${state}: the call before did not answer`);
  }
  const thrown = open();
  thrown.page.electronAPI.getRecordingTimeLeft = () => { throw new Error('no handler'); };
  await thrown.state('idle');
  assert.deepEqual([thrown.head(), thrown.delays()], ['', [60000]]);
});

test('without the call nothing is shown and nothing breaks', async () => {
  const page = open({ call: false });
  for (const state of ['idle', 'starting', 'countdown', 'recording', 'stopping', 'idle']) await page.state(state);
  await page.hide(true);
  await page.hide(false);
  assert.deepEqual([page.head(), page.alert(), page.delays()], ['', '', []]);
  await page.state('recording');
  await page.warn({ secondsLeft: 100, level: 'critical' });
  assert.deepEqual([page.head(), page.alert()], ['', ALERT('About 1 minute left')], 'the message works by itself');
});

test('a late reply is not shown for another moment', async () => {
  const page = open();
  await page.state('idle');
  await page.state('starting');
  await page.answer(before(7200), 0);
  assert.equal(page.head(), '', 'the state changed');
  await page.state('recording');
  await page.answer(before(7200));
  assert.equal(page.head(), '', 'an answer for a start');
  await page.tick();
  await page.answer(during(100, 'critical', 3));
  assert.deepEqual([page.head(), page.alert()], ['', ''], 'an answer for another recording');
  await page.tick();
  await page.state('stopping');
  await page.answer(during(100, 'critical'));
  assert.deepEqual([page.head(), page.alert()], ['', '']);
  await page.state('idle');
  await page.answer(during(100, 'critical'));
  assert.deepEqual([page.head(), page.alert()], ['', ''], 'main still speaks of the recording');

  // The recording is not named yet, so no answer can be matched to it.
  const unnamed = open();
  await unnamed.state('recording', null);
  await unnamed.answer(before(7200));
  assert.equal(unnamed.head(), '');
});

test('Stop, Discard, an end by itself and a failed start leave no number behind', async () => {
  for (const next of ['stopping', 'cancelling', 'idle']) {
    const page = await showing('recording', during(299, 'critical'));
    await page.state(next);
    assert.deepEqual([page.head(), page.alert(), page.delays()], ['', '', next === 'idle' ? [60000] : []], next);
  }
  const failed = await showing('idle', before(7200));
  await failed.state('starting');
  await failed.state('idle');
  assert.deepEqual([failed.head(), failed.requests.length, failed.delays()], ['', 2, [60000]]);
});

test('after a recording that failed because storage is full, only an answer from after it gives the time before the next start', async () => {
  const shortage = { code: 'RECORDER_EXITED', message: 'Broken pipe', storageFull: true, audioSafe: true, bytesToFree: 4 * 1024 ** 3 };
  const ways = {
    'it ended by itself': (page) => page.send.onRecordingFailed({ sessionId: 4, ...shortage }),
    'Stop failed': (page) => {
      page.page.electronAPI.stopRecording = async () => ({ success: false, ...shortage });
      return page.page.stopRecording();
    },
  };
  for (const [name, end, late] of Object.entries(ways).flatMap(([way, run]) => [during(7100), before(7100)].map((reply) => [way, run, reply]))) {
    const page = await showing('recording', during(7200));
    // The next question is still open when the recording ends.
    await page.tick();
    assert.deepEqual([page.head(), page.requests.length], ['About 2 hours of recording time available', 2], name);
    await end(page);
    await settle();
    assert.deepEqual([page.stored(), page.head(), page.requests.length], ['idle', '', 3], name);
    assert.match(page.alert(), /^Recording not saved\. The audio is safe on this computer\./, name);
    await page.answer(late, 1);
    assert.equal(page.head(), '', `${name}: the answer from before the end`);
    await page.answer(before(30, { level: 'critical' }));
    assert.equal(page.head(), 'Less than a minute of recording time available', name);
    assert.match(page.alert(), /^Recording not saved\./, `${name}: the notice stays`);
  }
});

test('every state before a recording keeps the time from before it, and a discard there ends it', async () => {
  const BEFORE_RECORDING = ['starting', 'countdown', 'initializing'];
  const page = await showing('idle', before(7200));
  for (const state of BEFORE_RECORDING) {
    await page.state(state);
    assert.deepEqual([page.head(), page.delays(), page.requests.length], ['About 2 hours of recording time available', [], 1], state);
  }
  await page.state('recording');
  assert.equal(page.head(), '', 'the running recording gets its own number');

  for (const last of BEFORE_RECORDING) {
    const discarded = await showing('idle', before(7200));
    for (const state of BEFORE_RECORDING.slice(0, BEFORE_RECORDING.indexOf(last) + 1)) await discarded.state(state);
    await discarded.state('cancelling');
    assert.deepEqual([discarded.head(), discarded.delays(), discarded.requests.length], ['', [], 1], last);
  }
});

test('a hidden window asks nothing and concludes nothing, and the first answer after the return decides', async () => {
  const page = await showing('recording', during(299, 'critical'));
  await page.tick();
  await page.hide(true);
  assert.deepEqual(page.delays(), []);
  await page.answer(during(5, 'critical'));
  assert.equal(page.alert(), ALERT('About 4 minutes left'), 'a reply that comes while it is hidden');
  const alert = page.lines().storage.childNodes[1];
  await page.hide(false);
  assert.deepEqual([page.head(), page.requests.length, page.delays()], ['', 3, [30000]]);
  await page.answer(during(290, 'critical'));
  assert.deepEqual([page.head(), page.alert(), page.lines().storage.childNodes[1]], ['', ALERT('About 4 minutes left'), alert], 'the alert is not announced again');
  // A message of main still counts, for the window that shows it later.
  await page.hide(true);
  await page.warn({ secondsLeft: 100, level: 'critical' });
  assert.equal(page.alert(), ALERT('About 1 minute left'));
  // The state can change meanwhile.
  await page.state('stopping');
  await page.state('idle');
  assert.deepEqual([page.head(), page.alert(), page.delays()], ['', '', []]);
  await page.hide(false);
  assert.deepEqual([page.requests.length, page.delays()], [4, [60000]]);
});

test('there is never a second timer', async () => {
  const page = open();
  for (const state of ['idle', 'idle', 'starting', 'idle', 'starting', 'countdown', 'recording', 'recording']) await page.state(state);
  assert.deepEqual(page.delays(), [30000]);
  await page.hide(false);
  await page.hide(false);
  assert.deepEqual(page.delays(), [30000]);
  await page.state('stopping');
  assert.deepEqual(page.delays(), []);

  // The same state again is no new moment: the number stays.
  const same = await showing('idle', before(7200));
  await same.state('idle');
  assert.deepEqual([same.head(), same.requests.length], ['About 2 hours of recording time available', 1]);
});

test('the alert, the loss of a source and the result stand beside each other', async () => {
  const page = await showing('recording', during(299, 'critical'));
  page.page.setRecordCardLine('sourceLoss', 'No audio.');
  page.page.showRecordingOutcome({ title: 'The recording ended before it could be discarded.' });
  await page.tick();
  await page.answer(during(200, 'critical'));
  const { sourceLoss, storage, result } = page.lines();
  assert.deepEqual([sourceLoss.textContent, storage.textContent, Boolean(result.textContent)], ['No audio.', ALERT('About 3 minutes left'), true]);
  assert.deepEqual(storage.parentElement.children.slice(1, 4), [sourceLoss, storage, result]);
  await page.tick();
  await page.answer(during(9000));
  assert.deepEqual([sourceLoss.textContent, storage.textContent, Boolean(result.textContent)], ['No audio.', '', true]);
});
