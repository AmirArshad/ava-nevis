'use strict';

/**
 * Discard on the Record screen: when it asks, what the question says, and that the recording it
 * throws away is still the one the user was asked about. The page keeps running meanwhile.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const RUNNING = { state: 'recording', sessionId: 4 };
const DISCARDED = { success: true, cancelled: true };

/** A page that records session 4. `main` is what main answers when it is asked for its state. */
function open({ main = RUNNING, cancel = DISCARDED, state = 'recording', sessionId = 4 } = {}) {
  const calls = [];
  const send = {};
  const answers = { main, cancel };
  const reply = async (name) => {
    const answer = answers[name];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const electronAPI = {
    getRecordingState: () => reply('main'),
    cancelRecording: (request) => { calls.push(['cancel', plain(request)]); return reply('cancel'); },
    stopRecording: () => { calls.push(['stop']); return new Promise(() => {}); },
    getRecordingRecoveryState: async () => ({ status: 'idle' }),
  };
  for (const name of ['onAudioLevels', 'onRecordingWarning', 'onRecordingFailed', 'onRecordingMuteStateChanged', 'onRecordingProgress', 'onRecordingSavedDuringQuit', 'onRecordingInitProgress', 'onAppQuitProgress']) {
    electronAPI[name] = (handler) => { send[name] = handler; };
  }
  const loaded = loadRendererPage({ electronAPI, globals: { confirm: () => { calls.push(['confirm']); return true; } } });
  const { page, run, set, document, byId } = loaded;
  for (const name of ['button-icon', 'button-text']) {
    const part = document.createElement('span');
    part.className = name;
    byId('record-btn').append(part);
  }
  document.body.append(byId('discard-recording-btn'));
  const messages = [];
  page.setTranscriptMessage = (text, isError) => { messages.push([text, Boolean(isError)]); };
  page.registerCleanup = () => {};
  page.loadMeetingHistory = async () => {};
  page.setupCaptureEvents();
  page.setupRecordingProgressEvents();
  set({
    recordingHydrated: true, recordingState: state, activeRecordingSessionId: sessionId, recordingStartTime: 5000,
    audioVisualizer: { start() {}, stop() {}, setSourceMuted() {}, updateLevels() {} },
  });
  const question = () => document.body.querySelector('.question-dialog');
  return {
    ...loaded, calls, messages, send, answers, question,
    state: () => run('recordingState'),
    /** Clicks Discard and waits until the page has settled. */
    click: async () => { void page.discardRecording(); await settle(); },
    answer: async (label) => {
      question().querySelectorAll('button').find((button) => button.textContent === label).click();
      await settle();
    },
  };
}

test('Discard asks a question that names both answers and starts on the safe one', async () => {
  const page = open();
  await page.click();
  const dialog = page.question();
  assert.deepEqual(
    [dialog.querySelector('h2').textContent, dialog.querySelector('p').textContent],
    ['Discard this recording?', 'The audio will be deleted. It cannot be recovered.'],
  );
  assert.deepEqual(dialog.querySelectorAll('button').map((button) => [button.textContent, button.className]), [
    ['Keep recording', 'btn btn-secondary'], ['Discard recording', 'btn btn-danger'],
  ]);
  assert.equal(page.document.activeElement.textContent, 'Keep recording');
  // The recording goes on and nothing was sent.
  assert.deepEqual([page.state(), page.calls], ['recording', []]);
});

test('Keep recording, Escape and a click beside the question keep the recording', async () => {
  for (const leave of [
    (page) => page.answer('Keep recording'),
    (page) => page.document.fire('keydown', { key: 'Escape' }),
    (page) => page.question().click(),
  ]) {
    const page = open();
    await page.click();
    await leave(page);
    await settle();
    assert.deepEqual([page.question(), page.state(), page.calls, page.messages], [null, 'recording', [], []]);
    // The next click asks again.
    await page.click();
    assert.ok(page.question());
  }
});

test('Discard recording throws the recording away and says so', async () => {
  const page = open();
  await page.click();
  await page.answer('Discard recording');
  assert.deepEqual(page.calls, [['cancel', { sessionId: 4 }]]);
  assert.deepEqual([page.state(), page.messages], ['idle', [['Recording discarded. Nothing was saved.', false]]]);
});

test('more clicks on Discard open one question and discard once', async () => {
  const page = open();
  void page.page.discardRecording();
  void page.page.discardRecording();
  await settle();
  await page.click();
  assert.equal(page.document.body.querySelectorAll('.question-dialog').length, 1);
  const [, discard] = page.question().querySelectorAll('button');
  discard.click();
  discard.click();
  void page.page.discardRecording();
  await settle();
  assert.deepEqual([page.calls, page.question()], [[['cancel', { sessionId: 4 }]], null]);
});

test('a recording that stops or ends while the question is open closes it and is kept', async () => {
  for (const [name, end, state] of [
    ['stop', (page) => { void page.page.stopRecording(); }, 'stopping'],
    ['saved', (page) => page.send.onRecordingSavedDuringQuit({ message: 'Saved.' }), 'idle'],
    ['failed', (page) => page.send.onRecordingFailed({ sessionId: 4, message: 'Gone.' }), 'idle'],
    // The recorder saves by itself now. The page hears of the end only when that is done.
    ['desktop lost', (page) => page.send.onRecordingWarning({ sessionId: 4, code: 'DESKTOP_ONLY_SOURCE_LOST', message: 'Lost.' }), 'recording'],
    ['quit', (page) => page.send.onAppQuitProgress({ message: 'Saving…' }), 'recording'],
  ]) {
    const page = open();
    await page.click();
    assert.ok(page.question(), name);
    end(page);
    await settle();
    assert.deepEqual([page.question(), page.state()], [null, state], name);
    assert.equal(page.calls.some(([call]) => call === 'cancel'), false, name);
  }
});

test('an ending recording leaves the question of another feature open', async () => {
  const page = open();
  void page.page.showQuestionDialog({ title: 'Other?', message: 'x', actions: [{ id: 'a', label: 'A' }], cancelId: 'a' });
  page.page.setRecordingState('idle');
  assert.ok(page.question());
});

test('after the answer the recording is only discarded when main still records the same one', async () => {
  for (const [name, main, set, cancelled] of [
    ['main is saving it', { state: 'stopping', sessionId: 4 }, {}, false],
    ['main has saved it', { state: 'idle', sessionId: null }, {}, false],
    ['main records another one', { state: 'recording', sessionId: 5 }, {}, false],
    ['the page shows another one', { state: 'recording', sessionId: 5 }, { activeRecordingSessionId: 5 }, false],
    ['a newer start took over', RUNNING, { startRecordingEpoch: 9 }, false],
    ['it still runs', RUNNING, {}, true],
  ]) {
    const page = open();
    await page.click();
    page.answers.main = main;
    page.set(set);
    await page.answer('Discard recording');
    assert.equal(page.calls.length === 1, cancelled, name);
    if (!cancelled) assert.deepEqual([page.state(), page.messages], ['recording', []], name);
  }
});

test('without an answer from main nothing is discarded, and the user is told', async () => {
  const page = open();
  await page.click();
  page.answers.main = new Error('no answer');
  await page.answer('Discard recording');
  assert.deepEqual([page.calls, page.state()], [[], 'recording']);
  assert.deepEqual(page.messages, [['Couldn’t check if the recording is still running, so it wasn’t discarded. Try again.', true]]);
});

test('before anything is recorded Discard cancels the start at once', async () => {
  for (const [state, main] of [['starting', { state: 'idle' }], ['countdown', { state: 'idle' }], ['countdown', { state: 'starting', sessionId: 4 }]]) {
    const page = open({ state, main, sessionId: null });
    await page.click();
    assert.deepEqual([page.question(), page.calls, page.state()], [null, [['cancel', { sessionId: null }]], 'idle'], `${state} ${main.state}`);
    assert.equal(page.run('discardRequestedForStart'), true);
  }
});

test('while audio may already be recorded behind the countdown, Discard asks', async () => {
  for (const main of [RUNNING, new Error('no answer')]) {
    const page = open({ state: 'countdown', main, sessionId: null });
    await page.click();
    assert.ok(page.question());
    assert.deepEqual(page.calls, []);
    // The answer to the start arrives. It is still the recording the user was asked about.
    page.set({ activeRecordingSessionId: 4 });
    page.page.setRecordingState('recording');
    assert.ok(page.question());
    page.answers.main = RUNNING;
    await page.answer('Discard recording');
    assert.deepEqual(page.calls, [['cancel', { sessionId: 4 }]]);
  }
});

test('a recording that could not be fully deleted is reported as the recorder worded it', async () => {
  const text = 'The recording could not be fully deleted. Delete "recording_1.capture" from your recordings folder.';
  const page = open({ cancel: new Error(`Error invoking remote method 'cancel-recording': Error: ${text}`) });
  await page.click();
  page.page.electronAPI.cancelRecording = async () => { page.answers.main = { state: 'idle' }; throw page.answers.cancel; };
  await page.answer('Discard recording');
  const line = page.page.ensureRecordCardLines().result.querySelector('.record-result-text');
  assert.deepEqual([page.state(), line.textContent, page.messages], ['idle', text, []]);
});

test('a discard that lost against a stop or a finished file says discard, not cancel', async () => {
  for (const [code, text] of [
    ['RECORDING_STOP_IN_PROGRESS', 'The recording is already stopping and cannot be discarded.'],
    ['RECORDING_CANCEL_FINALIZED', 'The recording had already ended, so it couldn’t be discarded. AvaNevis is saving it.'],
  ]) {
    const page = open({ cancel: new Error(`x (${code})`) });
    await page.click();
    await page.answer('Discard recording');
    assert.deepEqual(page.messages, [[text, true]], code);
  }
});
