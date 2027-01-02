'use strict';

/** The "Needs attention" block of History: when it is there, what its buttons do, and how it shares recovery with the banner. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const EMPTY = { folderUnreadable: false, captures: [], damagedList: null, missingAudio: [], keptInDoubt: null, leftOut: [], scanFailure: null };
const waiting = (name, fields = {}) => ({
  kind: 'recoverable', folderName: `${name}.capture`, startedAtIso: '2026-12-14T08:30:00.000Z', approxDurationSeconds: 60, approxBytes: 900, ...fields,
});
const missing = (id, title = `Title ${id}`) => ({ id, title, hasTranscript: true });
const meeting = (id, fields = {}) => ({ id, title: `Title ${id}`, date: '2026-12-14T09:30:00', audioPath: `C:\\r\\${id}.opus`, transcriptionStatus: 'completed', ...fields });

/** History with what main says. `answer` is read at every question, so a test can change it. */
async function open({ reply = EMPTY, meetings = [], narrow = false, recover = async () => ({ success: true }), tab = 'history', ...api } = {}) {
  const main = { reply, meetings, recover, asked: 0, recoveries: [], recovery: null, folders: 0, toasts: [], opened: [] };
  const recoveryOf = () => ({
    status: main.reply.captures?.length ? 'available' : 'idle', failed: [], promptEligible: false, activeCandidateIndex: null,
    candidates: (main.reply.captures || []).filter((item) => item.kind === 'recoverable').map((item) => ({ captureName: item.folderName, approxBytes: 900 })),
    ...main.recovery,
  });
  const electronAPI = {
    listMeetings: async () => main.meetings,
    scanRecordings: async () => ({ added: 0 }),
    getLibraryAttention: async () => { main.asked += 1; if (main.reply instanceof Error) throw main.reply; return main.reply; },
    getRecordingRecoveryState: async () => {
      const state = recoveryOf();
      return { ...state, totals: { count: state.candidates.length, approxBytes: 900 } };
    },
    recoverRecording: async (...args) => { main.recoveries.push(args); return main.recover(...args); },
    openDataFolder: async () => { main.folders += 1; return { success: true }; },
    ...api,
  };
  const loaded = loadRendererPage({
    electronAPI, globals: { matchMedia: (query) => ({ matches: narrow && query.includes('900px'), addEventListener() {}, removeEventListener() {} }) },
  });
  const { page, byId, set } = loaded;
  page.showAppToast = (message, variant, _time, more) => { main.toasts.push([variant, message, more?.details || '']); return () => {}; };
  page.selectMeeting = async (id) => { main.opened.push(id); };
  set({ recordingState: 'idle' });
  byId(`${tab}-tab`).classList.add('active');
  await page.loadMeetingHistory({ scan: true });
  await page.queryRecordingRecoveryState();
  await settle();
  const history = byId('history-tab');
  const block = () => history.querySelector('.history-attention');
  const titled = (selector, text) => history.querySelectorAll(selector).find((item) => item.textContent.includes(text));
  return {
    ...loaded, main, block,
    titles: () => history.querySelectorAll('.history-attention-title').map((item) => item.textContent),
    toggle: (text) => titled('.history-attention-toggle', text),
    recoverButton: (name) => history.querySelectorAll('.history-attention-recover').find((item) => item.dataset.attentionKey === `recover-${name}.capture`),
    folderButton: () => titled('button', 'Open data folder'),
    banner: () => !byId('recording-recovery-banner').hidden,
    refresh: async () => { await page.loadMeetingHistory({ scan: true }); await settle(); },
  };
}

test('without anything to say the block is not in the page at all', async () => {
  const page = await open();
  assert.deepEqual([page.main.asked, page.block()], [1, null]);
});

