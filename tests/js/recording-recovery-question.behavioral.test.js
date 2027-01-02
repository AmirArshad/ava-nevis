'use strict';

/** The question about an interrupted recording: what its buttons do, and that it waits for other questions. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const FOUND = {
  status: 'available', failed: [], promptEligible: true, activeCandidateIndex: null,
  candidates: [{ captureName: 'a.capture', approxBytes: 900 }], totals: { count: 1, approxBytes: 900 },
};

/** The page with an interrupted recording. `calls` holds what main was asked to do. */
async function open({ settings = { recordingReminderSeen: true }, values = {}, found = true, state: first = null, api = {} } = {}) {
  const calls = [];
  const waiting = [];
  let state = first || (found ? FOUND : { status: 'idle' });
  const loaded = loadRendererPage({
    globals: { setTimeout: (run, ms) => { if (ms === 0) waiting.push(run); return 0; } },
    electronAPI: {
      getRecordingRecoveryState: async () => { calls.push('ask'); return state; },
      deferRecordingRecovery: async () => { calls.push('later'); return { ...state, promptEligible: false }; },
      recoverRecording: async (options) => { calls.push(['recover', plain(options) ?? null]); return { success: true }; },
      startRecording: async () => { calls.push('start'); return { success: true, sessionId: 1, startedAt: 5000 }; },
      listMeetings: async () => [], scanRecordings: async () => ({ added: 0 }),
      ...api,
    },
  });
  const { page, byId, set, run, document } = loaded;
  for (const name of ['button-icon', 'button-text']) {
    const part = document.createElement('span');
    part.className = name;
    byId('record-btn').append(part);
  }
  document.body.append(byId('record-btn'));
  page.saveSettings(settings);
  page.runRecordingPreflightChecks = async () => true;
  set({
    recordingState: 'idle', recordingHydrated: true, isInitializing: false, parakeetEngineStatus: { status: 'ready' },
    transcriptionEnginePreferences: { activeEngine: 'parakeet', transcriptionLanguage: 'en' },
    audioVisualizer: { start() {}, stop() {}, setSourceMuted() {} }, ...values,
  });
  run('micSelect').value = 'mic-1';
  run('desktopSelect').value = 'desk-1';
  page.setupRecordingRecoveryUi();
  await page.queryRecordingRecoveryState();
  await settle();
  calls.length = 0;
  return {
    ...loaded, calls,
    isOpen: () => run('recoveryPromptOpen'),
    tell: async (next) => { state = next; await page.queryRecordingRecoveryState(); await settle(); },
    find: async () => { state = FOUND; await page.queryRecordingRecoveryState(); await settle(); },
    press: async (id) => { byId(id).click(); await settle(); await settle(); },
    escape: async () => { document.fire('keydown', { key: 'Escape' }); await settle(); },
    /** What was put off until the running work is done. */
    after: async () => { waiting.splice(0).forEach((work) => work()); await settle(); },
    question: () => document.body.children.find((child) => child.classList.contains('question-dialog')) || null,
    answer: async (label) => {
      document.body.children.find((child) => child.classList.contains('question-dialog')).querySelectorAll('button').find((button) => button.textContent === label).click();
      await settle(); await settle();
    },
  };
}

test('"Later" and Escape put it off in main and recover nothing', async () => {
  for (const act of [(page) => page.press('recording-recovery-later-btn'), (page) => page.escape()]) {
    const page = await open();
    assert.equal(page.isOpen(), true);
    await act(page);
    assert.deepEqual([page.calls, page.isOpen()], [['later'], false]);
  }
});

test('"Recover Now" recovers once, also when it is pressed twice, and not while something is recorded', async () => {
  let answer;
  const page = await open({ api: { recoverRecording: () => new Promise((resolve) => { page.calls.push('recover'); answer = resolve; }) } });
  await page.press('recording-recovery-now-btn');
  await page.press('recording-recovery-now-btn');
  await page.press('recording-recovery-later-btn');
  assert.deepEqual([page.calls, page.isOpen()], [['recover'], false]);
  answer({ success: true });
  await settle();

  for (const state of ['starting', 'countdown', 'recording', 'stopping', 'cancelling']) {
    const busy = await open();
    busy.set({ recordingState: state });
    await busy.press('recording-recovery-now-btn');
    assert.deepEqual(busy.calls, [], state);
  }
});

test('a change that comes while main is asked makes the page ask once more, and the newest answer counts', async () => {
  const page = await open({ found: false });
  const answers = [];
  page.page.electronAPI.getRecordingRecoveryState = () => new Promise((resolve) => { answers.push(resolve); });
  const first = page.page.queryRecordingRecoveryState();
  void page.page.queryRecordingRecoveryState();
  void page.page.queryRecordingRecoveryState();
  assert.equal(answers.length, 1);
  answers[0]({ status: 'idle' });
  await settle();
  assert.equal(answers.length, 2);
  answers[1](FOUND);
  await first;
  assert.deepEqual([answers.length, page.isOpen()], [2, true]);
});

