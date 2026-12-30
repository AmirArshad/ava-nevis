'use strict';

/**
 * The notice of the Record card after a recording that was not saved because storage was full: when
 * it appears and for which recording, what else the user is told, and how long it stays.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const GB = 1024 ** 3;
const SAFE = 'Recording not saved. The audio is safe on this computer. Free about 4.3 GB, then recover it.';
const FULL = 'Recording not saved. Storage is full.';
const SHORTAGE = { storageFull: true, audioSafe: true, bytesToFree: 4 * GB };
const REPLY = { success: false, code: 'RECORDER_FAILED', message: 'Broken pipe', ...SHORTAGE };
const UNSAVED_SAID = 'The recording could not be saved. AvaNevis will check whether the audio can be recovered. If it can, you’ll see Recover here.';
const UNSAVED = `${UNSAVED_SAID} Broken pipe`;
const STARTED = Date.parse('2026-05-04T10:00:00Z');
const THIS = { startedAtIso: '2026-05-04T09:59:58.000Z', approxBytes: 900 };
const OLDER = { startedAtIso: '2026-05-03T08:00:00.000Z', approxBytes: 500 };

/** The Record screen while it records session 4. `recovery` is what main says about interrupted recordings. */
function open({ stop = REPLY, cancel = { success: true, cancelled: true }, recordShown = true, recovery = { status: 'idle', candidates: [] }, missing = [] } = {}) {
  const send = {};
  const toasts = [];
  let recoveries = 0;
  const main = { stop, recovery, claimed: false };
  const electronAPI = {
    stopRecording: async () => (typeof main.stop === 'function' ? main.stop() : main.stop),
    cancelRecording: async () => cancel,
    getRecordingState: async () => ({ state: 'recording', sessionId: 4, startedAt: STARTED }),
    listMeetings: async () => [], scanRecordings: async () => ({ added: 0 }), resumePendingTranscriptions: async () => ({}),
    getRecordingRecoveryState: async () => {
      const { candidates } = main.recovery;
      const promptEligible = main.recovery.status === 'available' && !main.claimed;
      if (promptEligible) main.claimed = true;
      return { failed: [], ...main.recovery, totals: { count: candidates.length, approxBytes: 900 }, promptEligible };
    },
    recoverRecording: async () => { recoveries += 1; return { success: true }; },
    getRecordingTimeLeft: async () => ({ success: true, secondsLeft: 30, level: 'critical', sessionId: null }),
  };
  for (const name of ['onAudioLevels', 'onRecordingWarning', 'onRecordingFailed', 'onRecordingMuteStateChanged', 'onRecordingRecoveryStateChanged']) {
    const handlers = [];
    electronAPI[name] = (handler) => { handlers.push(handler); return () => {}; };
    send[name] = (payload) => handlers.forEach((handler) => handler(payload));
  }
  const loaded = loadRendererPage({ electronAPI, missing, globals: { setInterval: () => 1, setTimeout: () => 1 } });
  const { page, run, set, document, byId } = loaded;
  for (const name of ['button-icon', 'button-text']) {
    const part = document.createElement('span');
    part.className = name;
    byId('record-btn').append(part);
  }
  if (recordShown) byId('record-tab').classList.add('active');
  byId('recording-recovery-modal').classList.add('hidden');
  page.registerCleanup = () => {};
  page.showQuestionDialog = async () => 'discard';
  page.showAppToast = (message, variant) => { toasts.push([variant, message]); };
  page.setupCaptureEvents();
  page.setupRecordingRecoveryUi();
  const running = (sessionId) => ({
    recordingHydrated: true, isInitializing: false, recordingState: 'recording', activeRecordingSessionId: sessionId, recordingStartTime: STARTED,
    audioVisualizer: { start() {}, stop() {}, setSourceMuted() {}, updateLevels() {} },
  });
  set(running(4));
  const lines = page.ensureRecordCardLines();
  let announced = 0;
  const { replaceChildren } = lines.storage;
  lines.storage.replaceChildren = (...nodes) => { if (nodes.length) announced += 1; replaceChildren(...nodes); };
  const dismiss = () => lines.storage.querySelector('button');
  return {
    ...loaded, main, send, toasts, lines, dismiss,
    /** The words of the notice, without its button. */
    text: () => (dismiss() ? lines.storage.textContent.replace(dismiss().textContent, '') : lines.storage.textContent),
    announced: () => announced,
    /** Whether the recovery question is open. */
    asks: () => !byId('recording-recovery-modal').classList.contains('hidden'),
    /** The button of the recovery banner, or null when the user cannot use it. */
    recover: () => {
      const button = byId('recording-recovery-banner-primary');
      return byId('recording-recovery-banner').hidden || button.hidden || button.disabled ? null : button;
    },
    recoveries: () => recoveries,
    logged: (text) => byId('progress-log').textContent.includes(text),
    state: () => run('recordingState'),
    stop: async () => { await page.stopRecording(); await settle(); },
    fail: async (fields) => { send.onRecordingFailed({ sessionId: 4, code: 'RECORDER_EXITED', message: 'Broken pipe', ...SHORTAGE, ...fields }); await settle(); },
    warn: async (fields) => { send.onRecordingWarning({ sessionId: 4, type: 'disk_space', message: 'Low.', secondsLeft: 30, level: 'critical', ...fields }); await settle(); },
    recovery: async (status, candidates, more) => { main.recovery = { status, candidates, ...more }; send.onRecordingRecoveryStateChanged({}); await settle(); },
  };
}

