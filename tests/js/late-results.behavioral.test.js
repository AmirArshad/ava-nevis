'use strict';

/** Answers that arrive late: they may change only what they still belong to. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

/** A call whose answers the test gives by hand, in the order it wants. */
function deferred() {
  const calls = [];
  const call = (...args) => new Promise((resolve, reject) => { calls.push({ args, resolve, reject }); });
  return { calls, call };
}

const MEETING = { id: '7', title: 'Standup', transcriptionStatus: 'completed' };

function history({ scanRecordings = async () => ({ added: 0 }), ...electronAPI } = {}) {
  const lists = deferred();
  const loaded = loadRendererPage({ electronAPI: { listMeetings: lists.call, scanRecordings, ...electronAPI }, globals: { setTimeout: (run) => setImmediate(run) } });
  const toasts = [];
  loaded.page.showAppToast = (...args) => { toasts.push(args); };
  loaded.set({ meetings: [{ ...MEETING }] });
  return { ...loaded, lists, toasts, titles: () => plain(loaded.run('meetings')).map((meeting) => meeting.title) };
}

test('a list asked for before a change does not undo the change', async () => {
  const { page, lists, titles } = history();
  const loading = page.loadMeetingHistory();
  page.applyMeetingTitleLocally({ id: '7', title: 'Renamed' });
  lists.calls[0].resolve([{ ...MEETING }]);
  await settle();
  assert.deepEqual(titles(), ['Renamed']);
  assert.equal(lists.calls.length, 2, 'the list is asked for again');
  lists.calls[1].resolve([{ ...MEETING, title: 'Renamed' }, { id: '8', title: 'New' }]);
  await loading;
  assert.deepEqual(titles(), ['Renamed', 'New']);
});

test('a saved summary or speaker name survives a list that was asked for before it', async () => {
  const { page, run, lists } = history();
  const loading = page.loadMeetingHistory();
  page.syncMeetingInList({ id: '7', summaryModel: 'gemma' });
  lists.calls[0].resolve([{ ...MEETING }]);
  await settle();
  assert.equal(run('meetings')[0].summaryModel, 'gemma');
  lists.calls[1].resolve([{ ...MEETING, summaryModel: 'gemma' }]);
  await loading;
});

test('a failed refresh says so, and the refresh button works again', async () => {
  const { page, byId, lists, toasts } = history();
  page.setupHistoryRefreshButton();
  const button = byId('refresh-history');
  button.click();
  button.click();
  await settle();
  assert.equal(lists.calls.length, 1, 'one refresh at a time');
  assert.equal(button.classList.contains('spinning'), true, 'it turns until the answer is there');
  lists.calls[0].reject(new Error('EPERM C:\\Users\\x'));
  await settle(); await settle();
  assert.deepEqual(plain(toasts), [['Could not load recordings. Refresh to try again.', 'error']]);
  assert.equal(button.classList.contains('spinning'), false);
  button.click();
  await settle();
  assert.equal(lists.calls.length, 2);
  lists.calls[1].resolve([{ ...MEETING }]);
  await settle(); await settle();
  assert.equal(toasts.length, 1);
});

test('a refresh that could not look for new files says the list may be incomplete', async () => {
  const { page, byId, lists, toasts } = history({ scanRecordings: async () => { throw new Error('busy'); } });
  page.setupHistoryRefreshButton();
  byId('refresh-history').click();
  await settle();
  lists.calls[0].resolve([{ ...MEETING }]);
  await settle(); await settle();
  assert.deepEqual(plain(toasts), [['Couldn’t scan for new recordings. Your list may be incomplete.', 'warning']]);
});

function exportWindow() {
  const retries = deferred();
  const saves = deferred();
  const loaded = history({ retryTranscription: retries.call, saveTranscriptAs: saves.call, getMeeting: async (id) => ({ id, title: `Recording ${id}`, transcript: 'text' }) });
  const { page, byId } = loaded;
  page.loadMeetingHistory = async () => {};
  page.buildOrdinaryRetryOptions = (meetingId) => ({ meetingId });
  page.setupTranscriptExportDialog();
  const open = (id) => page.openTranscriptExportDialog({ suggestedName: id, content: id, meeting: { id, audioPath: `${id}.wav`, captionsStatus: 'missing' } });
  const again = byId('transcript-export-retranscribe-btn');
  return {
    ...loaded, retries, saves, open,
    isOpen: () => !byId('transcript-export-modal').classList.contains('hidden'),
    error: () => (byId('transcript-export-error').hidden ? '' : byId('transcript-export-error').textContent),
    again: () => [again.textContent, again.disabled],
    save: () => { byId('transcript-export-form').fire('submit'); },
  };
}
const READY = ['Retranscribe', false];
const BUSY = ['Transcribing…', true];

