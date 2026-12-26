'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const MEETING = { id: '7', title: 'Standup', tag: 'lecture', transcriptionStatus: 'completed' };
const SPIES = ['commitActivityRename', 'cancelActivityRename', 'beginActivityRename', 'deleteActivityMeeting', 'cancelActivityTranscription',
  'retryActivityTranscription', 'openMeetingInHistory', 'openHistorySpeakerNames', 'toggleTagPickerPopover', 'closeActiveTagPopover',
  'commitMeetingTagChange', 'focusActivityRenameInput', 'activateTab'];
const REFRESH = ['updateResumePendingBanner', 'refreshIdleStatusPill', 'updateSoftQueueDepthWarning', 'updateBackgroundTranscriptionTip', 'restoreInlineTitleEditorFocus'];

/** One activity list. `jobs` are queue jobs; a meeting without a job shows as its own status. */
function list({ jobs = [], meetings = [MEETING], missing, ...variables } = {}) {
  const calls = [];
  const loaded = loadRendererPage({ missing });
  const { page, byId } = loaded;
  loaded.set({ recordingState: 'idle', meetings, transcriptionQueueState: { seq: 1, jobs, queued: jobs.length }, ...variables });
  for (const name of [...SPIES, ...REFRESH]) page[name] = (...args) => { calls.push([name, ...args.map((arg) => (typeof arg === 'object' ? 'options' : arg))]); };
  loaded.set({ triggerAudioImportFromUi: (_, options) => calls.push(['triggerAudioImportFromUi', plain(options)]) });
  page.renderActivityList();
  const listEl = byId('activity-list');
  return {
    ...loaded, calls, listEl,
    rows: () => listEl.children,
    find: (selector) => listEl.querySelector(selector),
    buttons: () => listEl.querySelectorAll('.activity-row-actions')[0]?.children || [],
    button: (label) => listEl.querySelectorAll('button').find((item) => item.textContent === label),
  };
}

const job = (status, extra = {}) => ({ meetingId: '7', title: 'Standup', status, ...extra });

test('an empty activity list offers the import and refreshes what depends on the queue', () => {
  const { listEl, calls, set, byId } = list({ meetings: [] });
  assert.equal(listEl.children[0].id, 'activity-empty');
  assert.ok(listEl.children[0].textContent);
  assert.deepEqual(calls.map(([name]) => name), REFRESH);
  calls.length = 0;
  listEl.children[1].click();
  set({ triggerAudioImportFromUi: undefined });
  let clicked = 0;
  byId('import-audio-button').addEventListener('click', () => { clicked += 1; });
  listEl.children[1].click();
  assert.deepEqual(calls, [['triggerAudioImportFromUi', { openHistory: true }], ['activateTab', 'history']]);
  assert.equal(clicked, 1);
  assert.deepEqual(list({ missing: ['activity-list'] }).calls, [], 'a page without the list does nothing');
});

test('each job state gives a row its class, chip and buttons, and each button does its own thing', () => {
  const stopped = (label) => `${label}: the click must not also open the recording`;
  const expected = {
    Rename: ['beginActivityRename', '7', 'Standup'], Delete: ['deleteActivityMeeting', '7', 'Standup'], Cancel: ['cancelActivityTranscription', '7'],
    'Retry transcription': ['retryActivityTranscription', '7'], 'Open in History': ['openMeetingInHistory', '7'], 'Name speakers': ['openHistorySpeakerNames', '7'],
  };
  const table = [
    [[job('active', { phase: 'transcribing' })], 'pending', 'activity-row is-active', ['Rename', 'Delete', 'Cancel'], false],
    [[job('queued')], 'pending', 'activity-row', ['Rename', 'Delete', 'Cancel'], false],
    [[job('failed')], 'failed', 'activity-row is-failed', ['Rename', 'Delete', 'Retry transcription', 'Open in History'], true],
    [[job('ready', { speakerCount: 2 })], 'completed', 'activity-row is-ready', ['Rename', 'Delete', 'Open in History', 'Name speakers'], true],
    [[job('ready')], 'completed', 'activity-row is-ready', ['Rename', 'Delete', 'Open in History'], true],
  ];
  for (const [jobs, transcriptionStatus, className, labels, opens] of table) {
    const { rows, buttons, calls } = list({ jobs, meetings: [{ ...MEETING, transcriptionStatus }] });
    const name = `${jobs[0].status} ${jobs[0].speakerCount || ''}`;
    assert.equal(rows().length, 1, name);
    const [row] = rows();
    assert.equal(row.className, className, name);
    assert.deepEqual(buttons().map((button) => button.textContent), labels, name);
    calls.length = 0;
    for (const button of buttons()) {
      assert.equal(button.click().stopped, true, stopped(button.textContent));
      assert.deepEqual(calls.pop(), expected[button.textContent], name);
    }
    row.click();
    assert.deepEqual(calls, opens ? [['openMeetingInHistory', '7']] : [], name);
    assert.equal(row.style.cursor, opens ? 'pointer' : undefined, name);
  }
});