test('it is asked for once after a scan, not with every reading of the list', async () => {
  const page = await open({ reply: { ...EMPTY, missingAudio: [missing('1')] }, meetings: [meeting('1')] });
  assert.deepEqual([page.main.asked, page.titles()], [1, ['"Title 1" has no audio file']]);
  await page.page.loadMeetingHistory();
  assert.equal(page.main.asked, 1);
  page.main.reply = EMPTY;
  await page.refresh();
  assert.deepEqual([page.main.asked, page.block()], [2, null]);
});

test('it is also asked for after a scan that failed', async () => {
  const page = await open({ reply: { ...EMPTY, scanFailure: { message: 'boom' } }, scanRecordings: async () => { throw new Error('boom'); } });
  assert.deepEqual(page.titles(), ['The recordings folder could not be checked']);
  assert.equal(page.block().querySelector('.error-details-text').textContent, 'boom');
});

test('an answer that fails says that the folder could not be checked and keeps the other rows', async () => {
  const page = await open({ reply: { ...EMPTY, missingAudio: [missing('1')] }, meetings: [meeting('1')] });
  page.main.reply = new Error("Error invoking remote method 'get-library-attention': Error: no Python");
  await page.refresh();
  assert.deepEqual(page.titles(), ['The recordings folder could not be checked', '"Title 1" has no audio file']);
});

test('an older answer never replaces a newer one', async () => {
  const answers = [];
  const page = await open({ getLibraryAttention: () => new Promise((resolve) => { answers.push(resolve); }) });
  const second = page.page.refreshHistoryAttention();
  answers[1](EMPTY);
  await second;
  answers[0]({ ...EMPTY, keptInDoubt: { count: 1, totalBytes: 1 } });
  await settle();
  assert.equal(page.block(), null);
});

test('a title is text, never HTML', async () => {
  const title = '<img src=x onerror=alert(1)>';
  const page = await open({ reply: { ...EMPTY, missingAudio: [missing('1', title)] }, meetings: [meeting('1', { title })] });
  assert.deepEqual([page.titles(), page.block().querySelector('img')], [[`"${title}" has no audio file`], null]);
});

test('a deleted or renamed recording is right at once', async () => {
  const page = await open({ reply: { ...EMPTY, missingAudio: [missing('1'), missing('2')] }, meetings: [meeting('1'), meeting('2')] });
  page.set({ meetings: [meeting('2', { title: 'New' })] });
  page.page.renderMeetingList();
  assert.deepEqual([page.titles(), page.main.asked], [['"New" has no audio file'], 1]);
});

test('the folder button opens the folder, and a failure is told in plain words', async () => {
  const page = await open({ reply: { ...EMPTY, keptInDoubt: { count: 1, totalBytes: 1 } } });
  page.folderButton().click();
  await settle();
  assert.deepEqual([page.main.folders, page.main.toasts], [1, []]);
  const broken = await open({ reply: { ...EMPTY, keptInDoubt: { count: 1, totalBytes: 1 } }, openDataFolder: async () => ({ success: false, error: 'no app' }) });
  broken.folderButton().click();
  await settle();
  assert.deepEqual(broken.main.toasts, [['error', 'The data folder could not be opened. Try again.', 'no app']]);
});

test('no button of the block deletes anything', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a')], keptInDoubt: { count: 1, totalBytes: 1 } } });
  assert.deepEqual(page.block().querySelectorAll('button').map((button) => button.textContent.trim()), ['Needs attention 2 items', 'Open data folder', 'Recover']);
});

