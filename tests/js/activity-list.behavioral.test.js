'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain } = require('./renderer-page-helpers');

const MEETING = {
  id: '7', title: 'Standup', date: '2026-01-05T09:30:00', duration: '2:05', transcriptionStatus: 'completed',
};
const SPIES = ['cancelActivityTranscription', 'retryActivityTranscription', 'openRecentRecording', 'activateTabAndFocusHeading', 'activateTab'];
const REFRESH = ['updateResumePendingBanner', 'refreshIdleStatusPill', 'updateSoftQueueDepthWarning', 'updateBackgroundTranscriptionTip', 'restoreInlineTitleEditorFocus'];

/** One list. `jobs` are queue jobs; a meeting without a job shows as its own status. */
function list({ jobs = [], meetings = [MEETING], missing, ...variables } = {}) {
  const calls = [];
  const loaded = loadRendererPage({ missing });
  const { page, byId } = loaded;
  loaded.set({ recordingState: 'idle', meetings, transcriptionQueueState: { seq: 1, jobs }, ...variables });
  for (const name of [...SPIES, ...REFRESH]) page[name] = (...args) => { calls.push([name, ...args]); };
  loaded.set({ triggerAudioImportFromUi: (_, options) => calls.push(['triggerAudioImportFromUi', plain(options)]) });
  page.renderActivityList();
  const listEl = byId('activity-list');
  const rows = () => listEl.querySelectorAll('.activity-row');
  return {
    ...loaded, calls, listEl, rows,
    row: (id) => rows().find((item) => item.dataset.meetingId === id),
    find: (selector) => listEl.querySelector(selector),
    showAll: () => loaded.run('activityShowAllItem'),
    button: (label) => listEl.querySelectorAll('button').find((item) => item.textContent === label),
    draw: (values = {}) => { loaded.set(values); page.renderActivityList(); },
    queue: (nextJobs) => { loaded.set({ transcriptionQueueState: { seq: 2, jobs: nextJobs } }); page.renderActivityList(); },
  };
}

const job = (status, extra = {}) => ({ meetingId: '7', title: 'Standup', status, ...extra });
const other = (id, extra = {}) => ({ ...MEETING, id, title: `Recording ${id}`, ...extra });
const opener = (row) => row.querySelector('.activity-row-open');
const action = (row) => row.querySelector('.activity-row-action');

test('an empty list says how to get a recording, offers the import and refreshes what depends on the queue', () => {
  const view = list({ meetings: [] });
  const { listEl, calls, set, byId } = view;
  assert.equal(listEl.children[0].id, 'activity-empty');
  assert.equal(listEl.children[0].textContent, 'Start a recording or import a file');
  assert.equal(view.showAll().hidden, true);
  assert.deepEqual(calls.map(([name]) => name), REFRESH);
  calls.length = 0;
  view.button('import a file').click();
  set({ triggerAudioImportFromUi: undefined });
  let clicked = 0;
  byId('import-audio-button').addEventListener('click', () => { clicked += 1; });
  view.button('import a file').click();
  assert.deepEqual(calls, [['triggerAudioImportFromUi', { openHistory: true }], ['activateTab', 'history']]);
  assert.equal(clicked, 1);
  view.draw({ meetings: [MEETING] });
  assert.equal(view.find('#activity-empty'), null);
  assert.equal(view.rows().length, 1);
  assert.deepEqual(list({ missing: ['activity-list'] }).calls, [], 'a page without the list does nothing');
});

test('each row opens its recording and has at most one button for its transcription', () => {
  const table = [
    [[job('active', { phase: 'transcribing' })], 'pending', 'activity-row recording-row', 'Cancel', 'cancelActivityTranscription'],
    [[job('queued')], 'pending', 'activity-row recording-row', 'Cancel', 'cancelActivityTranscription'],
    [[job('failed')], 'failed', 'activity-row is-failed recording-row', 'Retry', 'retryActivityTranscription'],
    [[job('cancelled')], 'failed', 'activity-row is-failed recording-row', 'Retry', 'retryActivityTranscription'],
    [[job('ready', { speakerCount: 2 })], 'completed', 'activity-row recording-row', null],
    [[], 'completed', 'activity-row recording-row', null],
  ];
  for (const [jobs, transcriptionStatus, className, label, called] of table) {
    const view = list({ jobs, meetings: [{ ...MEETING, transcriptionStatus }] });
    const name = `${jobs[0]?.status || 'no job'} ${transcriptionStatus}`;
    const [row] = view.rows();
    assert.equal(row.className, className, name);
    assert.deepEqual(row.querySelectorAll('button').map((item) => item.textContent).filter(Boolean).slice(1), label ? [label] : [], name);
    view.calls.length = 0;
    opener(row).click();
    action(row)?.click();
    assert.deepEqual(view.calls, [['openRecentRecording', '7'], ...(label ? [[called, '7']] : [])], name);
  }
});