test('a failed re-transcription changes only the export window of its own recording', async () => {
  const { page, byId, open, retries, error, again } = exportWindow();
  open('a');
  byId('transcript-export-retranscribe-btn').click();
  assert.deepEqual(again(), BUSY);
  open('b');
  assert.deepEqual(again(), READY, 'another recording is not busy');
  byId('transcript-export-retranscribe-btn').click();
  retries.calls[0].reject(new Error("Error invoking remote method 'retry-transcription': Error: No engine"));
  await settle();
  assert.equal(error(), '');
  assert.deepEqual(again(), BUSY, 'the other recording still works');
  open('a');
  assert.deepEqual(again(), READY);
  page.retranscribeMeetingForCaptions('a');
  open('a');
  assert.deepEqual(again(), BUSY, 'the same recording, opened again');
  retries.calls[2].reject(new Error('No engine'));
  await settle();
  assert.equal(error(), 'Couldn’t transcribe this recording. Retry the transcription. If it still fails, select Choose another model.');
  assert.deepEqual(again(), READY);
});

test('transcript export dialog handles Escape and Tab on document after focus moves to body, unless locked or inert', () => {
  const view = exportWindow();
  const { document, byId, open, isOpen } = view;
  const modal = byId('transcript-export-modal');
  open('a');
  const first = byId('transcript-export-cancel');
  const last = byId('transcript-export-confirm');
  modal.querySelectorAll = () => [first, last];
  document.activeElement = document.body;

  // Locked by another window via lockBehindWindow -> ignore Escape and Tab.
  const unlock = view.page.lockBehindWindow(document.createElement('div'));
  assert.equal(document.fire('keydown', { key: 'Escape' }).defaultPrevented, false);
  assert.equal(document.fire('keydown', { key: 'Tab' }).defaultPrevented, false);
  assert.equal(isOpen(), true);
  unlock();

  // Inert modal -> ignore Escape and Tab.
  modal.inert = true;
  assert.equal(document.fire('keydown', { key: 'Escape' }).defaultPrevented, false);
  assert.equal(isOpen(), true);
  modal.inert = false;

  // Focus on body -> forward Tab wraps into the first focusable, Escape closes.
  const tabEvent = document.fire('keydown', { key: 'Tab' });
  assert.deepEqual([tabEvent.defaultPrevented, document.activeElement], [true, first]);
  document.activeElement = document.body;
  const shiftTabEvent = document.fire('keydown', { key: 'Tab', shiftKey: true });
  assert.deepEqual([shiftTabEvent.defaultPrevented, document.activeElement], [true, last]);
  document.activeElement = document.body;
  const escapeEvent = document.fire('keydown', { key: 'Escape' });
  assert.deepEqual([escapeEvent.defaultPrevented, isOpen()], [true, false]);
});

test('a question about one recording leaves the export window of another one alone', async () => {
  const { page, open, retries, again, run } = exportWindow();
  open('a');
  page.document.getElementById('transcript-export-retranscribe-btn').click();
  open('b');
  retries.calls[0].resolve({ success: false, code: 'REPLACEMENT_NOT_CONFIRMED', replacement: { speakerNameCount: 1, textEdited: false, stamp: 's' } });
  await settle();
  const buttons = page.document.body.children.at(-1).querySelectorAll('button');
  buttons.find((button) => button.textContent === 'Cancel').click();
  await settle();
  assert.deepEqual([run('activeTranscriptExportContext').meetingId, again(), retries.calls.length], ['b', READY, 1]);
  open('a');
  assert.deepEqual(again(), READY, 'the first recording is free again');
});

/** The export window of recording a, with details that the test can change between two retries. */
function retriedExport() {
  const loaded = exportWindow();
  const { page, byId, saves, retries } = loaded;
  const state = { details: { id: 'a', title: 'A', audioPath: 'a.wav', captionsStatus: 'missing', transcript: 'new text' } };
  loaded.set({ electronAPI: { ...loaded.run('electronAPI'), getMeeting: async () => { if (state.details instanceof Error) throw state.details; return state.details; } } });
  const retry = async (failure) => {
    byId('transcript-export-retranscribe-btn').click();
    if (failure) retries.calls.at(-1).reject(failure);
    else retries.calls.at(-1).resolve({});
    await settle(); await settle();
  };
  return { ...loaded, page, state, retry, saved: () => saves.calls.map(({ args }) => args[0].content) };
}