test('a stop that failed for space is told once, on the Record card, and the log keeps the reason', async () => {
  const page = open();
  await page.stop();
  assert.deepEqual([page.state(), page.text(), page.toasts], ['idle', SAFE, []]);
  assert.deepEqual([page.announced(), page.lines.result.textContent, page.logged(UNSAVED)], [1, '', true]);
  assert.equal(page.dismiss().getAttribute('aria-label'), 'Dismiss');

  const unsafe = open({ stop: { ...REPLY, audioSafe: undefined } });
  await unsafe.stop();
  assert.deepEqual([unsafe.text(), unsafe.toasts], [FULL, []]);
});

test('without storageFull a failed stop and a failed recording are told in the result line', async () => {
  const said = (page) => [page.state(), page.text(), page.lines.result.querySelector('.record-result-text').textContent, page.toasts];
  for (const storageFull of [undefined, false, 'true', 1]) {
    const stopped = open({ stop: { ...REPLY, storageFull } });
    await stopped.stop();
    assert.deepEqual(said(stopped), ['idle', '', UNSAVED_SAID, []]);
    const failed = open();
    await failed.fail({ storageFull });
    assert.deepEqual(said(failed), ['idle', '', 'Recording failed. The recorder stopped unexpectedly.', []]);
  }
});

test('a recording that ended because the storage filled gets the notice in the place of the alert', async () => {
  const page = open();
  await page.warn();
  assert.match(page.text(), /^Storage is almost full\. Less than a minute left\./);
  await page.warn({ type: 'recorder_exited', code: 'RECORDER_EXITED', message: 'Broken pipe' });
  await page.fail();
  assert.deepEqual([page.state(), page.text(), page.toasts, page.logged('Recording failed: Broken pipe')], ['idle', SAFE, [], true]);
  // Messages that come late, and everything that draws the card again.
  const before = page.announced();
  await page.warn();
  page.page.setRecordingState('idle');
  page.document.fire('visibilitychange');
  page.document.fire('change');
  page.page.renderNextStopHint();
  await settle();
  assert.deepEqual([page.text(), page.announced()], [SAFE, before]);
  assert.equal(page.lines.timeLeft.textContent, 'Less than a minute of recording time available', 'the time for the next recording still comes');
});