test('speakers known from the saved recording also offer Name speakers', () => {
  const ai = { diarization: { speakerCount: 2 } };
  assert.ok(list({ jobs: [job('ready')], meetings: [{ ...MEETING, ai }] }).button('Name speakers'));
});

test('a busy row disables its buttons and says what it does', () => {
  const failed = list({ jobs: [job('failed')], meetings: [{ ...MEETING, transcriptionStatus: 'failed' }], activityActionBusyMeetingId: '7' });
  assert.deepEqual(failed.buttons().map((button) => [button.textContent, button.disabled]),
    [['Rename', true], ['Deleting…', true], ['Retry transcription', true], ['Open in History', false]],
    'a rename or a delete runs, and not a transcription');
  const active = list({ jobs: [job('active')], activityActionBusyMeetingId: '7' });
  assert.deepEqual(active.buttons().map((button) => [button.textContent, button.disabled]), [['Rename', true], ['Deleting…', true], ['Cancelling…', true]]);
});

test('the rename form replaces the title and keeps one draft', () => {
  const { page, find, buttons, button, calls, run, rows } = list({
    jobs: [job('failed')], meetings: [{ ...MEETING, transcriptionStatus: 'failed' }], activityRenameMeetingId: '7', activityRenameDraft: 'Draft',
  });
  const form = find('.activity-rename-form');
  const input = find('.activity-rename-input');
  assert.equal(find('.activity-row-title'), null);
  assert.deepEqual([input.value, input.maxLength, input.disabled], ['Draft', 120, false]);
  assert.deepEqual(buttons().map((item) => [item.textContent, item.disabled]), [['Delete', true], ['Retry transcription', true], ['Open in History', true]]);
  calls.length = 0;
  input.value = 'New title';
  input.fire('input');
  assert.equal(run('activityRenameDraft'), 'New title');
  assert.equal(form.fire('click').stopped, true);
  const submit = form.fire('submit');
  assert.deepEqual([submit.defaultPrevented, submit.stopped, calls.splice(0)], [true, true, [['commitActivityRename', '7']]]);
  form.fire('focusout', { relatedTarget: button('Save') });
  assert.deepEqual(calls, [], 'moving inside the form does not save');
  form.fire('focusout', { relatedTarget: page.document.body });
  form.fire('focusout', { relatedTarget: null });
  assert.deepEqual(calls.splice(0), [['commitActivityRename', '7'], ['commitActivityRename', '7']]);
  assert.equal(input.fire('keydown', { key: 'a' }).defaultPrevented, false);
  assert.equal(input.fire('keydown', { key: 'Escape' }).defaultPrevented, true);
  const cancel = button('Cancel').click();
  assert.deepEqual([cancel.defaultPrevented, cancel.stopped], [true, true]);
  assert.deepEqual(calls.splice(0), [['cancelActivityRename'], ['cancelActivityRename']]);
  rows()[0].click();
  assert.deepEqual(calls, [], 'a row being renamed does not open');
  const busy = list({ jobs: [job('failed')], activityRenameMeetingId: '7', activityActionBusyMeetingId: '7' });
  assert.deepEqual([busy.button('Saving…').disabled, busy.button('Cancel').disabled, busy.find('.activity-rename-input').disabled], [true, true, true]);
});

test('the tag button opens the picker for its own recording', async () => {
  const { find, page, calls } = list({ jobs: [job('active')] });
  const trigger = find('.activity-tag-btn');
  const popover = find('.recording-tag-popover');
  assert.equal(popover.hidden, true);
  assert.equal(popover.getAttribute('aria-label'), 'Tag for Standup');
  let options;
  page.toggleTagPickerPopover = (value) => { options = value; };
  assert.equal(trigger.click().stopped, true);
  assert.deepEqual([options.triggerBtn === trigger, options.popoverEl === popover, options.activityMeetingId, options.currentTag],
    [true, true, '7', 'lecture']);
  calls.length = 0;
  await options.onSelect('podcast');
  assert.deepEqual(calls, [['commitMeetingTagChange', '7', 'podcast']]);
  assert.equal(list({ jobs: [job('active')], meetings: [] }).find('.activity-tag-btn'), null, 'no saved recording, no tag');
});