test('after a re-transcription the export window never saves the text from before', async () => {
  for (const selected of [null, 'a']) {
    for (const [details, message] of [
      [{ transcript: '' }, 'The new transcript is empty, so there is nothing to export.'],
      [{ transcript: '# Recording Awaiting Transcription\n\nThe recording was saved successfully, but a transcript is not available yet.' }, 'The new transcript is empty, so there is nothing to export.'],
      [new Error('locked C:\\Users\\x'), 'Could not load the new transcript. Close this window, then export again.'],
      [null, 'Could not load the new transcript. Close this window, then export again.'],
    ]) {
      const { open, state, retry, save, saved, error, set, byId } = retriedExport();
      set({ currentMeetingId: selected });
      open('a');
      state.details = details && !(details instanceof Error) ? { ...state.details, ...details } : details;
      await retry();
      assert.equal(error(), message);
      byId('transcript-export-error').hidden = true;
      save();
      await settle();
      assert.deepEqual(saved(), [], 'nothing old is saved');
      assert.equal(error(), message);
      state.details = { id: 'a', title: 'A', audioPath: 'a.wav', transcript: 'newer text' };
      await retry();
      assert.equal(error(), '');
      save();
      await settle();
      assert.deepEqual(saved(), ['newer text']);
    }
  }
});

test('a re-transcription that reports a failure still leaves the saved text in the export window', async () => {
  const { open, state, retry, save, saved, error } = retriedExport();
  open('a');
  state.details = { ...state.details, transcript: 'saved before the cancel' };
  await retry(new Error('Cancelled'));
  assert.equal(error(), 'Couldn’t transcribe this recording. Retry the transcription. If it still fails, select Choose another model.');
  save();
  await settle();
  assert.deepEqual(saved(), ['saved before the cancel']);
});

test('a second re-transcription checks the recording as the first one left it', async () => {
  const { open, state, retry, retries, byId } = retriedExport();
  open('a');
  await retry();
  state.details = { ...state.details, transcriptionRequest: { engine: 'parakeet', language: 'zh' } };
  await retry();
  assert.equal(retries.calls.length, 2);
  assert.equal(byId('transcript-export-retranscribe-btn').hidden, true, 'this language cannot be transcribed again');
  assert.match(byId('transcript-export-notice-text').textContent, /Couldn’t rebuild subtitle timings from audio/);
  byId('transcript-export-retranscribe-btn').click();
  await settle();
  assert.equal(retries.calls.length, 2, 'a retry that main would refuse is not sent');
});

test('the export window opens with the loaded transcript, not with the text on the screen', async () => {
  for (const [answer, text] of [[{ ...MEETING, transcript: 'new' }, 'new'], [{ ...MEETING, transcript: '' }, null], [new Error('locked'), null], [null, null]]) {
    const { page, set, byId, run } = history({ getMeeting: async () => { if (answer instanceof Error) throw answer; return answer; } });
    byId('transcript-export-modal').classList.add('hidden');
    set({ currentMeetingId: '7' });
    byId('meeting-transcript').dataset.markdown = 'old';
    await page.saveMeetingTranscriptToFile();
    assert.equal(run('activeTranscriptExportContext')?.content ?? null, text);
  }
});

test('a late save closes or changes only the export window that started it', async () => {
  const { byId, open, saves, save, isOpen, error, toasts } = exportWindow();
  open('a');
  save();
  open('b');
  saves.calls[0].resolve({ filePath: 'a.md' });
  await settle();
  assert.equal(isOpen(), true);
  save();
  assert.equal(byId('transcript-export-confirm').textContent, 'Saving…');
  open('c');
  saves.calls[1].resolve({ ok: false, error: 'No timing data.' });
  await settle();
  assert.equal(error(), '');
  assert.deepEqual(plain(toasts).map((toast) => toast.slice(0, 2)), [['No timing data.', 'error']], 'a failure is still said');
  save();
  saves.calls[2].reject(new Error('Disk full'));
  await settle();
  assert.equal(error(), 'The transcript could not be saved. Try again, or choose another format.');
  assert.equal(byId('transcript-export-confirm').disabled, false);
  save();
  saves.calls[3].resolve({ filePath: 'c.md' });
  await settle();
  assert.equal(isOpen(), false);
});

test('the export window opens only for the recording that is still selected', async () => {
  const details = deferred();
  const { page, set, byId } = history({ getMeeting: details.call });
  byId('transcript-export-modal').classList.add('hidden');
  set({ currentMeetingId: '7' });
  byId('meeting-transcript').dataset.markdown = 'text';
  const opening = page.saveMeetingTranscriptToFile();
  set({ currentMeetingId: '8' });
  details.calls[0].resolve({ ...MEETING, transcript: 'text' });
  await opening;
  assert.equal(byId('transcript-export-modal').classList.contains('hidden'), true);
});

