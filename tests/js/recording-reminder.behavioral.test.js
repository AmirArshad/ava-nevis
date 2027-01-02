'use strict';

/**
 * The reminder before the first recording: it asks once, for every way to start, starts nothing
 * until it is answered, and only "Start recording" is remembered.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const SETTINGS = 'avanevis-settings';
const REMINDER = 'Recording other people may need their permission, depending on local law. Recordings stay on this computer.';

/** A page that is Ready. `started` holds the request of each recorder start, `begun` everything a start does before it. */
function open({ settings = {}, storage = {}, values = {} } = {}) {
  const store = new Map(settings === null ? [] : [[SETTINGS, JSON.stringify(settings)]]);
  const started = [];
  const begun = [];
  const loaded = loadRendererPage({
    electronAPI: {
      startRecording: async (request) => { started.push(plain(request)); return { success: true, sessionId: 1, startedAt: 5000 }; },
      ...Object.fromEntries(['onRecordingProgress', 'onRecordingInitProgress', 'onTranscriptionProgress', 'onDiarizationProgress', 'onSummaryProgress', 'onAudioLevels', 'onRecordingWarning', 'onRecordingFailed']
        .map((name) => [name, () => () => {}])),
    },
    globals: {
      localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: (key) => { store.delete(key); }, ...storage },
    },
  });
  const { page, run, set, document, byId } = loaded;
  for (const name of ['button-icon', 'button-text']) {
    const part = document.createElement('span');
    part.className = name;
    byId('record-btn').append(part);
  }
  document.body.append(byId('record-btn'), byId('record-mode-toggle'), byId('record-mode-menu'));
  page.stopMicPreflight = async () => { begun.push('stop mic test'); };
  page.runRecordingPreflightChecks = async (request) => { begun.push(['preflight', plain(request)]); return true; };
  page.startRecordingPresencePoll = () => {};
  const { setRecordingState } = page;
  page.setRecordingState = (state) => { begun.push(state); setRecordingState(state); };
  set({
    recordingHydrated: true, isInitializing: false, recordingState: 'idle', selectedRecordingTag: 'lecture', parakeetEngineStatus: { status: 'ready' },
    audioVisualizer: { start() {}, stop() {}, setSourceMuted() {}, updateLevels() {} }, ...values,
  });
  run('micSelect').value = 'mic-1';
  run('desktopSelect').value = 'desk-1';
  const dialog = () => document.body.children.find((child) => child.classList.contains('question-dialog')) || null;
  const answer = (label) => dialog().querySelectorAll('button').find((button) => button.textContent === label).click();
  return {
    ...loaded, started, begun, dialog,
    stored: () => JSON.parse(store.get(SETTINGS) || '{}').recordingReminderSeen,
    state: () => run('recordingState'),
    answer: async (label) => { answer(label); await settle(); },
    escape: async () => { document.fire('keydown', { key: 'Escape' }); await settle(); },
    beside: async () => { const overlay = dialog(); overlay.fire('click', { target: overlay }); await settle(); },
    press: async () => { byId('record-btn').focus(); page.handleRecordButtonClick(); await settle(); },
    start: async (mode) => { void page.startRecording(mode); await settle(); },
  };
}

const NOTHING = { started: [], begun: [], stored: undefined, state: 'idle' };
const outcome = (page) => ({ started: page.started, begun: page.begun, stored: page.stored(), state: page.state() });

test('the first start asks, also for an existing user, and begins nothing until it is answered', async () => {
  for (const settings of [null, {}, { hasRecordedBefore: true, onboardingCompleted: true, onboardingVersion: 1 }, { recordingReminderSeen: 'yes' }, { recordingReminderSeen: false }]) {
    const page = open({ settings, values: { isFirstRecording: !settings?.hasRecordedBefore } });
    await page.press();
    const dialog = page.dialog();
    assert.equal(dialog.querySelector('h2').textContent, 'Before you record');
    assert.deepEqual(dialog.querySelectorAll('p').map((line) => line.textContent), [REMINDER]);
    assert.deepEqual(dialog.querySelectorAll('button').map((button) => [button.textContent, button.className]), [['Cancel', 'btn btn-secondary'], ['Start recording', 'btn btn-primary']]);
    assert.equal(page.document.activeElement.textContent, 'Cancel');
    assert.deepEqual([page.started, page.begun, page.state()], [[], [], 'idle'], JSON.stringify(settings));
  }
});

test('Cancel, Escape and a click beside it start nothing, store nothing and ask again', async () => {
  const page = open();
  for (const leave of [() => page.answer('Cancel'), page.escape, page.beside]) {
    await page.press();
    assert.ok(page.dialog());
    await leave();
    assert.equal(page.dialog(), null);
    assert.deepEqual(outcome(page), NOTHING);
    assert.equal(page.document.activeElement, page.byId('record-btn'));
  }
  await page.press();
  assert.ok(page.dialog(), 'the next start asks again');
});

test('"Start recording" starts with the choices of the click, and the next start does not ask', async () => {
  const page = open();
  await page.start('desktop-only');
  await page.answer('Start recording');
  assert.equal(page.stored(), true);
  assert.deepEqual(page.begun.slice(0, 3), ['starting', 'stop mic test', ['preflight', { micId: 'mic-1', desktopId: 'desk-1', captureMode: 'desktop-only' }]]);
  assert.deepEqual(page.started.map(({ captureMode, micId, loopbackId, audioOnly }) => [captureMode, micId, loopbackId, audioOnly]), [['desktop-only', 'mic-1', 'desk-1', false]]);
  assert.deepEqual([page.state(), page.run('activeRecordingTag')], ['recording', 'lecture']);

  page.page.setRecordingState('idle');
  await page.start('mic-only');
  assert.equal(page.dialog(), null);
  assert.equal(page.started[1].captureMode, 'mic-only');
});