test('an open tag picker of the list closes before the list is cleared and opens again on the same recording', () => {
  const loaded = list({ jobs: [job('active'), job('queued', { meetingId: '8' })], meetings: [MEETING, { ...MEETING, id: '8' }] });
  const { page, set, listEl } = loaded;
  const events = [];
  page.closeActiveTagPopover = () => events.push(['close', listEl.children.length]);
  page.toggleTagPickerPopover = ({ activityMeetingId, popoverEl, triggerBtn, currentTag, onSelect }) => {
    // The picker opens inside its anchor, before the row is on the page.
    events.push(['open', activityMeetingId, popoverEl.parentElement === triggerBtn.parentElement, Boolean(triggerBtn.closest('.activity-row')), currentTag, typeof onSelect]);
  };
  set({ activeOpenTagPopover: { activityMeetingId: '8' } });
  page.renderActivityList();
  assert.deepEqual(events, [['close', 2], ['open', '8', true, false, 'lecture', 'function']]);
  events.length = 0;
  set({ activeOpenTagPopover: { meetingId: '8' } });
  page.renderActivityList();
  assert.deepEqual(events, [], 'a picker of another list stays');
});

test('a new render gives the focus back to the same button, or to the title when it is gone', () => {
  const start = () => list({ jobs: [job('failed')], meetings: [{ ...MEETING, transcriptionStatus: 'failed' }] });
  const same = start();
  same.button('Retry transcription').focus();
  const before = same.document.activeElement;
  same.page.renderActivityList();
  assert.notEqual(same.document.activeElement, before);
  assert.equal(same.document.activeElement, same.button('Retry transcription'));
  assert.deepEqual(plain(same.document.activeElement.focusOptions), { preventScroll: true });
  assert.equal(same.calls.at(-1)[0], 'restoreInlineTitleEditorFocus');

  for (const change of [{ transcriptionQueueState: { seq: 2, jobs: [job('active')] } }, { activityActionBusyMeetingId: '7' }]) {
    const gone = start();
    gone.button('Retry transcription').focus();
    gone.set(change);
    gone.page.renderActivityList();
    assert.equal(gone.document.activeElement.className, 'activity-row-title');
  }
  const renaming = start();
  renaming.set({ activityRenameMeetingId: '7' });
  renaming.page.renderActivityList();
  renaming.find('.activity-rename-input').focus();
  renaming.calls.length = 0;
  renaming.page.renderActivityList();
  assert.deepEqual(renaming.calls.slice(-2), [['focusActivityRenameInput', 'options'], ['restoreInlineTitleEditorFocus']]);
});