test('a recording that waits for the user offers Transcribe, and a busy row says that it cancels', () => {
  const { page } = list();
  const label = (extra) => action(page.createActivityRow({
    meetingId: '7', title: 'Standup', status: 'waits_for_user', chip: 'Not transcribed yet', actions: ['retry'], ...extra,
  })).textContent;
  assert.deepEqual([label(), label({ hasTranscript: true })], ['Transcribe', 'Retry']);
  const busy = list({ jobs: [job('active')], activityActionBusyMeetingId: '7' });
  assert.deepEqual([action(busy.rows()[0]).textContent, action(busy.rows()[0]).disabled], ['Cancelling…', true]);
});

const facts = (row) => row.querySelector('.recording-row-facts').children.map((part) => part.textContent || part.dataset.tag);

test('a row shows its tag, day and length in one line, and its button says them in words', () => {
  const view = list({ jobs: [job('ready')], meetings: [{ ...MEETING, title: 'گزارش جلسه', tag: 'lecture' }] });
  const [row] = view.rows();
  const thisYear = (text) => text.replace(' 2026', new Date().getFullYear() === 2026 ? '' : ' 2026');
  assert.deepEqual(facts(row), ['lecture', thisYear('5 Jan 2026'), '2 min']);
  assert.equal(opener(row).getAttribute('aria-label'), thisYear('گزارش جلسه, Lecture, 5 Jan 2026 09:30, 2 minutes 5 seconds'));
  assert.equal(opener(row).title, thisYear('گزارش جلسه\n5 Jan 2026, 09:30 · 2 min · Lecture'));
  assert.equal(row.querySelector('.activity-row-title').getAttribute('dir'), 'auto');
  const [finished] = list({ meetings: [{ ...MEETING, duration: '0:00', date: '' }] }).rows();
  assert.deepEqual([opener(finished).getAttribute('aria-label'), facts(finished)], ['Standup', []]);
});