test('Recover recovers its own recording, tells it once and opens it', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a'), waiting('b')] } });
  let finish;
  page.main.recover = () => new Promise((resolve) => { finish = resolve; });
  page.recoverButton('b').focus();
  page.recoverButton('b').click();
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(page.main.recoveries)), [[{ captureName: 'b.capture' }]]);
  const busy = page.recoverButton('b');
  assert.deepEqual([busy.textContent, busy.disabled, busy.getAttribute('aria-disabled'), page.document.activeElement === busy], ['Recovering…', false, 'true', true]);
  assert.equal(page.recoverButton('a').disabled, true);
  busy.click();
  page.recoverButton('a').click();
  assert.equal(page.main.recoveries.length, 1);

  page.main.reply = { ...EMPTY, captures: [waiting('a')] };
  page.main.meetings = [meeting('b')];
  finish({ success: true, recovered: 1, audioPath: '/other/b.opus' });
  await settle();
  await settle();
  assert.deepEqual([page.recoverButton('b'), page.recoverButton('a').disabled], [undefined, false]);
  assert.deepEqual(page.main.toasts, [['success', 'The recording was recovered. It is in Library now.', '']]);
  assert.deepEqual(page.main.opened, ['b']);
  assert.equal(page.document.activeElement.classList.contains('meeting-info'), true);
});

test('a user who went on to something else is not taken away from it', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a')] } });
  page.main.recover = async () => {
    page.byId('meeting-search').focus();
    page.main.reply = EMPTY;
    page.main.meetings = [meeting('a')];
    return { success: true, audioPath: 'a.opus' };
  };
  page.recoverButton('a').click();
  await settle();
  await settle();
  assert.deepEqual([page.main.opened, page.main.toasts.length, page.document.activeElement.id], [[], 1, 'meeting-search']);
});

test('a failure stays at its row with Retry, and is read out', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a'), waiting('b')] } });
  page.main.recover = async () => ({ success: false, code: 'RECOVERY_FAILED', message: 'ffmpeg broke' });
  page.recoverButton('a').focus();
  page.recoverButton('a').click();
  await settle();
  await settle();
  const said = 'The audio could not be recovered. Its files are kept. Try again.';
  assert.deepEqual(page.block().querySelectorAll('.history-attention-failure').map((item) => item.textContent), [said]);
  assert.equal(page.block().querySelector('.error-details-text').textContent, 'ffmpeg broke');
  assert.deepEqual([page.recoverButton('a').textContent, page.recoverButton('b').textContent, page.main.toasts], ['Retry', 'Recover', []]);
  assert.equal(page.block().querySelector('.sr-only').textContent, said);
  assert.equal(page.document.activeElement, page.recoverButton('a'));
});

test('a failure whose row is gone is told in a message', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a')] } });
  page.main.recover = async () => { page.main.reply = EMPTY; return { success: false, recovered: 1, code: 'SCAN_IMPORT_FAILED', message: 'raw' }; };
  page.recoverButton('a').click();
  await settle();
  await settle();
  assert.deepEqual(page.main.toasts, [['error', 'The audio is recovered and kept, but it is not in Library yet. Refresh Library to add it.', 'raw']]);
});

test('a failure whose row is out of sight, or says something else by now, is told in a message', async () => {
  const refusal = { success: false, code: 'RECORDINGS_MAINTENANCE_IN_PROGRESS', message: 'raw' };
  for (const [meanwhile, hidden] of [
    [() => {}, false],
    [(page) => { page.byId('history-tab').classList.remove('active'); }, true],
    [(page) => { page.toggle('Needs attention').click(); }, true],
    [(page) => { page.main.reply = { ...EMPTY, captures: [{ ...waiting('a'), kind: 'unreadable' }] }; }, true],
  ]) {
    const page = await open({ reply: { ...EMPTY, captures: [waiting('a')] } });
    page.main.recover = async () => { meanwhile(page); return refusal; };
    page.recoverButton('a').click();
    await settle();
    await settle();
    assert.equal(page.main.toasts.length, hidden ? 1 : 0, String(meanwhile));
  }
});

test('the same failure is read out again after another attempt', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a')] } });
  const live = () => page.block().querySelector('.sr-only').textContent;
  const heard = [];
  page.main.recover = async () => { heard.push(live()); return { success: false, code: 'RECOVERY_FAILED', message: 'raw' }; };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    page.recoverButton('a').click();
    await settle();
    await settle();
  }
  assert.deepEqual([heard, live() !== ''], [['', ''], true]);
});