test('while another screen is open the same words are also a message', async () => {
  const stopped = open({ recordShown: false });
  await stopped.stop();
  const failed = open({ recordShown: false });
  await failed.fail();
  for (const page of [stopped, failed]) assert.deepEqual([page.text(), page.toasts], [SAFE, [['error', SAFE]]]);
});

test('a recording whose audio was saved in spite of the failure gets no notice', async () => {
  const page = open({ stop: { ...REPLY, audioPath: '/r/a.opus' } });
  let saved = null;
  page.page.transcribeAudio = async (options) => { saved = options.stopErrorNote; };
  await page.stop();
  assert.deepEqual([saved, page.text()], ['Broken pipe', '']);

  const kept = open();
  await kept.fail({ code: 'RECORDING_HISTORY_SAVE_FAILED', message: 'Not added.' });
  assert.deepEqual([kept.text(), kept.toasts], ['', [['error', 'Not added.']]]);
});

test('the notice is only for the recording that is on the screen', async () => {
  const other = open();
  await other.fail({ sessionId: 3 });
  assert.deepEqual([other.state(), other.text()], ['recording', '']);
  const unnamed = open();
  await unnamed.fail({ sessionId: undefined });
  assert.equal(unnamed.text(), '', 'not known whose it is');

  // The answer to an older stop comes when the next start has begun.
  let answer;
  const older = open({ stop: () => new Promise((resolve) => { answer = resolve; }) });
  const stopped = older.page.stopRecording();
  await settle();
  older.page.createStartAttempt();
  answer(REPLY);
  await stopped;
  await settle();
  assert.equal(older.text(), '');

  const discarded = open();
  await discarded.page.discardRecording();
  await settle();
  await discarded.fail();
  assert.deepEqual([discarded.state(), discarded.text()], ['idle', '']);
});

test('Dismiss takes the notice away and gives the focus to the Record button', async () => {
  const page = open();
  await page.stop();
  page.dismiss().focus();
  page.dismiss().click();
  assert.deepEqual([page.text(), page.lines.storage.childNodes.length], ['', 0]);
  assert.equal(page.document.activeElement, page.byId('record-btn'));
});

test('the notice stays through a start that fails and goes when the next recording runs', async () => {
  const page = open();
  await page.stop();
  for (const state of ['starting', 'idle', 'starting', 'countdown', 'cancelling', 'idle', 'starting', 'countdown']) {
    page.page.setRecordingState(state);
    assert.equal(page.text(), SAFE, state);
  }
  page.set({ activeRecordingSessionId: 5 });
  page.page.setRecordingState('recording');
  assert.equal(page.text(), '');
  await page.warn({ sessionId: 5 });
  assert.match(page.text(), /^Storage is almost full\./, 'the place belongs to the running recording');
  page.page.setRecordingState('stopping');
  page.page.setRecordingState('idle');
  assert.equal(page.text(), '');
});

test('the notice goes when its own recording was recovered, and not before', async () => {
  const page = open({ recovery: { status: 'available', candidates: [OLDER] } });
  await page.stop();
  const steps = [
    ['discovering', [OLDER]], ['available', [OLDER, THIS]], ['recovering', [OLDER, THIS]],
    // The older one was recovered. This one needs more space.
    ['error', [THIS], { failed: [{ candidateIndex: 0, code: 'RECOVERY_FAILED' }] }], ['available', [THIS]], ['recovering', [THIS]],
  ];
  for (const [status, candidates, more] of steps) {
    await page.recovery(status, candidates, more);
    assert.equal(page.text(), SAFE, status);
  }
  await page.recovery('error', [], { failed: [{ candidateIndex: null, code: 'DISCOVERY_FAILED' }] });
  assert.equal(page.text(), SAFE, 'main could not look');
  await page.recovery('idle', []);
  assert.equal(page.text(), '');

  const other = open({ recovery: { status: 'available', candidates: [OLDER] } });
  await other.stop();
  await other.recovery('idle', []);
  assert.equal(other.text(), SAFE, 'an older recording was recovered, and this one is not listed yet');

  const unknown = open({ recovery: { status: 'available', candidates: [OLDER] } });
  unknown.set({ recordingStartTime: null });
  await unknown.stop();
  await unknown.recovery('idle', []);
  assert.equal(unknown.text(), SAFE, 'without its start nothing is known about its recovery');

  // Main can list the capture before it answers the stop.
  const early = open({ recovery: { status: 'available', candidates: [THIS] } });
  await early.stop();
  await early.recovery('error', [OLDER], { failed: [{ candidateIndex: 0, code: 'RECOVERY_FAILED' }] });
  assert.equal(early.text(), '', 'its own recovery succeeded');
});