test('a row says its state in place of its length, and what a retry uses before it is pressed', () => {
  const failed = (extra) => ({ meetings: [{ ...MEETING, transcriptionStatus: 'failed', ...extra }] });
  const state = (options) => facts(list(options).rows()[0]).at(-1);
  assert.equal(state({ jobs: [job('active', { percent: 42 })] }), 'Transcribing 42%');
  assert.equal(state({ jobs: [job('failed')] }), 'Couldn’t transcribe');
  assert.equal(state(failed({ transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' })), 'Audio only');
  const [unavailable] = list(failed({ language: 'zh', transcriptionRequest: { language: 'zh', engine: 'parakeet' } })).rows();
  assert.match(unavailable.dataset.hint, /can’t transcribe this language/);
  assert.match(opener(unavailable).getAttribute('aria-description'), /can’t transcribe this language/);
  assert.equal(list({ jobs: [job('queued')] }).rows()[0].dataset.hint, undefined);
});

test('a row offers a new name and the delete, and only Cancel while its transcription waits or runs', () => {
  const names = (options) => list(options).rows()[0].querySelector('.recording-row-actions').children.map((part) => part.getAttribute('aria-label') || '');
  assert.deepEqual(names({}), ['', 'Rename "Standup"', 'Delete "Standup"']);
  for (const status of ['active', 'queued']) assert.deepEqual(names({ jobs: [job(status)] }), ['Cancel transcription: Standup']);
});

test('a progress step changes the words of its row and makes no row again', () => {
  const view = list({ jobs: [job('active', { percent: 10 })], meetings: [MEETING, other('8')] });
  const [first, second] = view.rows();
  opener(second).focus();
  view.draw();
  assert.deepEqual(view.listEl.children.map((item) => item), [first, second], 'nothing said differs');
  view.queue([job('active', { percent: 11 })]);
  assert.equal(view.rows()[0], first);
  assert.match(first.textContent, /11%/);
  assert.equal(view.rows()[1], second);
  assert.equal(view.document.activeElement, opener(second));
  // Other actions are another row: a press that began on Cancel does nothing there.
  view.queue([job('failed')]);
  assert.notEqual(view.rows()[0], first);
});

test('a row that is built again keeps the focus on the same button', () => {
  const view = list({ jobs: [job('failed')], meetings: [{ ...MEETING, transcriptionStatus: 'failed' }] });
  view.button('Retry').focus();
  const before = view.document.activeElement;
  view.draw({ meetings: [{ ...MEETING, title: 'New name', transcriptionStatus: 'failed' }] });
  assert.notEqual(view.document.activeElement, before);
  assert.equal(view.document.activeElement, action(view.rows()[0]));
  assert.deepEqual(plain(view.document.activeElement.focusOptions), { preventScroll: true });
  // The button is gone: its row has it.
  view.queue([job('ready')]);
  assert.equal(view.document.activeElement, opener(view.rows()[0]));
});

test('a row that goes hands the focus to the next row, else the one before, never to an action', () => {
  const meetings = [MEETING, other('8', { transcriptionStatus: 'failed' }), other('9', { transcriptionStatus: 'failed' })];
  const view = list({ meetings });
  action(view.row('8')).focus();
  view.draw({ meetings: [meetings[0], meetings[2]] });
  assert.equal(view.document.activeElement, opener(view.row('9')));
  view.draw({ meetings: [meetings[0]] });
  assert.equal(view.document.activeElement, opener(view.row('7')));
});

test('the row of the open recording is marked, and unmarked when it closes', () => {
  const view = list({ meetings: [MEETING, other('8')], currentMeetingId: '8' });
  const marks = () => view.rows().map((row) => [row.classList.contains('selected'), opener(row).getAttribute('aria-current')]);
  assert.deepEqual(marks(), [[false, null], [true, 'true']]);
  const [first] = view.rows();
  view.set({ currentMeetingId: '7' });
  view.page.markOpenActivityRow();
  assert.deepEqual(marks(), [[true, 'true'], [false, null]]);
  view.draw({ currentMeetingId: null });
  assert.deepEqual(marks(), [[false, null], [false, null]]);
  assert.equal(view.rows()[0], first);
});

test('Show all in History follows the rows with a recording', () => {
  const view = list();
  view.showAll().click();
  assert.deepEqual(view.calls.at(-1), ['activateTabAndFocusHeading', 'history']);
  const live = list({ meetings: [], recordingState: 'recording', recordingStartTime: Date.now() });
  assert.equal(live.showAll().hidden, true);
});

/** The list next to a capture: `state(next)` is what setRecordingState tells the listeners. */
function capture() {
  const view = list({ meetings: [MEETING] });
  let previous = 'idle';
  return {
    ...view,
    state: (next, values = {}) => {
      view.set({ recordingState: next, ...values });
      view.page.notifyRecordingStateChange(next, previous);
      previous = next;
    },
    said: () => view.rows().map((row) => `${row.querySelector('.activity-row-title').textContent}: ${
      (/^(Recording|Saving|Waiting)$/.exec(row.querySelector('.recording-row-state')?.textContent) || [''])[0]}`),
  };
}

test('a capture has a row that is not a button until the saved recording takes its place', () => {
  const view = capture();
  view.state('countdown');
  assert.deepEqual(view.said(), ['Standup: ']);
  view.state('recording', { recordingStartTime: Date.now(), currentRecordingMeeting: null });
  assert.deepEqual(view.said(), ['New recording: Recording', 'Standup: ']);
  assert.equal(view.rows()[0].querySelector('button'), null);
  view.state('stopping');
  assert.deepEqual(view.said(), ['New recording: Saving', 'Standup: ']);
  // The job is announced before the stop answers.
  view.queue([job('queued', { meetingId: 'new', title: 'Saved' })]);
  assert.deepEqual(view.said(), ['Saved: Waiting', 'Standup: ']);
  view.draw({ currentRecordingMeeting: other('new'), meetings: [other('new', { title: 'Saved' }), MEETING] });
  assert.deepEqual(view.said(), ['Saved: Waiting', 'Standup: ']);
  view.state('idle');
  assert.deepEqual(view.said(), ['Saved: Waiting', 'Standup: ']);
});

test('a recording without transcription takes the place of the live row, and a discarded one only drops it', () => {
  const saving = capture();
  saving.state('recording', { recordingStartTime: Date.now() });
  saving.state('stopping');
  saving.draw({ meetings: [other('new'), MEETING] });
  assert.deepEqual(saving.said(), ['Recording new: ', 'Standup: ']);
  const discarded = capture();
  discarded.state('recording', { recordingStartTime: Date.now() });
  discarded.state('cancelling');
  assert.deepEqual(discarded.said(), ['Standup: ']);
  discarded.state('idle');
  assert.deepEqual(discarded.said(), ['Standup: ']);
});

test('a row of a recording that History does not have yet reads the list before it opens', async () => {
  const view = loadRendererPage();
  const calls = [];
  view.page.loadMeetingHistory = async () => { calls.push('load'); view.set({ meetings: [MEETING] }); };
  view.page.activateTab = (tab) => { calls.push(tab); };
  view.page.activateHistoryDetailTab = () => {};
  view.page.selectMeeting = async (id) => { calls.push(`open ${id}`); };
  view.set({ meetings: [] });
  await view.page.openMeetingInHistory('7');
  await view.page.openMeetingInHistory('7');
  assert.deepEqual(calls, ['load', 'history', 'open 7', 'history', 'open 7']);
});

test('a finished job of a recording deleted in this window leaves the list', () => {
  const view = list({ jobs: [job('ready')] });
  view.page.renderMeetingList = () => {};
  view.page.dropDeletedMeetings(['7']);
  assert.equal(view.rows().length, 0);
  view.draw({ meetings: [MEETING] });
  view.draw({ meetings: [] });
  assert.equal(view.rows().length, 1, 'a restore forgets the delete');
});

/** The page while the person is in another window. `comeBack` is their return, and says what is on the screen then. */
function away() {
  const loaded = loadRendererPage();
  const { page, document, byId } = loaded;
  const toast = byId('app-toast');
  const shown = [];
  const { showAppToast } = page;
  page.showAppToast = (message, variant, ...rest) => { shown.push([variant, message]); return showAppToast(message, variant, ...rest); };
  document.hasFocus = () => false;
  return {
    ...loaded, shown,
    alert: page.showRecordingAlert,
    toast: (...args) => page.showAppToast(...args),
    leave: () => { document.hasFocus = () => false; },
    said: () => ['alert', 'status'].map((role) => toast.querySelector(`[role="${role}"]`).textContent),
    dismiss: () => toast.querySelectorAll('button').find((item) => item.getAttribute('aria-label') === 'Dismiss message').click(),
    comeBack: () => {
      shown.length = 0;
      document.hasFocus = () => true;
      page.fire('focus');
      page.listeners = page.listeners.filter((entry) => !entry.options?.once);
      return shown.slice();
    },
  };
}

test('an error that was dismissed does not come back', () => {
  const view = away();
  view.alert('It ended.');
  view.dismiss();
  assert.deepEqual([view.comeBack(), view.said()], [[], ['', '']]);
  view.leave();
  view.alert('No sound.', 'warning');
  assert.deepEqual(view.comeBack(), [['warning', 'No sound.']], 'and it does not come with a later one');
});

test('a warning is shown again, because it goes by itself, and it leaves an open error alone', () => {
  const view = away();
  view.alert('No sound.', 'warning');
  view.alert('It ended.');
  assert.deepEqual(view.comeBack(), [['warning', 'No sound.']]);
  assert.deepEqual(view.said(), ['It ended.', 'No sound.']);
  assert.deepEqual(view.comeBack(), [], 'only once');
});

test('an error whose place another error took while the person was away is shown under the newer one', () => {
  const view = away();
  view.alert('First.');
  view.toast('Second.', 'error');
  assert.deepEqual(view.comeBack(), [['warning', 'First.']]);
  assert.deepEqual(view.said(), ['Second.', 'First.']);

  // Nothing is open any more, so it is an error again, and that one stays.
  const closed = away();
  closed.alert('First.');
  closed.toast('Second.', 'error');
  closed.dismiss();
  assert.deepEqual(closed.comeBack(), [['error', 'First.']]);

  const same = away();
  same.alert('It ended.');
  same.alert('It ended.');
  assert.deepEqual(same.comeBack(), [], 'the same words are still on the screen');

  // The person had it in front of them.
  const seen = away();
  seen.document.hasFocus = () => true;
  seen.alert('First.');
  seen.toast('Second.', 'error');
  assert.deepEqual(seen.comeBack(), []);
});
