'use strict';

/**
 * The result line of the Record card: what it says after every outcome of Stop and Discard, that it
 * never says "saved" before the recording is in History, and how long it stays.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const PARAKEET = { engine: 'parakeet', modelId: 'parakeet-tdt-0.6b-v3', language: 'en' };
const RUNNING = { state: 'recording', sessionId: 4, startedAt: 5000 };
const SAVED = { id: '7', title: 'Standup', audioPath: '/r/a.opus', transcriptionStatus: 'pending', transcriptionRequest: PARAKEET };
/** As the look for it adds it: the page does not know its length otherwise. */
const FOUND = { ...SAVED, duration: '42:10' };
const STOPPED = { success: true, audioPath: '/r/a.opus', duration: 2530 };
const QUEUED = { success: true, enqueued: true, meeting: SAVED };
const WAITING = 'Waiting to be transcribed with Parakeet v3.';

/** The Record screen while it records session 4. `finalize` is the reply of the library. */
function open({ stop = STOPPED, finalize = QUEUED, cancel = { success: true, cancelled: true }, main = RUNNING, library = [], state = 'recording', recordShown = true } = {}) {
  const answers = { stop, finalize, cancel, main, library };
  const send = {};
  const toasts = [];
  const opened = [];
  const timers = [];
  let poll = null;
  const reply = (name) => async () => {
    const answer = typeof answers[name] === 'function' ? await answers[name]() : answers[name];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const electronAPI = {
    stopRecording: reply('stop'), finalizeRecordingTranscription: reply('finalize'), cancelRecording: reply('cancel'), getRecordingState: reply('main'),
    listMeetings: reply('library'), scanRecordings: async () => ({ added: 0 }), resumePendingTranscriptions: async () => ({}),
    getRecordingRecoveryState: async () => ({ status: 'idle' }),
  };
  for (const name of ['onAudioLevels', 'onRecordingWarning', 'onRecordingFailed', 'onRecordingMuteStateChanged', 'onRecordingProgress', 'onRecordingSavedDuringQuit', 'onRecordingInitProgress', 'onTranscriptionProgress', 'onTranscriptionQueueState']) {
    // A channel can have more than one listener on the page.
    const handlers = [];
    electronAPI[name] = (handler) => { handlers.push(handler); return () => {}; };
    send[name] = (payload) => handlers.forEach((handler) => handler(payload));
  }
  const loaded = loadRendererPage({ electronAPI, globals: {
    setInterval: (tick, delay) => { if (delay === 1000) poll = tick; return 1; },
    setTimeout: (done, delay) => { timers.push([delay, done]); return timers.length; },
  } });
  const { page, run, set, document, byId } = loaded;
  for (const name of ['button-icon', 'button-text']) {
    const part = document.createElement('span');
    part.className = name;
    byId('record-btn').append(part);
  }
  if (recordShown) byId('record-tab').classList.add('active');
  page.registerCleanup = () => {};
  page.showQuestionDialog = async () => 'discard';
  page.openMeetingInHistory = (id) => { opened.push(id); };
  page.renderMeetingList = () => {};
  const details = [];
  page.showAppToast = (message, variant, duration, more) => { toasts.push([variant, message]); details.push(more?.details || ''); };
  page.saveSettings({ recordingReminderSeen: true });
  page.setupCaptureEvents();
  page.setupRecordingProgressEvents();
  set({
    recordingHydrated: true, isInitializing: false, recordingState: state, activeRecordingSessionId: 4, recordingStartTime: 5000,
    activeRecordingTranscriptionSelection: PARAKEET, parakeetEngineStatus: { status: 'ready' },
    audioVisualizer: { start() {}, stop() {}, setSourceMuted() {}, updateLevels() {} },
  });
  const line = () => page.ensureRecordCardLines().result;
  return {
    ...loaded, answers, send, toasts, details, opened, timers, line,
    /** The words of the line, without its buttons. */
    /** What the eye sees. */
    text: () => (line().querySelector('.record-result-text')?.textContent || '').replace(line().querySelector('.sr-only')?.textContent ?? '', ''),
    buttons: () => line().querySelectorAll('button').map((button) => button.getAttribute('aria-label') || button.textContent),
    button: (name) => line().querySelectorAll('button').find((item) => [item.textContent, item.getAttribute('aria-label')].includes(name)),
    state: () => run('recordingState'),
    stop: async () => { await page.stopRecording(); await settle(); },
    discard: async () => { await page.discardRecording(); await settle(); },
    tick: async () => { await poll(); await settle(); },
  };
}

const BOTH = ['Open in History', 'Dismiss'];
const HINT = 'AvaNevis will check whether the audio can be recovered. If it can, you’ll see Recover here.';

test('"saved" is not shown before the library has answered', async () => {
  for (const [name, stop, text, toasts] of [
    ['a normal stop', STOPPED, `Recording saved · 42:10 · ${WAITING}`, []],
    ['ended early', { ...STOPPED, endReason: 'DESKTOP_ONLY_SOURCE_LOST' }, `Recording ended early and was saved · 42:10 · Desktop audio was lost. · ${WAITING}`, []],
    // The line tells it, and nothing else does.
    ['with errors', { ...STOPPED, success: false, message: 'Mixing failed.' }, `Recording saved with errors · 42:10 · ${WAITING}`, []],
  ]) {
    let answer;
    const page = open({ stop, finalize: () => new Promise((resolve) => { answer = resolve; }) });
    const stopped = page.stop();
    await settle();
    assert.deepEqual([page.state(), page.line().childNodes.length, page.toasts], ['stopping', 0, []], name);
    answer(QUEUED);
    await stopped;
    assert.deepEqual([page.state(), page.text(), page.buttons(), page.toasts], ['idle', text, BOTH, toasts], name);
  }
});

test('each saved recording says what happens to its transcript', async () => {
  for (const [stop, finalize, expected] of [
    [{ ...STOPPED, audioOnly: true }, { success: true, enqueued: false, audioOnly: true, meeting: { ...SAVED, transcriptionRequest: undefined } }, 'Recording saved · 42:10 · Audio only, not transcribed.'],
    [STOPPED, { ...QUEUED, meeting: { ...SAVED, transcriptionRequest: { engine: 'qwen3-asr', modelId: 'qwen3-asr-1.7b' } } }, 'Recording saved · 42:10 · Waiting to be transcribed with Qwen3-ASR 1.7B.'],
    [{ ...STOPPED, duration: undefined }, QUEUED, `Recording saved · ${WAITING}`],
    [{ ...STOPPED, duration: 3723 }, QUEUED, `Recording saved · 1:02:03 · ${WAITING}`],
    [{ ...STOPPED, endReason: 'NEW_CODE' }, QUEUED, `Recording ended early and was saved · 42:10 · ${WAITING}`],
    // The reply does not say that it is in the queue.
    [STOPPED, { success: true, meeting: { id: '7', audioPath: '/r/a.opus' } }, 'Recording saved · 42:10'],
  ]) {
    const page = open({ stop, finalize });
    await page.stop();
    assert.equal(page.text(), expected);
    assert.deepEqual([page.buttons(), page.toasts], [BOTH, []]);
  }
});

test('Record says that Parakeet runs on the processor until NVIDIA is repaired', () => {
  const { page, set } = open({ state: 'idle' });
  const status = { status: 'ready', device: 'cpu', nvidiaNeedsRepair: true };
  const shown = (values) => { set(values); page.updateHomeAiAddonCTA(null); return page.ensureRecordCardLines().nextStop.textContent; };
  const none = { activeEngine: 'parakeet', transcriptionLanguage: 'auto' };
  const line = 'Runs on the processor until you repair Parakeet for NVIDIA in Settings > Transcription.';
  assert.equal(shown({ parakeetEngineStatus: status, transcriptionEnginePreferences: none }), line);
  assert.equal(shown({ parakeetEngineStatus: null }), '', 'the status is checked');
  assert.equal(shown({ parakeetEngineStatus: { status: 'unknown' } }), '');
  assert.equal(shown({ parakeetEngineStatus: { ...status, nvidiaNeedsRepair: undefined } }), '');
  assert.equal(shown({ parakeetEngineStatus: status, transcriptionEnginePreferences: { ...none, parakeet: { device: 'cpu' } } }), '');
  assert.equal(shown({ transcriptionEnginePreferences: { ...none, activeEngine: 'qwen3-asr' }, qwenEngineStatus: { status: 'ready', models: [{ id: 'qwen3-asr-0.6b', ready: true }] } }), '');
  assert.equal(shown({ transcriptionEnginePreferences: none }), line, 'and it comes back');
});

test('the length stands in its own element, so that it gets the face of the timer', async () => {
  const page = open();
  await page.stop();
  assert.equal(page.line().querySelector('time').textContent, '42:10');
  assert.deepEqual([page.line().querySelector('time').getAttribute('aria-hidden'), page.line().querySelector('.sr-only').textContent], ['true', '42 minutes 10 seconds']);
});

test('a recording that is not in History is never called saved, and its error stays an error', async () => {
  for (const [stop, finalize, toast, line = ''] of [
    [STOPPED, { success: false, code: 'PENDING_MEETING_PERSIST_FAILED', error: 'x' }, 'Recording was saved on disk, but could not be added to History yet. Scanning for it now.'],
    [STOPPED, { success: false, code: 'TRANSCRIPTION_DELETED', error: 'Deleted.', meeting: SAVED }, null, 'The recording could not be queued for transcription.'],
    [STOPPED, new Error('Bad path.'), null, 'The recording could not be queued for transcription.'],
    [STOPPED, { success: true }, 'AvaNevis couldn’t confirm that the recording was added to History. Looking for it now.'],
    [STOPPED, undefined, 'AvaNevis couldn’t confirm that the recording was added to History. Looking for it now.'],
    [{ success: false, message: 'Disk full.' }, QUEUED, null, 'The recording could not be saved. AvaNevis will check whether the audio can be recovered. If it can, you’ll see Recover here.'],
  ]) {
    const page = open({ stop, finalize });
    if (finalize === undefined) page.answers.finalize = undefined;
    await page.stop();
    assert.deepEqual([page.state(), page.text(), page.toasts], ['idle', line, toast ? [['error', toast]] : []]);
  }
});

test('a recording that is in History but was not queued says both', async () => {
  for (const [code, text] of [
    ['TRANSCRIPTION_ADMISSION_FAILED', 'Recording saved · 42:10 · Transcription did not start.'],
    ['TRANSCRIPTION_CANCELLED', 'Recording saved · 42:10 · Transcription did not start.'],
    ['PENDING_MEETING_PERSIST_FAILED', 'Recording saved · 42:10 · Transcription did not start.'],
    // Something else transcribes it already.
    ['TRANSCRIPTION_ALREADY_IN_FLIGHT', 'Recording saved · 42:10'],
  ]) {
    const page = openWithScans({ finalize: { success: false, code, error: 'The queue is closed.', meeting: SAVED } });
    await page.stop();
    assert.deepEqual([page.text(), page.buttons(), page.toasts, page.scans.length], [text, BOTH, [['error', 'The recording could not be queued for transcription.']], 0]);
    assert.ok(page.byId('progress-log').textContent.includes('The queue is closed.'));
  }
});

test('a recording that ENOSPC kept out of History says why and scans without mentioning transcription', async () => {
  const page = openWithScans({
    stop: { ...STOPPED, audioOnly: true },
    finalize: { success: false, code: 'ENOSPC', error: 'ENOSPC: no space left on device, write' },
  });
  await page.stop();
  assert.deepEqual(
    [page.state(), page.text(), page.toasts, page.scans.length],
    ['idle', '', [['error', 'Recording was saved on disk, but could not be added to History yet. Storage is full. Scanning for it now.']], 1],
  );
});

test('a stop before anything was recorded says that nothing was saved', async () => {
  const page = open({ stop: { success: true, cancelled: true } });
  await page.stop();
  assert.deepEqual([page.state(), page.text(), page.buttons(), page.toasts], ['idle', 'Recording stopped before it started. Nothing was saved.', ['Dismiss'], []]);
});

test('a discard says that nothing was saved, and only when it is confirmed', async () => {
  const page = open();
  await page.discard();
  assert.deepEqual([page.state(), page.text(), page.buttons(), page.toasts], ['idle', 'Recording discarded. Nothing was saved.', ['Dismiss'], []]);

  const idle = { state: 'idle' };
  const UNSURE = 'Couldn’t confirm that the recording was discarded. If the audio was not discarded, AvaNevis will offer to recover it.';
  for (const [cancel, main, state, toast, line = ''] of [
    [{ success: true }, RUNNING, 'recording', 'Couldn’t discard the recording. It is still running. Try again.'],
    [{ success: true }, idle, 'idle', null, UNSURE],
    [new Error('Recording cancel timeout'), RUNNING, 'recording', 'Couldn’t discard the recording. It is still running. Try again. The recorder did not answer in time.'],
    [new Error('Recording cancel timeout'), idle, 'idle', null, UNSURE.replace(' If', ' The recorder did not answer in time. If')],
    [new Error('Session changed. (RECORDING_SESSION_MISMATCH)'), idle, 'idle', null, UNSURE],
    [new Error('Recording cancel timeout'), { state: 'cancelling' }, 'cancelling', 'Couldn’t confirm that the recording was discarded. The recorder did not answer in time.'],
  ]) {
    const failed = open({ cancel: () => { failed.answers.main = main; return cancel; } });
    await failed.discard();
    assert.deepEqual([failed.state(), failed.text(), failed.toasts], [state, line, toast ? [['error', toast]] : []]);
  }
});

test('a discard that main could never confirm is told when main is idle again', async () => {
  const page = open({ cancel: () => { page.answers.main = { state: 'cancelling' }; throw new Error('Recording cancel timeout'); } });
  await page.discard();
  page.answers.main = { state: 'idle' };
  await page.tick();
  assert.deepEqual([page.state(), page.text(), page.buttons()], ['idle', 'Recording ended. If the audio was not discarded, AvaNevis will offer to recover it.', ['Dismiss']]);
});

test('a discard that came too late says so, and the outcome of the recording takes its place', async () => {
  const page = open({ library: [SAVED] });
  page.page.showQuestionDialog = async () => { page.answers.main = { state: 'idle' }; return 'discard'; };
  await page.discard();
  assert.deepEqual([page.state(), page.text(), page.buttons()], ['recording', 'The recording ended before it could be discarded.', ['Dismiss']]);
  page.send.onRecordingSavedDuringQuit({ audioPath: '/r/a.opus', duration: 9, message: 'Saved.', alert: true });
  await settle();
  assert.equal(page.text(), `Recording ended early and was saved · 00:09 · ${WAITING}`);
});

test('a discard that came too late does not stay silent when the recording could not be looked for', async () => {
  const SAVING = 'The recording had already ended, so it couldn’t be discarded. AvaNevis is saving it.';
  const NOT_SURE = 'The recording may not be in History yet. The audio is kept on this device.';
  const LOOK = `${NOT_SURE} Open History and select Refresh to look for it.`;
  /** Discards session 4, whose audio was already saved. `scan` answers the look for it. */
  const discardTooLate = async (options) => {
    let scan;
    const page = open({ cancel: new Error('Saved instead. (RECORDING_CANCEL_FINALIZED)'), library: [SAVED], ...options });
    page.page.electronAPI.scanRecordings = () => new Promise((resolve, reject) => { scan = { resolve, reject }; });
    await page.discard();
    assert.deepEqual([page.state(), page.text(), page.toasts], ['idle', '', [['error', SAVING]]]);
    page.toasts.length = 0;
    return { page, fail: async () => { scan.reject(new Error('locked')); await settle(); }, find: async () => { scan.resolve({ added: 1 }); await settle(); } };
  };

  const failed = await discardTooLate();
  await failed.fail();
  assert.deepEqual([failed.page.text(), failed.page.buttons(), failed.page.toasts], [LOOK, ['Dismiss'], []]);

  const found = await discardTooLate({ library: [] });
  found.page.answers.library = [FOUND];
  await found.find();
  assert.deepEqual([found.page.text(), found.page.buttons(), found.page.toasts], [`Recording saved · 42:10 · ${WAITING}`, BOTH, []]);

  // Nobody sees the line on another screen.
  const elsewhere = await discardTooLate({ recordShown: false });
  await elsewhere.fail();
  assert.deepEqual([elsewhere.page.text(), elsewhere.page.toasts], [LOOK, [['warning', LOOK]]]);

  // The line belongs to the next recording now, and Refresh does not work while that runs.
  const next = await discardTooLate();
  next.page.page.createStartAttempt();
  next.page.page.setRecordingState('starting');
  next.page.page.setRecordingState('recording');
  await next.fail();
  assert.deepEqual([next.page.state(), next.page.text(), next.page.toasts], ['recording', '', [['warning', `${NOT_SURE} After this recording, open History and select Refresh to look for it.`]]]);
});

test('a recording that main saved is shown once History is read again', async () => {
  const LOST = { sessionId: 4, code: 'DESKTOP_ONLY_SOURCE_LOST', level: 'error', message: 'Lost.' };
  for (const [name, warning, payload, library, expected, buttons] of [
    ['quit was cancelled', null, {}, [SAVED], `Recording saved · 18:02 · ${WAITING}`, BOTH],
    ['the source was lost', LOST, { alert: true }, [SAVED], `Recording ended early and was saved · 18:02 · Desktop audio was lost. · ${WAITING}`, BOTH],
    ['audio only', null, {}, [{ ...SAVED, transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' }], 'Recording saved · 18:02 · Audio only, not transcribed.', BOTH],
    // The library names its folder by another path.
    ['a linked folder', null, {}, [{ ...SAVED, audioPath: 'D:\\real\\a.opus' }], `Recording saved · 18:02 · ${WAITING}`, BOTH],
    ['History does not list it', null, {}, [{ ...SAVED, audioPath: '/r/other.opus' }], 'Recording saved · 18:02', ['Dismiss']],
    ['History cannot be read', null, {}, new Error('locked'), 'Recording saved · 18:02', ['Dismiss']],
  ]) {
    const page = open({ library });
    if (warning) page.send.onRecordingWarning(warning);
    page.send.onRecordingSavedDuringQuit({ audioPath: '/r/a.opus', duration: 1082, message: 'Main said it.', ...payload });
    assert.equal(page.state(), 'idle', name);
    await settle();
    assert.deepEqual([page.text(), page.buttons(), page.toasts], [expected, buttons, []], name);
  }
});

test('what main saved by itself counts as new, also when the next recording runs, but not without a first transcript to come', async () => {
  const saved = { audioPath: '/r/a.opus', duration: 1082, message: 'Saved.', alert: true };
  for (const [name, meeting, payload, fresh] of [
    ['this one', {}, {}, ['7']],
    ['an older one', {}, { sessionId: 3 }, ['7']],
    ['audio only', { transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' }, {}, []],
    ['transcribed already', { transcriptionStatus: 'completed' }, {}, []],
  ]) {
    const page = open({ library: [{ ...SAVED, ...meeting }] });
    page.set({ newestRecording: { epoch: page.run('startRecordingEpoch'), sessionId: 4 } });
    page.send.onRecordingSavedDuringQuit({ ...saved, ...payload });
    await settle(); await settle();
    assert.equal(page.state(), name === 'an older one' ? 'recording' : 'idle', name);
    assert.deepEqual([...page.run('recordingView').fresh], fresh, name);
  }
});

test('a tag that is chosen or taken away in History meanwhile is never replaced by the one of the recording', async () => {
  const payload = { sessionId: 4, audioPath: '/r/a.opus', duration: 1082, message: 'Saved.', alert: true };
  for (const [choice, stored] of [['meeting', false], ['meeting', true], [null, false], [null, true]]) {
    let scanned;
    const page = open({ library: () => new Promise((resolve) => { scanned = resolve; }) });
    const sent = [];
    const answers = [];
    page.page.electronAPI.updateMeeting = (id, change) => new Promise((resolve) => { sent.push([id, { ...change }]); answers.push(() => resolve({ ...SAVED, ...change })); });
    page.set({ selectedRecordingTag: 'lecture', activeRecordingTag: 'lecture', meetings: [{ ...SAVED }] });
    page.send.onRecordingSavedDuringQuit(payload);
    await settle();
    void page.page.commitMeetingTagChange('7', choice);
    if (stored) { answers[0](); await settle(); }
    // This reading began before the choice was stored.
    scanned([{ ...SAVED }]);
    await settle(); await settle();
    answers[0]();
    await settle();
    assert.deepEqual(sent, [['7', { tag: choice }]], `${choice}, ${stored}`);
  }
});

test('the tag goes to the recording that main saved, and not to the next one', async () => {
  const payload = { sessionId: 4, audioPath: '/r/a.opus', duration: 1082, message: 'Saved.', alert: true };
  for (const [name, end, library, saves, toasts] of [
    ['it ended by itself', (page) => page.send.onRecordingSavedDuringQuit(payload), [SAVED], [['7', { tag: 'lecture' }]], 1],
    ['a stop heard it first', async (page) => { await page.stop(); page.send.onRecordingSavedDuringQuit(payload); }, [SAVED], [['7', { tag: 'lecture' }]], 0],
    ['a tag was chosen in History meanwhile', (page) => page.send.onRecordingSavedDuringQuit(payload), [{ ...SAVED, tag: 'meeting' }], [], 1],
    ['History does not list it', (page) => page.send.onRecordingSavedDuringQuit(payload), [], [], 2],
  ]) {
    const page = open({ library, stop: { ...STOPPED, alreadyPersistedForQuit: true } });
    const sent = [];
    page.page.electronAPI.updateMeeting = async (id, change) => { sent.push([id, { ...change }]); return { ...SAVED, ...change }; };
    page.set({ selectedRecordingTag: 'lecture', activeRecordingTag: 'lecture' });
    await end(page);
    assert.deepEqual([page.run('selectedRecordingTag'), page.run('activeRecordingTag')], [null, null], name);
    // The next recording gets a tag of its own at once.
    page.set({ selectedRecordingTag: 'interview' });
    await settle();
    await settle();
    assert.deepEqual(sent, saves, name);
    assert.equal(page.run('selectedRecordingTag'), 'interview', name);
    if (name !== 'a stop heard it first') assert.equal(page.toasts.length, toasts, name);
    if (saves.length) assert.equal(page.run('meetings')[0].tag, 'lecture');
  }

  // The save of an older recording leaves the tag of the one that runs.
  const page = open({ library: [SAVED] });
  page.set({ selectedRecordingTag: 'lecture', activeRecordingTag: 'lecture' });
  page.page.createStartAttempt();
  page.set({ recordingState: 'countdown' });
  page.send.onRecordingSavedDuringQuit(payload);
  assert.equal(page.run('selectedRecordingTag'), 'lecture');
});

test('a History that does not answer does not keep the outcome back', async () => {
  const page = open({ library: () => new Promise(() => {}) });
  page.send.onRecordingSavedDuringQuit({ audioPath: '/r/a.opus', duration: 1082, message: 'Saved.' });
  await settle();
  assert.equal(page.text(), '');
  page.timers.find(([delay]) => delay === 5000)[1]();
  await settle();
  assert.deepEqual([page.text(), page.buttons()], ['Recording saved · 18:02', ['Dismiss']]);
});

test('a recording that ended by itself is also a message when the line is not in sight or lacks the reason', async () => {
  const lost = { sessionId: 4, code: 'DESKTOP_ONLY_SOURCE_LOST', level: 'error', message: 'Lost.' };
  const saved = { audioPath: '/r/a.opus', duration: 5, message: 'Main said why.', alert: true };
  for (const [name, recordShown, warning, toasts] of [
    ['the line says it all', true, lost, []],
    ['another screen is open', false, lost, [['warning', 'Main said why.']]],
    ['the reason is not known here', true, null, [['warning', 'Main said why.']]],
  ]) {
    const page = open({ recordShown });
    if (warning) page.send.onRecordingWarning(warning);
    page.send.onRecordingSavedDuringQuit(saved);
    await settle();
    assert.deepEqual(page.toasts, toasts, name);
  }
  const stopped = open({ recordShown: false, stop: { ...STOPPED, endReason: 'DESKTOP_ONLY_SOURCE_LOST' } });
  await stopped.stop();
  assert.deepEqual(stopped.toasts, [['warning', 'Desktop audio was lost, so the recording ended early. It was saved.']]);
});

test('a stop that hears that main has saved the recording does not tell it twice', async () => {
  let answer;
  const page = open({ library: [SAVED], stop: () => new Promise((resolve) => { answer = resolve; }) });
  const stopped = page.stop();
  await settle();
  page.send.onRecordingSavedDuringQuit({ audioPath: '/r/a.opus', duration: 1082, message: 'Saved.' });
  await settle();
  const first = page.line().children[0];
  assert.equal(page.text(), `Recording saved · 18:02 · ${WAITING}`);
  answer({ ...STOPPED, duration: 1082, alreadyPersistedForQuit: true });
  await stopped;
  assert.equal(page.line().children[0], first);

  // The event did not come, and the answer alone says it.
  const alone = open({ library: [SAVED], stop: { ...STOPPED, alreadyPersistedForQuit: true } });
  await alone.stop();
  assert.deepEqual([alone.state(), alone.text()], ['idle', `Recording saved · 42:10 · ${WAITING}`]);
});

test('a Stop pressed before the page hears that the recording ended and was saved shows only that', async () => {
  let answer;
  const page = open({ library: [SAVED], stop: () => new Promise((resolve) => { answer = resolve; }) });
  const stopped = page.stop();
  await settle();
  page.send.onRecordingSavedDuringQuit({ sessionId: 4, audioPath: '/r/a.opus', duration: 1082, message: 'Saved.', alert: true });
  answer({ success: true, alreadyPersistedForQuit: true });
  await stopped;
  assert.deepEqual([page.state(), page.text()], ['idle', `Recording ended early and was saved · 18:02 · ${WAITING}`]);
  // The event may name no reason, so the same is also a message. Nothing says that it is lost.
  assert.deepEqual(page.toasts, [['warning', 'Saved.']]);
});

test('an older recording does not touch the line or the state of a newer one', async () => {
  let answer;
  let library;
  const page = open({ stop: () => new Promise((resolve) => { answer = resolve; }), library: () => new Promise((resolve) => { library = resolve; }) });
  const stopped = page.stop();
  await settle();
  page.send.onRecordingSavedDuringQuit({ audioPath: '/r/a.opus', duration: 1082, message: 'Saved.' });
  await settle();
  // The next start begins while the older one is still being told.
  page.page.createStartAttempt();
  page.set({ activeRecordingAudioOnly: true, activeRecordingTranscriptionSelection: { engine: 'qwen3-asr' } });
  page.page.setRecordingState('starting');
  library([SAVED]);
  answer({ ...STOPPED, alreadyPersistedForQuit: true });
  await stopped;
  assert.deepEqual([page.state(), page.text(), page.run('activeRecordingAudioOnly'), page.run('activeRecordingTranscriptionSelection.engine')], ['starting', '', true, 'qwen3-asr']);
  page.send.onRecordingSavedDuringQuit({ audioPath: '/r/old.opus', duration: 3, message: 'Older.', alert: true });
  await settle();
  assert.deepEqual([page.state(), page.text(), page.toasts], ['starting', '', [['warning', 'Older.']]]);
});

test('an older recording that main saves late does not hide the one that runs', async () => {
  const older = { sessionId: 3, audioPath: '/r/old.opus', duration: 3, message: 'Older.', alert: true };
  for (const state of ['recording', 'stopping', 'cancelling', 'starting', 'countdown']) {
    const page = open({ state });
    page.page.setRecordingState(state);
    let scans = 0;
    page.page.electronAPI.scanRecordings = async () => { scans += 1; return { added: 0 }; };
    page.send.onRecordingSavedDuringQuit(older);
    await settle();
    assert.deepEqual([page.state(), page.text(), page.toasts, scans], [state, '', [['warning', 'Older.']], 1], state);
  }
  // The one that runs, and a main that does not name it.
  for (const sessionId of [4, undefined, null]) {
    const page = open();
    page.send.onRecordingSavedDuringQuit({ ...older, sessionId });
    await settle();
    assert.deepEqual([page.state(), page.text()], ['idle', 'Recording ended early and was saved · 00:03'], String(sessionId));
  }
  // A page that has no session yet cannot tell which one it is.
  const unnamed = open();
  unnamed.set({ activeRecordingSessionId: null });
  unnamed.send.onRecordingSavedDuringQuit(older);
  await settle();
  assert.deepEqual([unnamed.state(), unnamed.text()], ['idle', 'Recording ended early and was saved · 00:03']);
  // Nothing runs, so there is nothing to hide.
  const idle = open({ state: 'idle' });
  idle.send.onRecordingSavedDuringQuit(older);
  await settle();
  assert.deepEqual([idle.state(), idle.text()], ['idle', 'Recording ended early and was saved · 00:03']);
});

test('a save belongs to the recording that it names, also when nothing is recorded any more', async () => {
  const older = { sessionId: 3, audioPath: '/r/old.opus', duration: 3, message: 'Older.', alert: true };
  const record = (page, sessionId) => {
    page.page.createStartAttempt();
    page.page.setRecordingState('countdown');
    page.set({ activeRecordingSessionId: sessionId });
    page.page.setRecordingState('recording');
  };
  /** Session 3 has ended without its save, and session 4 was recorded after it. */
  const both = (options) => {
    const page = openWithScans({ state: 'idle', ...options });
    record(page, 3);
    page.page.setRecordingState('idle');
    record(page, 4);
    return page;
  };

  // The newer one has its line. The save of the older one is a message, and a look brings it to History.
  const saved = both();
  await saved.stop();
  const line = `Recording saved · 42:10 · ${WAITING}`;
  assert.equal(saved.text(), line);
  const looks = saved.scans.length;
  saved.send.onRecordingSavedDuringQuit(older);
  await saved.scans[looks].find();
  assert.deepEqual([saved.state(), saved.text(), saved.toasts, saved.scans.length], ['idle', line, [['warning', 'Older.']], looks + 1]);

  // The look for the newer one is still open when the older one is saved. Its failure is still told.
  const missing = both({ finalize: { success: false, code: 'PENDING_MEETING_PERSIST_FAILED', error: 'x' } });
  await missing.stop();
  const look = missing.scans.at(-1);
  missing.send.onRecordingSavedDuringQuit(older);
  await settle();
  await look.fail();
  assert.equal(missing.text(), `${KEPT} Open History and select Refresh to look for it.`);

  // The one it names, a main that does not name it, and a start that never got a recording.
  for (const sessionId of [4, undefined, null]) {
    const page = both();
    page.page.setRecordingState('idle');
    page.send.onRecordingSavedDuringQuit({ ...older, sessionId });
    await page.scans[0].find();
    assert.deepEqual([page.state(), page.text()], ['idle', 'Recording ended early and was saved · 00:03'], String(sessionId));
  }
  const failedStart = both();
  failedStart.page.setRecordingState('idle');
  failedStart.page.createStartAttempt();
  failedStart.page.setRecordingState('countdown');
  failedStart.page.setRecordingState('idle');
  failedStart.send.onRecordingSavedDuringQuit({ ...older, sessionId: 4 });
  await failedStart.scans[0].find();
  assert.deepEqual([failedStart.text(), failedStart.toasts], ['', [['warning', 'Older.']]]);

  // A discard that came too late: main saves the same recording.
  const discarded = both({ cancel: () => new Promise(() => {}) });
  void discarded.page.discardRecording();
  await settle();
  assert.equal(discarded.state(), 'cancelling');
  discarded.send.onRecordingSavedDuringQuit({ ...older, sessionId: 4 });
  await discarded.scans[0].find();
  assert.deepEqual([discarded.state(), discarded.text()], ['idle', 'Recording ended early and was saved · 00:03']);
});

test('a recording whose stop this window did not see through is not left without a word', async () => {
  const ENDED = 'Recording ended. If the audio was saved, it appears in History.';
  const reloaded = open({ state: 'idle', main: { state: 'stopping', sessionId: 4 } });
  await reloaded.page.hydrateRecordingStateFromMain();
  assert.equal(reloaded.state(), 'stopping');
  reloaded.answers.main = { state: 'idle' };
  await reloaded.tick();
  assert.deepEqual([reloaded.state(), reloaded.text(), reloaded.buttons()], ['idle', ENDED, ['Dismiss']]);

  // The stop took too long here, and main ended it later.
  const late = open({ stop: () => { late.answers.main = { state: 'stopping' }; throw new Error('Recording stop timeout'); } });
  late.page.setRecordingState('recording');
  await late.stop();
  assert.deepEqual([late.state(), late.text(), late.toasts.length], ['stopping', '', 1]);
  late.answers.main = { state: 'idle' };
  await late.tick();
  assert.deepEqual([late.state(), late.text()], ['idle', ENDED]);
});

/** A page whose looks for new recordings stay open. `scans` holds each of them. */
function openWithScans(options) {
  const scans = [];
  const page = open({ library: [SAVED], ...options });
  page.page.electronAPI.scanRecordings = () => new Promise((resolve, reject) => {
    scans.push({ find: async () => { resolve({ added: 1 }); await settle(); }, fail: async () => { reject(new Error('locked')); await settle(); } });
  });
  return { ...page, scans };
}

const OLDER = { ...SAVED, id: '3', audioPath: '/r/older.opus' };
const KEPT = 'The recording may not be in History yet. The audio is kept on this device.';
const ENDED_UNSEEN = 'Recording ended. If the audio was saved, it appears in History.';
/** The ways to a look for a recording: the page, what ends the recording, what the line says until the look ends, and what a failed look says. */
const LOOKS = {
  'it could not be added after a stop': [{ finalize: { success: false, code: 'PENDING_MEETING_PERSIST_FAILED', error: 'x' } }, (page) => page.stop(), '', KEPT],
  'it is not confirmed that it was added': [{ finalize: { success: true } }, (page) => page.stop(), '', KEPT],
  'main refused to transcribe it': [
    { finalize: new Error("Error invoking remote method 'finalize-recording-transcription': Error: Parakeet v3 transcribes 25 European languages with automatic detection.") },
    (page) => page.stop(), 'The recording could not be queued for transcription.', KEPT,
  ],
  'the page itself refuses its language': [{}, async (page) => {
    page.set({ activeRecordingTranscriptionSelection: { ...PARAKEET, language: 'fa' } });
    await page.stop();
  }, '', KEPT],
  'main could not add it before the stop': [{ stop: { success: false, code: 'RECORDING_HISTORY_SAVE_FAILED', message: 'Not added.' } }, (page) => page.stop(), '', KEPT],
  'main could not add it when it ended by itself': [{}, async (page) => {
    page.send.onRecordingFailed({ sessionId: 4, code: 'RECORDING_HISTORY_SAVE_FAILED', message: 'Not added.' });
    await settle();
  }, '', KEPT],
  'this window did not see the stop through': [{ state: 'idle', main: { state: 'stopping', sessionId: 4 } }, async (page) => {
    await page.page.hydrateRecordingStateFromMain();
    page.answers.main = { state: 'idle' };
    // It ends with the look.
    void page.tick();
    await settle();
  }, ENDED_UNSEEN, 'Recording ended. If the audio was saved, it may not be in History yet.'],
};

for (const [name, [options, end, before, notSure]] of Object.entries(LOOKS)) {
  test(`a look for the recording that fails is told, and so is the recording that one finds: ${name}`, async () => {
    const LOOK = `${notSure} Open History and select Refresh to look for it.`;
    const ended = async (more) => {
      const page = openWithScans({ ...options, ...more });
      page.set({ meetings: more?.library || [] });
      await end(page);
      assert.deepEqual([page.state(), page.text(), page.scans.length], ['idle', before, 1]);
      page.toasts.length = 0;
      return page;
    };

    const failed = await ended();
    await failed.scans[0].fail();
    assert.deepEqual([failed.text(), failed.buttons(), failed.toasts], [LOOK, ['Dismiss'], []]);

    const found = await ended({ library: [OLDER] });
    found.answers.library = [FOUND, OLDER];
    await found.scans[0].find();
    // An error that stands there stays: it is about the transcript, not about the audio.
    const isError = before && before !== ENDED_UNSEEN;
    assert.deepEqual([found.text(), found.toasts], [isError ? before : `Recording saved · 42:10 · ${WAITING}`, []]);

    // Nothing says "saved" when nothing was added, or more than this look can tell apart.
    for (const library of [[OLDER], ['8', '9'].map((id) => ({ ...SAVED, id, audioPath: `/r/${id}.opus` })).concat(OLDER)]) {
      const unsure = await ended({ library: [OLDER] });
      unsure.answers.library = library;
      await unsure.scans[0].find();
      assert.deepEqual([unsure.text(), unsure.toasts], [before, []]);
    }

    const elsewhere = await ended({ recordShown: false });
    await elsewhere.scans[0].fail();
    assert.deepEqual([elsewhere.text(), elsewhere.toasts], [LOOK, [['warning', LOOK]]]);

    const next = await ended();
    next.page.createStartAttempt();
    next.page.setRecordingState('starting');
    await next.scans[0].fail();
    assert.deepEqual([next.state(), next.text(), next.toasts], ['starting', '', [['warning', `${notSure} After this recording, open History and select Refresh to look for it.`]]]);
  });
}

test('a look that fails does not take the place of the news that main has saved the recording', async () => {
  const [options, end] = LOOKS['this window did not see the stop through'];
  const page = openWithScans({ ...options, recordShown: false });
  await end(page);
  page.send.onRecordingSavedDuringQuit({ sessionId: 4, audioPath: '/r/a.opus', duration: 1082, message: 'Saved.' });
  await page.scans[1].find();
  const saved = `Recording saved · 18:02 · ${WAITING}`;
  assert.equal(page.text(), saved);
  await page.scans[0].fail();
  assert.deepEqual([page.text(), page.toasts], [saved, []]);
});

test('a save of the recording before does not silence the failed look for this one', async () => {
  const page = openWithScans({ finalize: { success: false, code: 'PENDING_MEETING_PERSIST_FAILED', error: 'x' } });
  page.send.onRecordingSavedDuringQuit({ sessionId: 4, audioPath: '/r/a.opus', duration: 1082, message: 'Saved.' });
  await page.scans[0].find();
  assert.equal(page.text(), `Recording saved · 18:02 · ${WAITING}`);
  page.page.createStartAttempt();
  page.set({ activeRecordingSessionId: 5, activeRecordingTranscriptionSelection: PARAKEET });
  page.page.setRecordingState('recording');
  await page.stop();
  await page.scans[1].fail();
  assert.equal(page.text(), `${KEPT} Open History and select Refresh to look for it.`);
});

test('a recording that ends without a stop of this window is told, also while an older stop has no answer', async () => {
  const page = open({ stop: () => new Promise(() => {}), cancel: new Error('Stopping. (RECORDING_STOP_IN_PROGRESS)'), library: [SAVED] });
  void page.page.stopRecording();
  await settle();
  page.send.onRecordingSavedDuringQuit({ sessionId: 4, audioPath: '/r/a.opus', duration: 1082, message: 'Saved.' });
  await settle();
  // The next recording is already stopping in main when the user discards it.
  page.page.createStartAttempt();
  page.set({ activeRecordingSessionId: 5 });
  page.page.setRecordingState('recording');
  page.answers.main = { state: 'recording', sessionId: 5 };
  await page.discard();
  assert.deepEqual([page.state(), page.text()], ['stopping', '']);
  page.answers.main = { state: 'idle' };
  await page.tick();
  assert.deepEqual([page.state(), page.text()], ['idle', ENDED_UNSEEN]);
});

test('a stop tells its own outcome, also when the answer to an older stop comes while it runs', async () => {
  const older = { success: true, alreadyPersistedForQuit: true, audioPath: '/r/old.opus' };
  for (const [name, withOlderStop] of [['one stop', false], ['an older stop is answered late', true]]) {
    for (const [stop, text] of [
      [STOPPED, `Recording saved · 42:10 · ${WAITING}`],
      [{ success: false, message: 'Disk full.' }, `The recording could not be saved. ${HINT}`],
    ]) {
      const answers = [];
      const page = open({ stop: () => new Promise((resolve) => { answers.push(resolve); }), library: [SAVED], state: 'idle' });
      const record = () => { page.page.createStartAttempt(); page.page.setRecordingState('starting'); page.page.setRecordingState('recording'); };
      // What stands on the line at every change of the state, before the stop has told the rest.
      const seen = [];
      page.page.onRecordingStateChange(() => { seen.push(page.text()); });
      if (withOlderStop) {
        record();
        void page.page.stopRecording();
        page.send.onRecordingSavedDuringQuit({ audioPath: '/r/old.opus', duration: 3, message: 'Saved.' });
        await settle();
      }
      record();
      seen.length = 0;
      const stopped = page.page.stopRecording();
      if (withOlderStop) {
        answers[0](older);
        await settle();
        assert.equal(page.state(), 'stopping', name);
      }
      answers.at(-1)(stop);
      await stopped;
      await settle();
      assert.deepEqual([page.state(), page.text(), page.toasts], ['idle', text, []], name);
      assert.deepEqual(seen.filter((words) => words && words !== text), [], name);
    }
  }
});

const failsBy = (failure) => async (page) => { page.send.onRecordingFailed({ sessionId: 4, message: 'Broken pipe', ...failure }); await settle(); };
/** The ways a recording ends with an error: the page, what ends it, what the line says, and what only the log says. */
const FAILURES = {
  'the recorder ended by itself': [{}, failsBy({ code: 'RECORDER_EXITED' }), 'Recording failed. The recorder stopped unexpectedly.', 'Recording failed. The recorder stopped unexpectedly. Broken pipe'],
  'a source was lost and the rest was not saved': [{}, async (page) => {
    page.send.onRecordingWarning({ sessionId: 4, code: 'DESKTOP_ONLY_SOURCE_LOST', level: 'error', message: 'Lost.' });
    await failsBy({ code: 'RECORDER_EXITED' })(page);
  }, 'Recording failed. Desktop audio was lost.', 'Recording failed. Desktop audio was lost. Broken pipe'],
  'a quit that was cancelled': [{}, failsBy({ code: 'QUIT_CANCEL_STOP_FAILED' }), 'Recording failed. The recorder did not finish saving.', 'Recording failed. The recorder did not finish saving. Broken pipe'],
  'a quit that was cancelled, without a file': [{}, failsBy({ code: 'RECORDING_STOP_NO_AUDIO' }), 'Recording failed. No audio file was found.', 'Recording failed. No audio file was found. Broken pipe'],
  'a reason that is not known': [{}, failsBy({ code: 'NEW_CODE' }), 'Recording failed.', 'Recording failed. Broken pipe'],
  'a stop that saved nothing': [{ stop: { success: false, code: 'RECORDER_FAILED', message: 'Broken pipe' } }, (page) => page.stop(),
    `The recording could not be saved. ${HINT}`, `The recording could not be saved. ${HINT} Broken pipe`],
  'a stop after the recorder had ended': [{ stop: { success: false, code: 'RECORDER_EXITED', message: 'Broken pipe' } }, (page) => page.stop(),
    `The recording could not be saved. The recorder stopped unexpectedly. ${HINT}`, `The recording could not be saved. The recorder stopped unexpectedly. ${HINT} Broken pipe`],
  'a stop without a file': [{ stop: { success: true } }, (page) => page.stop(), `The recording could not be saved. No audio file was found. ${HINT}`, 'No audio file was found.'],
  'a stop that broke, and nothing runs': [{ stop: new Error('Broken pipe'), main: { state: 'idle' } }, (page) => page.stop(),
    `The recording could not be saved. ${HINT}`, `The recording could not be saved. ${HINT} Broken pipe`],
  'a save that broke': [{ finalize: new Error('Broken pipe') }, (page) => page.stop(),
    'The recording could not be queued for transcription.', 'The recording could not be queued for transcription. Broken pipe'],
  'a discard that was not confirmed': [{}, async (page) => {
    page.page.electronAPI.cancelRecording = async () => { page.answers.main = { state: 'idle' }; throw new Error('Broken pipe'); };
    await page.discard();
  }, 'Couldn’t confirm that the recording was discarded. If the audio was not discarded, AvaNevis will offer to recover it.', 'offer to recover it. Broken pipe'],
  'a discard that left files': [{}, async (page) => {
    page.page.electronAPI.cancelRecording = async () => {
      page.answers.main = { state: 'idle' };
      throw new Error('Error invoking remote method \'cancel-recording\': Error: The recording could not be fully deleted. Delete "a.capture" from your recordings folder.');
    };
    await page.discard();
  }, 'The recording could not be fully deleted. Delete "a.capture" from your recordings folder.', 'could not be fully deleted'],
};

for (const [name, [options, end, text, logged]] of Object.entries(FAILURES)) {
  test(`a recording that ended with an error is told once, in the line, without the raw text: ${name}`, async () => {
    const recorded = async (more) => {
      const page = open({ ...options, state: 'idle', ...more });
      page.page.createStartAttempt();
      page.page.setRecordingState('starting');
      page.page.setRecordingState('recording');
      await end(page);
      return page;
    };
    const page = await recorded();
    assert.deepEqual([page.state(), page.text(), page.buttons(), page.toasts], ['idle', text, ['Dismiss'], []]);
    assert.ok(page.line().classList.contains('is-failed'));
    assert.ok(page.byId('progress-log').textContent.includes(logged));
    page.button('Dismiss').click();
    assert.equal(page.line().childNodes.length, 0);

    // On another screen nobody sees the line, and it is there when they come back.
    const elsewhere = await recorded({ recordShown: false });
    assert.deepEqual([elsewhere.text(), elsewhere.toasts], [text, [['error', text]]]);

    // The next start takes it away, and its own outcome is no error.
    Object.assign(elsewhere.answers, { stop: STOPPED, finalize: QUEUED });
    elsewhere.page.setRecordingState('starting');
    assert.equal(elsewhere.text(), '');
    elsewhere.page.setRecordingState('recording');
    await elsewhere.stop();
    assert.deepEqual([elsewhere.text(), elsewhere.line().classList.contains('is-failed')], [`Recording saved · 42:10 · ${WAITING}`, false]);
  });
}

test('an error while the recording goes on, or while main is still busy with it, is a message and not its outcome', async () => {
  for (const [command, options, main, state, message] of [
    ['stop', { stop: new Error('Broken pipe') }, RUNNING, 'recording', 'The recording could not be stopped and is still running. Try again.'],
    ['discard', { cancel: new Error('Broken pipe') }, RUNNING, 'recording', 'Couldn’t discard the recording. It is still running. Try again.'],
    ['stop', { stop: new Error('Recording stop timeout') }, { state: 'stopping' }, 'stopping', `The recording could not be saved. The recorder did not finish saving. ${HINT}`],
  ]) {
    const page = open({ ...options, main });
    await page[command]();
    assert.deepEqual([page.state(), page.text(), page.toasts], [state, '', [['error', message]]]);
  }
});

test('the line stays through queue events, a finished transcript and a new History, until it is dismissed', async () => {
  const page = open();
  await page.stop();
  const first = page.line().children[0];
  page.set({ transcriptionQueueState: { seq: 9, jobs: [{ meetingId: '7', title: 'Standup', status: 'ready' }], waitingForUser: [] } });
  page.page.renderActivityList();
  await page.page.loadMeetingHistory();
  page.page.setRecordingState('idle');
  assert.equal(page.line().children[0], first);

  page.document.activeElement = page.button('Dismiss');
  page.button('Dismiss').click();
  assert.equal(page.line().childNodes.length, 0);
  assert.equal(page.document.activeElement, page.byId('record-btn'));
});

/** A queue snapshot of main, with the job of one recording or with none. */
function queue(page, seq, status, { meetingId = '7', phase = null, ...facts } = {}) {
  page.page.applyTranscriptionQueueState({ seq, jobs: status ? [{ meetingId, title: 'Standup', status, phase, ...facts }] : [], waitingForUser: [] });
}

const SAVED_LINE = 'Recording saved · 42:10';

test('the line follows the transcription of its recording and keeps its buttons', async () => {
  const page = open();
  await page.stop();
  const [button, words] = [page.button('Open in History'), page.line().querySelector('.record-result-text')];
  page.document.activeElement = button;
  queue(page, 1, 'queued');
  queue(page, 2, 'active');
  page.page.applyTranscriptionQueueState({ seq: 3, jobs: [{ meetingId: '8', status: 'ready' }, { meetingId: '7', status: 'active' }], waitingForUser: [] });
  assert.equal(page.text(), `${SAVED_LINE} · ${WAITING}`, 'still waiting, and another recording is not this one');
  queue(page, 4, 'failed');
  assert.equal(page.text(), `${SAVED_LINE} · Transcription failed.`);
  queue(page, 5, 'queued');
  assert.equal(page.text(), `${SAVED_LINE} · Waiting to be transcribed.`);
  queue(page, 6, 'ready', { meetingId: 7 });
  const said = words.children.at(-1).childNodes[0];
  queue(page, 7, 'ready');
  assert.equal(words.children.at(-1).childNodes[0], said, 'the same words are not written again');
  queue(page, 2, 'failed');
  assert.equal(page.text(), `${SAVED_LINE} · Transcript ready.`, 'an old snapshot changes nothing');
  assert.deepEqual([page.button('Open in History'), page.document.activeElement, page.line().querySelector('.record-result-text')], [button, button, words]);
});

test('a cancelled or removed job takes the words about the transcript out of the line', async () => {
  for (const [status, phase] of [['cancelled', 'cancelled'], ['failed', 'cancelled'], [null]]) {
    const page = open();
    await page.stop();
    queue(page, 1, 'queued');
    queue(page, 2, status, { phase });
    assert.equal(page.text(), SAVED_LINE, String(status));
  }
});

test('a job that ended before the line is drawn is in it from the start', async () => {
  const page = open();
  queue(page, 1, 'ready');
  await page.stop();
  assert.equal(page.text(), `${SAVED_LINE} · Transcript ready.`);
});

test('the line says when nothing was heard in the recording', async () => {
  const page = open();
  await page.stop();
  queue(page, 1, 'active');
  queue(page, 2, 'ready', { noSpeech: true });
  assert.equal(page.text(), `${SAVED_LINE} · No speech was heard in this recording.`);
});

test('a dismissed line, or one that a new start took away, does not come back with its job', async () => {
  for (const [leave, parts, said] of [
    [() => {}, 2, 'Transcript ready.'], // The same event does change a line that stands.
    [(page) => page.button('Dismiss').click(), 0, WAITING],
    [(page) => page.page.setRecordingState('starting'), 0, WAITING],
  ]) {
    const page = open();
    await page.stop();
    const words = page.line().querySelector('.record-result-text').children.at(-1);
    leave(page);
    queue(page, 1, 'ready');
    assert.deepEqual([page.line().childNodes.length, words.textContent], [parts, ` · ${said}`]);
  }
});

test('the end of a transcription is said once: by the line in sight, otherwise by the announcer', async () => {
  const job = (status, { meetingId = '7', title = 'Standup', phase = null } = {}) => ({ meetingId, title, status, phase });
  const dismiss = (page) => page.button('Dismiss').click();
  const leaveRecord = (page) => page.byId('record-tab').classList.remove('active');
  for (const [name, ended, said, before = () => {}, waitingForUser = []] of [
    ['ready, in the line', job('ready'), ''],
    ['failed, in the line', job('failed'), ''],
    ['the line does not say that it waits for the person', job('queued'), 'Standup: transcription needs attention.', () => {}, ['7']],
    ['another recording', job('ready', { meetingId: '8', title: 'Retro' }), 'Retro: transcript ready.'],
    ['another screen', job('failed'), 'Standup: transcription failed.', leaveRecord],
    ['a dismissed line', job('ready'), 'Standup: transcript ready.', dismiss],
    ['cancelled, kept as failed', job('failed', { phase: 'cancelled' }), '', leaveRecord],
    ['cancelled', job('cancelled', { phase: 'cancelled' }), '', leaveRecord],
  ]) {
    const page = open({ library: [SAVED] });
    page.page.setupQueueEvents();
    await page.stop();
    before(page);
    page.send.onTranscriptionQueueState({ seq: 1, jobs: [job('active')], waitingForUser: [] });
    page.send.onTranscriptionQueueState({ seq: 2, jobs: [ended], waitingForUser });
    assert.equal(page.run('jobAnnouncer').textContent, said, name);
    await settle();
  }
});

test('the next start takes the line away at once, and nothing takes the focus when a line appears', async () => {
  const page = open();
  const elsewhere = page.byId('elsewhere');
  elsewhere.focus();
  await page.stop();
  assert.equal(page.document.activeElement, elsewhere);
  assert.ok(page.text());
  page.page.setRecordingState('starting');
  assert.deepEqual([page.line().childNodes.length, page.document.activeElement], [0, elsewhere]);
});

test('Open in History opens the recording that the line names, also after the list changed', async () => {
  const page = open();
  await page.stop();
  page.set({ currentRecordingMeeting: { id: '9' }, meetings: [{ id: '9' }, SAVED] });
  page.button('Open in History').click();
  await settle();
  assert.deepEqual([page.opened, page.text() !== ''], [['7'], true]);

  // It is gone from History meanwhile.
  page.set({ meetings: [] });
  page.button('Open in History').click();
  await settle();
  assert.deepEqual([page.opened, page.toasts], [['7'], [['warning', 'This recording is no longer in History.']]]);
});

test('the buttons are real buttons with names', async () => {
  const page = open();
  await page.stop();
  assert.deepEqual(page.line().querySelectorAll('button').map((button) => [button.type, button.textContent, button.getAttribute('aria-label')]), [
    ['button', 'Open in History', null], ['button', '×', 'Dismiss'],
  ]);
});

test('a start that main cancelled by itself says that nothing was saved', async () => {
  const page = open({ state: 'idle' });
  page.page.runRecordingPreflightChecks = async () => true;
  page.page.electronAPI.startRecording = async () => ({ success: false, code: 'RECORDING_STOPPED', cancelled: true });
  page.run('micSelect').value = 'mic';
  await page.page.startRecording('mic-only');
  await settle();
  assert.deepEqual([page.state(), page.text(), page.buttons()], ['idle', 'Recording stopped before it started. Nothing was saved.', ['Dismiss']]);
});

test('a recorder log, a Python exception, an Errno, a prefix and a home path reach the log and no message', async () => {
  const log = 'Recording stopped with exit code 1: \nTraceback (most recent call last):\n  File "C:\\Users\\Jane Doe\\app\\r.py", line 3\nOSError: [Errno 28] No space left on device: \'/home/jane/a.pcm\'';
  const prefixed = new Error(`Error invoking remote method 'stop-recording': Error: ${log}`);
  for (const [name, options, said] of [
    ['still running', { stop: prefixed }, ['The recording could not be stopped and is still running. Try again. Storage is full.']],
    ['nothing runs', { stop: prefixed, main: { state: 'idle' }, recordShown: false }, [`The recording could not be saved. Storage is full. ${HINT}`]],
    ['not queued', { finalize: prefixed, recordShown: false }, ['The recording could not be queued for transcription. Storage is full.']],
  ]) {
    const page = open(options);
    await page.stop();
    assert.deepEqual(page.toasts.map(([, message]) => message), said, name);
    assert.doesNotMatch(`${page.text()} ${page.toasts.join()}`, /Traceback|Errno|exit code|invoking|Jane|jane/, name);
    assert.match(page.byId('progress-log').textContent, /\[Errno 28\] No space left on device/, name);
    assert.match(page.details.at(-1), /Traceback[\s\S]*\[Errno 28\]/, name);
    assert.doesNotMatch(page.details.at(-1), /Jane|jane|invoking/, name);
  }
});

test('a failed discard, a failed recording and a failed start show none of them either', async () => {
  const raw = 'Stopping recording...\nTraceback (most recent call last):\n  File "C:\\Users\\Jane Doe\\app\\r.py", line 3\nOSError: [Errno 28] No space left on device: \'/home/jane/a.pcm\'';
  const prefixed = new Error(`Error invoking remote method 'cancel-recording': Error: ${raw}`);
  for (const [name, act] of [
    ['discard not confirmed', async (page) => { page.answers.cancel = () => { page.answers.main = { state: 'idle' }; return prefixed; }; await page.discard(); }],
    ['failed while recording', async (page) => { page.send.onRecordingFailed({ sessionId: 4, code: 'RECORDER_FAILED', message: raw }); await settle(); }],
    ['failed to start', async (page) => {
      page.page.reportStartFailure(Object.assign(new Error(raw), { startFailure: { success: false, code: 'STARTUP_FAILED', reason: 'RECORDER_FAILED', message: raw } }), 2);
    }],
  ]) {
    const page = open();
    page.alerts = [];
    page.page.alert = (text) => { page.alerts.push(text); };
    await act(page);
    const said = [page.text(), ...page.toasts.map(([, message]) => message), ...page.alerts].join(' ');
    assert.match(said, /Storage is full\./, name);
    assert.doesNotMatch(`${said} ${page.byId('status-text').textContent}`, /Traceback|Errno|Stopping recording|invoking|Jane|jane/, name);
    assert.doesNotMatch(page.details.join(), /invoking remote|Jane|jane/, name);
    assert.match(page.byId('progress-log').textContent, /\[Errno 28\] No space left on device/, name);
  }
});

test('a recording that was saved while something went wrong is told once: in the line, or in a message on another screen', async () => {
  const stop = { ...STOPPED, success: false, code: 'RECORDER_FAILED', message: "Recorder failed: [Errno 28] No space left on device: '/home/jane/a.opus'" };
  const line = `Recording saved with errors · 42:10 · Storage is full. · ${WAITING}`;
  for (const [recordShown, toasts] of [[true, []], [false, [['error', 'Something went wrong while saving the recording. Storage is full.']]]]) {
    const page = open({ stop, recordShown });
    await page.stop();
    assert.deepEqual([page.text(), page.toasts], [line, toasts], String(recordShown));
    assert.match(page.byId('progress-log').textContent, /\[Errno 28\] No space left on device/);
  }
  // A recording that could also not be queued keeps the reason in its line.
  const unqueued = open({ stop, finalize: { success: false, code: 'TRANSCRIPTION_ADMISSION_FAILED', error: 'The queue is closed.', meeting: SAVED } });
  await unqueued.stop();
  assert.equal(unqueued.text(), 'Recording saved with errors · 42:10 · Storage is full. · Transcription did not start.');
});

test('a tag that main saved with the recording is not stored again, and a newer choice is', async () => {
  const payload = { sessionId: 4, audioPath: '/r/a.opus', duration: 1082, message: 'Saved.', savedTag: 'lecture' };
  for (const [name, chosen, inHistory, saves] of [
    ['the same', 'lecture', 'lecture', []],
    ['chosen after main began to save', 'music', 'lecture', [['7', { tag: 'music' }]]],
    ['chosen in History meanwhile', 'music', 'meeting', []],
    ['a page that was loaded again does not know it', null, 'lecture', []],
  ]) {
    const page = open({ library: [{ ...SAVED, tag: inHistory }] });
    const sent = [];
    page.page.electronAPI.updateMeeting = async (id, change) => { sent.push([id, { ...change }]); return { ...SAVED, ...change }; };
    page.set({ selectedRecordingTag: chosen, activeRecordingTag: chosen });
    page.send.onRecordingSavedDuringQuit(payload);
    await settle(); await settle();
    assert.deepEqual(sent, saves, name);
    assert.deepEqual([page.run('selectedRecordingTag'), page.toasts], [null, []], name);
  }
});

test('main hears of each tag that is chosen while it records, and a failure of that changes nothing', async () => {
  const page = open();
  const told = [];
  let failing = false;
  page.page.electronAPI.setRecordingTag = async (request) => { told.push({ ...request }); if (failing) throw new Error('gone'); return { success: true }; };
  page.page.setupMeetingTagListeners();
  let pick;
  page.page.toggleTagPickerPopover = ({ onSelect }) => { pick = onSelect; };
  page.byId('recording-tag-btn').click();
  pick('lecture');
  failing = true;
  pick(null);
  await settle();
  assert.deepEqual(told, [{ sessionId: 4, tag: 'lecture' }, { sessionId: 4, tag: null }]);
  assert.deepEqual([page.state(), page.toasts], ['recording', []]);

  // Between two recordings the choice is only kept for the next start.
  page.set({ recordingState: 'idle' });
  pick('music');
  assert.deepEqual([told.length, page.run('selectedRecordingTag'), page.run('activeRecordingTag')], [2, 'music', null]);
});