test('the notice stands in for the recovery question, and the banner is the way back to the audio', async () => {
  const page = open();
  await page.stop();
  await page.recovery('discovering', []);
  await page.recovery('available', [THIS]);
  assert.deepEqual([page.text(), page.asks(), page.recover().textContent], [SAFE, false, 'Recover']);

  // Without enough space the recovery fails, and the banner offers it again.
  page.recover().click();
  await settle();
  await page.recovery('recovering', [THIS]);
  assert.deepEqual([page.recoveries(), page.text(), page.asks()], [1, SAFE, false]);
  await page.recovery('error', [THIS], { failed: [{ candidateIndex: 0, code: 'RECOVERY_FAILED' }] });
  assert.deepEqual([page.text(), page.asks(), page.recover().textContent], [SAFE, false, 'Retry']);
  await page.recovery('available', [THIS]);
  assert.deepEqual([page.text(), page.asks(), page.recover().textContent], [SAFE, false, 'Recover']);

  page.recover().click();
  await settle();
  await page.recovery('recovering', [THIS]);
  await page.recovery('idle', []);
  assert.deepEqual([page.recoveries(), page.text(), page.asks(), page.recover()], [2, '', false, null]);
});

test('the notice also comes before the question when main lists the capture before it answers', async () => {
  let answer;
  const stopped = open({ stop: () => new Promise((resolve) => { answer = resolve; }) });
  const stop = stopped.page.stopRecording();
  await stopped.recovery('available', [THIS]);
  assert.equal(stopped.asks(), false, 'the screen is still busy');
  answer(REPLY);
  await stop;
  await settle();

  const failed = open();
  await failed.recovery('available', [THIS]);
  await failed.fail();
  for (const page of [stopped, failed]) assert.deepEqual([page.text(), page.asks(), Boolean(page.recover())], [SAFE, false, true]);
});

test('the question that the notice stood in for does not come later, and the banner stays', async () => {
  const page = open();
  await page.stop();
  await page.recovery('available', [THIS]);
  page.dismiss().click();
  page.page.setRecordingState('idle');
  await page.recovery('available', [THIS]);
  assert.deepEqual([page.text(), page.asks(), Boolean(page.recover())], ['', false, true]);

  page.set({ activeRecordingSessionId: 5 });
  page.page.setRecordingState('recording');
  assert.equal(page.recover(), null);
  page.page.setRecordingState('idle');
  await settle();
  assert.deepEqual([page.asks(), Boolean(page.recover())], [false, true]);
});

test('the question opens as before where no notice promises the audio, and where the banner is not there', async () => {
  const other = open({ stop: { ...REPLY, storageFull: undefined } });
  const unsafe = open({ stop: { ...REPLY, audioSafe: false } });
  const noBanner = open({ missing: ['recording-recovery-banner'] });
  for (const [page, words] of [[other, ''], [unsafe, FULL], [noBanner, SAFE]]) {
    await page.stop();
    await page.recovery('available', [THIS]);
    assert.deepEqual([page.text(), page.asks()], [words, true]);
  }

  // One that waits behind a recording still opens when the recording is over.
  const queued = open();
  await queued.recovery('available', [OLDER]);
  assert.equal(queued.asks(), false);
  queued.page.setRecordingState('idle');
  assert.equal(queued.asks(), true);
});