test('a start that was cancelled leaves nothing of its choices for the next one', async () => {
  const page = open({ values: { parakeetEngineStatus: { status: 'not-installed' } } });
  await page.start('desktop-only');
  page.byId('parakeet-pre-record-audio-only-btn').click();
  await settle();
  assert.ok(page.dialog(), 'the question about the engine comes first');
  await page.answer('Cancel');
  assert.deepEqual(outcome(page), NOTHING);

  page.set({ parakeetEngineStatus: { status: 'ready' } });
  await page.start('mic-only');
  await page.answer('Start recording');
  assert.deepEqual(page.started.map(({ captureMode, audioOnly }) => [captureMode, audioOnly]), [['mic-only', false]]);
});

test('"Record audio only" holds through the reminder, and Cancel gives the focus back to Start', async () => {
  const page = open({ values: { parakeetEngineStatus: { status: 'not-installed' } } });
  const recordAudioOnly = async () => {
    await page.press();
    page.byId('parakeet-pre-record-audio-only-btn').click();
    await settle();
  };
  await recordAudioOnly();
  await page.answer('Cancel');
  assert.equal(page.document.activeElement, page.byId('record-btn'));
  await recordAudioOnly();
  await page.answer('Start recording');
  assert.equal(page.started[0].audioOnly, true);

  // Without a start there is nothing to remind of.
  const setup = open({ values: { parakeetEngineStatus: { status: 'not-installed' } } });
  setup.page.openSettingsAtTranscription = () => {};
  setup.page.window.electronAPI.getFreeDiskSpace = async () => ({ availableBytes: 5e9 });
  setup.page.showQuestionDialog = async () => 'cancel';
  await setup.press();
  setup.byId('parakeet-pre-record-setup-btn').click();
  await settle();
  assert.equal(setup.dialog(), null);
});

test('the source menu asks too, starts its own mode, and gets the focus back', async () => {
  const page = open();
  page.page.setupEventListeners();
  const menu = page.byId('record-mode-menu');
  const choose = async (captureMode) => {
    page.page.openRecordModeMenu();
    const item = page.document.createElement('button');
    item.dataset.captureMode = captureMode;
    item.focus();
    menu.fire('click', { target: item });
    await settle();
  };
  await choose('mic-only');
  assert.ok(page.dialog());
  assert.equal(menu.hidden, true);
  await page.answer('Cancel');
  assert.equal(page.document.activeElement, page.byId('record-mode-toggle'));
  assert.deepEqual(page.started, []);
  await choose('desktop-only');
  await page.answer('Start recording');
  assert.deepEqual(page.started.map(({ captureMode }) => captureMode), ['desktop-only']);
});

test('a second start while it is open opens no second question and starts nothing', async () => {
  const page = open();
  await page.start('desktop-only');
  const first = page.dialog();
  await page.start('mic-only');
  await page.press();
  assert.equal(page.dialog(), first);
  assert.equal(page.document.body.children.filter((child) => child.classList.contains('question-dialog')).length, 1);
  await page.answer('Start recording');
  assert.deepEqual(page.started.map(({ captureMode }) => captureMode), ['desktop-only']);
});

test('when the page is no longer Ready after the answer, nothing starts', async () => {
  for (const [name, values] of [['a quit began', { rendererQuitCommitted: true }], ['the state is not confirmed', { recordingHydrated: false }], ['something records', { recordingState: 'recording' }]]) {
    const page = open();
    await page.start('mic-only');
    page.set(values);
    await page.answer('Start recording');
    assert.deepEqual([page.started, page.begun, page.stored()], [[], [], true], name);
  }
  // A recording that was found meanwhile must not stand behind a question that covers its Stop button.
  const found = open();
  await found.start('mic-only');
  found.page.setRecordingState('recording');
  await settle();
  assert.deepEqual([found.dialog(), found.started, found.stored(), found.state()], [null, [], undefined, 'recording']);
});

test('a preference that cannot be stored or read never blocks a recording, and is asked for again', async () => {
  const fail = () => { throw new Error('storage'); };
  for (const [name, storage] of [['write', { setItem: fail }], ['read', { getItem: fail }], ['damaged', { getItem: () => '{' }], ['empty', { getItem: () => 'null' }]]) {
    const page = open({ storage });
    await page.start('mic-only');
    await page.answer('Start recording');
    assert.equal(page.started.length, 1, name);
    page.page.setRecordingState('idle');
    await page.start('mic-only');
    assert.ok(page.dialog(), name);
  }
});

test('a start that fails after the answer does not ask again', async () => {
  const page = open();
  page.page.runRecordingPreflightChecks = async () => false;
  await page.start('mic-only');
  await page.answer('Start recording');
  assert.deepEqual([page.state(), page.started, page.stored()], ['idle', [], true]);
  await page.start('mic-only');
  assert.equal(page.dialog(), null);
});

test('a start without a source is refused before the reminder', async () => {
  const page = open();
  page.run('micSelect').value = '';
  await page.start('mic-only');
  assert.equal(page.dialog(), null);
});