test('it waits while the reminder is open, and a start that was agreed to goes first', async () => {
  const page = await open({ settings: {}, found: false });
  void page.page.startRecording('mic-only');
  await settle();
  assert.ok(page.question());
  await page.find();
  assert.equal(page.isOpen(), false);
  await page.answer('Start recording');
  await page.after();
  assert.deepEqual([page.calls.filter((call) => call === 'start').length, page.run('recordingState'), page.isOpen()], [1, 'recording', false]);
  page.page.setRecordingState('idle');
  await settle();
  assert.equal(page.isOpen(), true, 'it comes when the recording is over');
});

test('it comes as soon as the other question is answered with no', async () => {
  const reminder = await open({ settings: {}, found: false });
  void reminder.page.startRecording('mic-only');
  await settle();
  await reminder.find();
  await reminder.answer('Cancel');
  await reminder.after();
  assert.deepEqual([reminder.isOpen(), reminder.calls.includes('start')], [true, false]);

  const engine = await open({ found: false, values: { parakeetEngineStatus: { status: 'not-installed' } } });
  void engine.page.startRecording('mic-only');
  await settle();
  await engine.find();
  assert.deepEqual([engine.run('parakeetPreRecordModalOpen'), engine.isOpen()], [true, false]);
  await engine.press('parakeet-pre-record-cancel-btn');
  await engine.after();
  assert.equal(engine.isOpen(), true);

  // Nothing waits, so the end of a question opens nothing.
  const quiet = await open({ settings: {}, found: false });
  void quiet.page.startRecording('mic-only');
  await settle();
  await quiet.answer('Cancel');
  await quiet.after();
  assert.equal(quiet.isOpen(), false);
});

test('it stays away while a start still asks about the engine, so that the reminder can be answered', async () => {
  for (const [title, decide, starts, state] of [
    ['the person goes on', (page) => page.answer('Start recording'), 1, 'recording'],
    ['the person stops', (page) => page.answer('Cancel'), 0, 'idle'],
  ]) {
    let ready;
    const page = await open({
      settings: {}, found: false, values: { parakeetEngineStatus: null },
      api: { getTranscriptionEngineStatus: () => new Promise((resolve) => { ready = resolve; }) },
    });
    const starting = page.page.startRecording('mic-only');
    await settle();
    await page.find();
    await page.after();
    assert.equal(page.isOpen(), false, 'also before the first question is on the screen');
    ready({ status: 'ready' });
    await settle(); await settle();
    assert.deepEqual([Boolean(page.question()), page.isOpen()], [true, false], title);
    await decide(page);
    await starting;
    await page.after();
    assert.deepEqual([page.calls.filter((call) => call === 'start').length, page.run('recordingState'), page.isOpen()], [starts, state, state === 'idle'], title);
    page.page.setRecordingState('idle');
    await settle();
    assert.equal(page.isOpen(), true, title);
  }
});

test('it comes when a start is given up without a question', async () => {
  let ready;
  const page = await open({
    found: false, values: { parakeetEngineStatus: null },
    api: { getTranscriptionEngineStatus: () => new Promise((resolve) => { ready = resolve; }) },
  });
  for (const giveUp of [() => { page.run('micSelect').value = ''; }, () => { page.set({ hasSeenRecordingReminder: () => { throw new Error('broken'); } }); }]) {
    page.run('micSelect').value = 'mic-1';
    page.set({ parakeetEngineStatus: null });
    const starting = page.page.startRecording('mic-only').catch(() => {});
    await settle();
    await page.find();
    giveUp();
    ready({ status: 'ready' });
    await starting;
    assert.equal(page.isOpen(), false);
    await page.after();
    assert.equal(page.isOpen(), true);
    await page.press('recording-recovery-later-btn');
  }
});

const SHORT = {
  ...FOUND, candidates: [{ ...FOUND.candidates[0], missingEnd: {
    key: 'mic:576000', tracks: [{ track: 'mic', seconds: 12, state: 'short' }], ofSeveralTracks: false, secondsLeft: 3600,
  } }],
};
const SHORT_TEXT = 'The last 12 seconds of this recording are missing. 1 hour of audio can be saved to Library, with silence for the missing part.';