test('the line under a title shows the chip, the length and why a recording waits', () => {
  const saved = (extra) => ({ jobs: [], meetings: [{ ...MEETING, transcriptionStatus: 'failed', ...extra }] });
  const chip = (options) => { const { find } = list(options); return find('.activity-row-meta').children[0].className; };
  assert.equal(chip({ jobs: [job('active')] }), 'activity-chip transcribing');
  assert.equal(chip({ jobs: [job('active', { phase: 'preparing' })] }), 'activity-chip preparing');
  assert.equal(chip({ jobs: [job('failed')] }), 'activity-chip failed');
  assert.equal(chip(saved({ transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' })), 'meeting-item-audio-only-badge');
  assert.equal(list({ jobs: [job('cancelled')] }).rows()[0].className, 'activity-row is-failed');
  const long = list({ jobs: [job('queued', { durationSeconds: 125 })] });
  assert.ok(long.find('.activity-row-duration').textContent);
  const unavailable = list(saved({ language: 'zh', transcriptionRequest: { language: 'zh', engine: 'parakeet' } }));
  assert.match(unavailable.find('.activity-row-pacing').textContent, /can’t transcribe this language/);
  assert.equal(Boolean(long.find('.activity-row-pacing')), false);
});

test('the tag picker that opens again saves to the same recording', () => {
  const { page, set, calls } = list({ jobs: [job('active')] });
  let options;
  page.toggleTagPickerPopover = (value) => { options = value; };
  set({ activeOpenTagPopover: { activityMeetingId: '7' } });
  page.renderActivityList();
  calls.length = 0;
  options.onSelect('podcast');
  assert.deepEqual(calls, [['commitMeetingTagChange', '7', 'podcast']]);
});

/** The Home list with its real rename. `update` answers for main, and `loads` counts how often History is read again. */
function renaming(update, { title = 'Budget review' } = {}) {
  const alerts = [];
  const calls = [];
  const loaded = loadRendererPage({
    electronAPI: { updateMeeting: (id, updates) => { calls.push([id, plain(updates)]); return update(calls.length); } },
    globals: { alert: (text) => alerts.push(text) },
  });
  const { page, set, run, byId } = loaded;
  let loads = 0;
  page.loadMeetingHistory = async () => { loads += 1; return {}; };
  set({
    recordingState: 'idle', meetings: [{ ...MEETING, title, transcriptionStatus: 'failed' }],
    transcriptionQueueState: { seq: 1, jobs: [job('failed', { title })], queued: 1 },
  });
  page.beginActivityRename('7', title);
  const toast = byId('app-toast');
  const input = () => byId('activity-list').querySelector('.activity-rename-input');
  return {
    ...loaded, alerts, calls, input, toast,
    loads: () => loads,
    error: () => toast.querySelector('[role="alert"]').textContent,
    button: (name) => toast.querySelectorAll('button').find((item) => item.textContent === name || item.getAttribute('aria-label') === name),
    type: (value) => { input().value = value; input().fire('input'); },
    leave: (relatedTarget = null) => byId('activity-list').querySelector('.activity-rename-form').fire('focusout', { relatedTarget }),
    log: () => run('progressLog').textContent,
  };
}

const LOCKED_LIBRARY = "Error invoking remote method 'update-meeting': Error: Traceback (most recent call last):\nPermissionError: [WinError 32] The process cannot access the file: 'C:\\\\Users\\\\mina\\\\recordings\\\\meetings.x.tmp' -> 'C:\\\\Users\\\\mina\\\\recordings\\\\meetings.json'";

test('a failed rename names the recording in an error that stays, and keeps what was typed', async () => {
  const view = renaming(async () => { throw new Error(LOCKED_LIBRARY); });
  view.type('Budget 2027');
  await view.page.commitActivityRename('7');
  assert.deepEqual(view.alerts, [], 'no system dialog');
  assert.match(view.error(), /^"Budget review" could not be renamed\. /);
  assert.doesNotMatch(view.error(), /WinError|Traceback|remote method/);
  view.button('Details').click();
  assert.match(view.toast.textContent, /WinError 32/);
  assert.doesNotMatch(view.toast.textContent + view.log(), /mina|remote method/);
  assert.deepEqual([view.input().value, view.input().disabled, view.loads()], ['Budget 2027', false, 0]);
});

test('after a failed rename only Save, Enter or a new title tries again, not a click on the error', async () => {
  const view = renaming(async (call) => {
    if (call < 3) throw new Error(LOCKED_LIBRARY);
    return { id: '7', title: 'Budget 2028' };
  });
  view.type('Budget 2027');
  view.leave();
  await settle();
  assert.equal(view.calls.length, 1, 'leaving the field saves');
  view.leave(view.button('Dismiss message'));
  view.leave();
  await settle();
  assert.equal(view.calls.length, 1);
  await view.page.commitActivityRename('7');
  assert.equal(view.calls.length, 2, 'Save tries again with the same title');
  view.type('Budget 2028');
  view.leave();
  await settle();
  assert.deepEqual(view.calls.at(-1), ['7', { title: 'Budget 2028' }]);
  assert.deepEqual([view.error(), view.input()], ['', null], 'the error is no longer true');
});

test('a recording that is gone, or whose new title is not certain, closes the field and reads History again', async () => {
  for (const [update, sentence] of [
    [async () => { throw new Error("Error invoking remote method 'update-meeting': Error: Meeting not found: 7"); }, '"Budget review" could not be renamed. It is no longer in History.'],
    [async () => null, '"Budget review" could not be renamed. It is no longer in History.'],
    [async () => { throw new Error('Failed to parse updated meeting: Unexpected end of JSON input'); }, /^AvaNevis could not check whether "Budget review" was renamed\. /],
  ]) {
    const view = renaming(update);
    view.type('Budget 2027');
    await view.page.commitActivityRename('7');
    if (typeof sentence === 'string') assert.equal(view.error(), sentence);
    else assert.match(view.error(), sentence);
    assert.deepEqual([view.input(), view.loads()], [null, 1]);
  }
});

test('a failed read of History after a rename leaves the error of the rename', async () => {
  const view = renaming(async () => null);
  view.page.loadMeetingHistory = async () => { throw new Error('No answer.'); };
  view.type('Budget 2027');
  await view.page.commitActivityRename('7');
  assert.match(view.error(), /no longer in History/);
  assert.equal(view.run('activityActionBusyMeetingId'), null);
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

test('an error that is still open is not shown a second time when the person comes back', () => {
  const view = away();
  view.alert('It ended.');
  assert.deepEqual(view.comeBack(), []);
  assert.deepEqual(view.said(), ['It ended.', '']);
});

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