test('a finished retry leaves the row of another action locked', async () => {
  const retries = deferred();
  const { page, run, set } = history({ retryTranscription: retries.call });
  page.loadMeetingHistory = async () => {};
  page.buildOrdinaryRetryOptions = (meetingId) => ({ meetingId });
  for (const finish of ['resolve', 'reject']) {
    set({ activityActionBusyMeetingId: null });
    const retrying = page.retryActivityTranscription('7');
    assert.equal(run('activityActionBusyMeetingId'), null, 'a running retry locks nothing');
    set({ activityActionBusyMeetingId: '8' });
    retries.calls.at(-1)[finish](finish === 'reject' ? new Error('No engine') : {});
    await retrying;
    assert.equal(run('activityActionBusyMeetingId'), '8');
  }
});

test('a speaker name that could not be saved is named after the panel closed', async () => {
  const updates = deferred();
  const { page, run, byId } = history({ updateMeeting: updates.call });
  const alerts = [];
  page.showRecordingAlert = (...args) => { alerts.push(args); };
  page.hashSummaryTranscript = async () => 'sha256:0';
  const meeting = { ...MEETING, transcript: 'x', ai: { diarization: { speakerNames: {} } } };
  const open = () => page.renderHistorySpeakers(meeting, [{ start: '00:00', end: '00:05', speaker: 'Speaker 1', text: 'Hello there.' }]);
  const type = (name) => {
    const field = run('historySpeakers').fields.get('Speaker 1');
    field.value = name;
    field.fire('blur');
  };
  open();
  type('Sara');
  await settle();
  page.clearHistorySpeakers();
  updates.calls[0].reject(new Error('locked'));
  await settle();
  assert.deepEqual(plain(alerts), [['Could not save the name “Sara” for Speaker 1 in “Standup”. Open the recording and enter it again.']]);

  // While the panel is open its own line says it and keeps the typed name.
  open();
  page.openHistorySpeakerPanel();
  type('Omid');
  await settle();
  updates.calls[1].reject(new Error('locked'));
  await settle();
  assert.equal(alerts.length, 1);
  assert.match(byId('history-speaker-status').textContent, /Could not save the name/);
  assert.equal(run('historySpeakers').fields.get('Speaker 1').value, 'Omid');
});

test('after main did not answer for a while, each waiting question about the recording counts once', async () => {
  const states = deferred();
  const ticks = [];
  const loaded = loadRendererPage({ electronAPI: { getRecordingState: states.call }, globals: { setInterval: (run) => ticks.push(run) } });
  const { page, set, run } = loaded;
  const logs = [];
  page.addLog = (text) => { logs.push(text); };
  for (const name of ['showRecordingFromMain', 'setRecordingState']) page[name] = (value) => { set({ recordingState: value.state || value }); };
  set({ recordingState: 'stopping' });
  page.startRecordingPresencePoll();
  for (let n = 0; n < 5; n += 1) void ticks[0]();
  for (const { resolve } of states.calls) resolve({ state: 'recording' });
  await settle();
  assert.deepEqual(logs, ['The recording is active.']);

  // An answer to an old question never touches the state that came after it.
  set({ recordingState: 'stopping' });
  page.startRecordingPresencePoll();
  const waiting = ticks[1]();
  page.stopRecordingPresencePoll();
  set({ recordingState: 'starting' });
  page.startRecordingPresencePoll();
  states.calls.at(-1).resolve({ state: 'idle' });
  await waiting;
  assert.equal(run('recordingState'), 'starting');

  // A failed question does not end the asking.
  const failed = ticks[2]();
  states.calls.at(-1).reject(new Error('gone'));
  await failed;
  const asked = states.calls.length;
  void ticks[2]();
  assert.equal(states.calls.length, asked + 1);
});

test('the export window shows a refusal of main as it is, and the raw text of anything else behind Details', async () => {
  const { page, byId, open, saves, save, error } = exportWindow();
  const box = page.document.createElement('div');
  box.append(byId('transcript-export-error'));
  const details = () => box.querySelector('pre')?.textContent ?? null;
  open('a');
  const fail = async (message) => {
    save();
    saves.calls.at(-1).reject(new Error(`Error invoking remote method 'save-transcript-as': Error: ${message}`));
    await settle();
  };
  for (const refusal of [
    'The file could not be saved there (EBUSY). Choose another folder or name.',
    'AvaNevis keeps its own data in that folder. Choose another folder.',
  ]) {
    await fail(refusal);
    assert.deepEqual([error(), details()], [refusal, null]);
  }
  await fail('Failed to get meeting: C:\\Users\\mina\\x');
  assert.deepEqual([error(), details()], [
    'The transcript could not be saved. Try again, or choose another format.', 'Failed to get meeting: ~\\x',
  ]);
  page.showTranscriptExportError('');
  assert.deepEqual([error(), details()], ['', null], 'the details go with their error');
});