test('a recording without its end is saved only by the button that says so, for the loss that was shown', async () => {
  const page = await open({ api: { getRecordingRecoveryState: async () => structuredClone(SHORT) } });
  assert.equal(page.isOpen(), true);
  assert.equal(page.byId('recording-recovery-body').textContent, SHORT_TEXT);
  assert.equal(page.byId('recording-recovery-now-btn').textContent, 'Save available audio');
  // The state changes behind the open question. The choice stays the one for what the person reads.
  page.run('recoveryState').candidates[0] = { ...SHORT.candidates[0], missingEnd: { ...SHORT.candidates[0].missingEnd, key: 'mic:999' } };
  page.byId('recording-recovery-now-btn').click();
  await page.press('recording-recovery-now-btn');
  assert.deepEqual(page.calls.filter(([name]) => name === 'recover'), [['recover', { captureName: 'a.capture', acceptMissingEnd: 'mic:576000' }]]);
});

test('the banner offers the same after "Later", which saves nothing', async () => {
  const page = await open({ api: {
    getRecordingRecoveryState: async () => structuredClone(SHORT),
    deferRecordingRecovery: async () => { page.calls.push('later'); return { ...structuredClone(SHORT), promptEligible: false }; },
  } });
  await page.press('recording-recovery-later-btn');
  assert.deepEqual([page.calls, page.isOpen()], [['later'], false]);
  assert.equal(page.byId('recording-recovery-banner-text').textContent, SHORT_TEXT);
  assert.equal(page.byId('recording-recovery-banner-primary').textContent, 'Save available audio');
  await page.press('recording-recovery-banner-primary');
  assert.deepEqual(page.calls[1], ['recover', { captureName: 'a.capture', acceptMissingEnd: 'mic:576000' }]);
});

// --- a saved recording whose file is gone --------------------------------------------------------

const lostFile = (name, title = `Title ${name}`) => ({ captureName: `${name}.capture`, title, startedAtIso: '2026-12-14T08:30:00.000Z' });
const withLost = (...names) => ({ status: 'idle', candidates: [], failed: [], savedFileGone: names.map((name) => lostFile(name)) });
const told = (page) => page.page.loadSettings().savedFileGoneTold;

test('a lost file is told once, and after "Later" or Escape the next start does not ask again', async () => {
  for (const say of [(page) => page.answer('Later'), (page) => page.escape()]) {
    const page = await open({ state: withLost('a') });
    assert.match(page.question().textContent, /Saved audio file is missing.*"Title a"/);
    await say(page);
    await page.after();
    assert.deepEqual([page.question(), page.calls, plain(told(page))], [null, [], ['a.capture']]);
    await page.tell(withLost('a'));
    assert.equal(page.question(), null);

    const next = await open({ state: withLost('a'), settings: { recordingReminderSeen: true, savedFileGoneTold: ['a.capture'] } });
    assert.equal(next.question(), null);
    await next.tell(withLost('a', 'b'));
    assert.match(next.question().textContent, /"Title b"/);
    assert.doesNotMatch(next.question().textContent, /Title a/);
  }
});

test('"Save again" saves each one that was named, and nothing else', async () => {
  const page = await open({ state: withLost('a', 'b') });
  await page.answer('Save again');
  await settle();
  assert.deepEqual(page.calls.filter((call) => Array.isArray(call)), [
    ['recover', { captureName: 'a.capture', saveAgain: true }], ['recover', { captureName: 'b.capture', saveAgain: true }],
  ]);
  assert.deepEqual(plain(told(page)), ['a.capture', 'b.capture']);
});

test('it waits for the question about interrupted recordings, for other questions and for a recording', async () => {
  const both = { ...FOUND, savedFileGone: [lostFile('a')] };
  const page = await open({ state: both });
  assert.deepEqual([page.isOpen(), page.question()], [true, null]);
  await page.tell({ ...both, promptEligible: false });
  await page.press('recording-recovery-later-btn');
  await settle();
  assert.ok(page.question());

  const busy = await open({ found: false });
  busy.set({ recordingState: 'recording' });
  await busy.tell(withLost('a'));
  assert.equal(busy.question(), null);
  busy.page.setRecordingState('idle');
  await settle();
  assert.ok(busy.question());
  // A recording that is found meanwhile closes it. That is no answer.
  busy.page.setRecordingState('recording');
  await settle();
  assert.deepEqual([busy.question(), told(busy)], [null, undefined]);

  const reminder = await open({ settings: {}, found: false });
  void reminder.page.startRecording('mic-only');
  await settle();
  await reminder.tell(withLost('a'));
  assert.match(reminder.question().textContent, /Before you record/);
  await reminder.answer('Cancel');
  await reminder.after();
  assert.match(reminder.question().textContent, /saved audio file/i);
});

test('settings that cannot be written do not make it ask twice in one start', async () => {
  const page = await open({ state: withLost('a') });
  page.page.saveSettings = () => {};
  page.set({ saveSettings: () => {} });
  await page.answer('Later');
  await page.tell(withLost('a'));
  assert.equal(page.question(), null);
});