test('what a row was told before does not hide what a recovery of all found out', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a')] } });
  page.main.recover = async () => ({ success: false, code: 'RECORDINGS_MAINTENANCE_IN_PROGRESS', message: 'busy' });
  page.recoverButton('a').click();
  await settle();
  await settle();
  page.main.recover = async () => {
    page.main.reply = { ...EMPTY, captures: [waiting('a', { failure: { code: 'RECOVERY_FAILED', message: '[Errno 28] No space left on device' } })] };
    return { success: false, recovered: 0, failed: 1 };
  };
  await page.page.handleRecoverRecordingAction();
  await settle();
  assert.match(page.block().querySelector('.history-attention-failure').textContent, /^The disk is full/);
});

test('a recovery does not take a list that was asked for before it', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a')] } });
  let answerOld;
  const { listMeetings } = page.page.window.electronAPI;
  page.page.window.electronAPI.listMeetings = () => new Promise((resolve) => { answerOld = resolve; });
  page.main.recover = async () => {
    void page.page.loadMeetingHistory({ fromQueueEvent: true });
    page.page.window.electronAPI.listMeetings = listMeetings;
    page.main.reply = EMPTY;
    page.main.meetings = [meeting('a')];
    return { success: true, audioPath: 'a.opus' };
  };
  page.recoverButton('a').click();
  await settle();
  answerOld([]);
  await settle();
  await settle();
  assert.deepEqual([page.run('meetings').length, page.main.opened], [1, ['a']]);
});

test('during a recording no row can be recovered', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a')] } });
  page.set({ recordingState: 'recording' });
  page.page.updateRecordingRecoveryBanner();
  assert.equal(page.recoverButton('a').disabled, true);
  page.set({ recordingState: 'idle' });
  page.page.updateRecordingRecoveryBanner();
  assert.equal(page.recoverButton('a').disabled, false);
});

test('a recovery of all recordings shows which row it is at', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a'), waiting('b')] } });
  page.main.recovery = { status: 'recovering', activeCandidateIndex: 1 };
  await page.page.queryRecordingRecoveryState();
  assert.deepEqual([page.recoverButton('a').disabled, page.recoverButton('b').textContent], [true, 'Recovering…']);
});

test('the banner is away only while History shows the same recordings', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a')] } });
  assert.equal(page.banner(), false);
  page.byId('history-tab').classList.remove('active');
  page.page.updateRecordingRecoveryBanner();
  assert.equal(page.banner(), true);
  page.byId('history-tab').classList.add('active');
  for (const recovery of [
    { candidates: [{ captureName: 'a.capture' }, { captureName: 'later.capture' }] },
    { scanImportPending: true },
    { status: 'error', candidates: [], failed: [{ candidateIndex: null, code: 'DISCOVERY_FAILED' }] },
  ]) {
    page.main.recovery = recovery;
    await page.page.queryRecordingRecoveryState();
    assert.equal(page.banner(), true, JSON.stringify(recovery));
  }
  page.main.recovery = null;
  await page.page.queryRecordingRecoveryState();
  page.toggle('Needs attention').click();
  assert.equal(page.banner(), true);
  page.toggle('Needs attention').click();
  assert.equal(page.banner(), false);
});

test('changing the tab updates the banner', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a')] } });
  const panes = ['record', 'history'].map((name) => page.byId(`${name}-tab`));
  page.document.querySelectorAll = (selector) => (selector === '.tab-pane' ? panes : []);
  page.page.activateTab('record');
  assert.equal(page.banner(), true);
  page.page.activateTab('history');
  assert.equal(page.banner(), false);
});

test('three or more of a kind open behind one button, and stay open through a refresh', async () => {
  const ids = ['1', '2', '3'];
  const page = await open({ reply: { ...EMPTY, missingAudio: ids.map((id) => missing(id)) }, meetings: ids.map((id) => meeting(id)) });
  const button = () => page.toggle('3 recordings have no audio file');
  const list = () => page.block().querySelector('.history-attention-group');
  assert.deepEqual([button().getAttribute('aria-expanded'), list().hidden, page.titles()], ['false', true, []]);
  assert.equal(button().getAttribute('aria-controls'), list().id);
  button().focus();
  button().click();
  assert.deepEqual([button().getAttribute('aria-expanded'), list().hidden, page.titles().length], ['true', false, 3]);
  assert.equal(page.document.activeElement, button());
  await page.refresh();
  assert.equal(page.titles().length, 3);
});

test('the block can be closed, and stays closed until the window goes', async () => {
  const page = await open({ reply: { ...EMPTY, keptInDoubt: { count: 1, totalBytes: 1 } } });
  const list = () => page.block().querySelector('.history-attention-list');
  assert.deepEqual([list().hidden, page.toggle('Needs').getAttribute('aria-expanded')], [false, 'true']);
  page.toggle('Needs').click();
  assert.deepEqual([list().hidden, page.toggle('Needs').getAttribute('aria-expanded'), page.block().querySelector('.history-attention-count').hidden], [true, 'false', false]);
  await page.refresh();
  assert.equal(list().hidden, true);
});

test('in a narrow window it starts closed only with more than two rows', async () => {
  const hidden = async (count) => {
    const page = await open({ narrow: true, reply: { ...EMPTY, captures: ['recoverable', 'unreadable', 'no-manifest'].slice(0, count).map((kind) => waiting(kind, { kind })) } });
    return page.block().querySelector('.history-attention-list').hidden;
  };
  assert.deepEqual([await hidden(2), await hidden(3)], [false, true]);
});

test('the focus stays on the same recording through a refresh and never lands on another Recover', async () => {
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a'), waiting('b')] } });
  page.recoverButton('b').focus();
  page.main.reply = { ...EMPTY, captures: [waiting('b', { approxBytes: 5 })] };
  await page.refresh();
  assert.equal(page.document.activeElement, page.recoverButton('b'));
  page.main.reply = { ...EMPTY, captures: [waiting('c')] };
  await page.refresh();
  assert.equal(page.document.activeElement, page.toggle('Needs attention'));
  page.main.reply = EMPTY;
  await page.refresh();
  assert.equal(page.document.activeElement.id, 'refresh-history');
});

test('a row whose recording lacks its end passes the choice for exactly that loss', async () => {
  const missingEnd = { key: 'mic:576000', tracks: [{ track: 'mic', seconds: 12, state: 'short' }], ofSeveralTracks: false, secondsLeft: 48 };
  const page = await open({ reply: { ...EMPTY, captures: [waiting('a', { missingEnd }), waiting('b')] } });
  assert.equal(page.recoverButton('a').textContent, 'Save available audio');
  page.recoverButton('a').click();
  page.recoverButton('a').click();
  await settle();
  assert.deepEqual(page.main.recoveries.map(([options]) => ({ ...options })), [{ captureName: 'a.capture', acceptMissingEnd: 'mic:576000' }]);
});

test('"Save again" in a row saves the lost file of that recording, and says so', async () => {
  const page = await open({
    reply: { ...EMPTY, captures: [waiting('a', { kind: 'saved-gone', meetingId: 1, title: 'Title 1' })], missingAudio: [missing(1)] },
    meetings: [meeting(1)],
    recover: async () => ({ success: true, audioPath: 'C:\\r\\1.opus' }),
  });
  assert.deepEqual(page.titles(), ['"Title 1" is missing its saved audio file']);
  assert.equal(page.banner(), false);
  page.recoverButton('a').click();
  await settle(); await settle();
  assert.deepEqual(page.main.recoveries.map(([options]) => ({ ...options })), [{ captureName: 'a.capture', saveAgain: true }]);
  assert.deepEqual(page.main.toasts, [['success', 'The recording was saved again.', '']]);
});
