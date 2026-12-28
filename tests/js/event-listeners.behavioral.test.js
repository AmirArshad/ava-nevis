'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const SET_UP = ['setupTranscriptExportDialog', 'setupHistoryDetailTabs', 'renderRecordingTagControl', 'initUpdateUi', 'setupMicPreflightControls', 'setupRecordingAndExportSettings',
  'setupStorageAndZipExportSettings', 'setupOnboardingWizardControls'];
const ACTIONS = ['stopMicPreflight', 'loadAudioDevices', 'handleRecordButtonClick', 'openRecordModeMenu', 'closeRecordModeMenu', 'startRecording', 'discardRecording',
  'resumePendingTranscriptionsFromBanner', 'deleteMeetingHandler', 'copyMeetingTranscript', 'saveMeetingTranscriptToFile', 'retryMeetingTranscription', 'handleSummaryGenerationButtonClick',
  'copyMeetingSummary', 'saveMeetingSummaryToFile', 'toggleTagPickerPopover', 'commitMeetingTagChange', 'closeActiveTagPopover', 'renderMeetingList', 'runHistorySearch', 'clearMeetingSelection',
  'deleteCheckedMeetings', 'syncDeviceSelectTitle', 'saveSettings', 'updateMicPreflightControlsVisibility', 'syncOnboardingAudioDevices', 'persistTranscriptionEnginePreferences',
  'toggleRecordingSourceMute', 'addLog', 'updateButtonUI', 'updateControlsState', 'syncSourceMuteControlsUI', 'stopTimer', 'setTranscriptMessage', 'setRecordingState',
  'invalidateMeetingDetailCache', 'showCompletionToast', 'refreshMeetingDetails', 'prefetchReadyMeetingDetails', 'applyAuthoritativeMuteState'];
const EVENTS = ['onRecordingProgress', 'onAppQuitProgress', 'onRecordingSavedDuringQuit', 'onRecordingInitProgress', 'onTranscriptionProgress', 'onTranscriptionQueueState', 'onDiarizationProgress',
  'onSummaryProgress', 'onAudioLevels', 'onRecordingMuteStateChanged', 'onRecordingWarning', 'onRecordingFailed'];

/** A page before setupEventListeners(). `order` lists listeners, set-ups and clean-ups; `calls` what the handlers called. */
function open({ missing, without = [], recordedBefore = false } = {}) {
  const order = [];
  const calls = [];
  const events = {};
  const electronAPI = Object.fromEntries(EVENTS.filter((name) => !without.includes(name)).map((name) => [name, (handler) => {
    events[name] = handler;
    order.push(name);
    return `stop ${name}`;
  }]));
  const loaded = loadRendererPage({ missing, electronAPI, onListen: ({ target, type, options }) => order.push(`${target} ${type}${options === undefined ? '' : ` ${JSON.stringify(options)}`}`) });
  const { page, byId, set } = loaded;
  order.length = 0;
  const describe = (value) => (value?.id ? `#${value.id}` : (value?.preventDefault ? 'event' : plain(value)));
  for (const name of SET_UP) page[name] = () => { order.push(`${name}()`); };
  for (const name of ACTIONS) page[name] = (...args) => { calls.push([name, ...args.map(describe)]); };
  page.registerCleanup = (cleanup) => { order.push(`clean up: ${cleanup}`); };
  page.loadSettings = () => ({ hasRecordedBefore: recordedBefore });
  page.loadMeetingHistory = async (options) => { calls.push(['loadMeetingHistory', plain(options)]); return {}; };
  set({ audioVisualizer: { stop: () => { calls.push(['visualizer stop']); }, updateLevels: (levels) => { calls.push(['levels', levels]); } } });
  /** Fires one event and returns what it called, and the event when it was kept from the page. */
  const fire = (target, type = 'click', init) => {
    calls.length = 0;
    const event = (typeof target === 'string' ? byId(target) : target).fire(type, init);
    return [...calls, ...(event.defaultPrevented ? ['prevented'] : []), ...(event.stopped ? ['stopped'] : [])];
  };
  /** Sends one event of the main process. */
  const send = (name, payload) => {
    calls.length = 0;
    events[name](payload);
    return [...calls];
  };
  return { ...loaded, order, calls, events, fire, send, start: () => page.setupEventListeners() };
}

const started = (options) => {
  const page = open(options);
  page.start();
  return page;
};

/** Each part of the page with its listeners, in the order they are added. */
const PARTS = [
  ['refresh-devices', ['#refresh-devices click']],
  ['refresh-history', ['#refresh-history click']],
  ['record-btn', ['#record-btn click']],
  ['record-mode-menu', ['#record-mode-toggle click', '#record-mode-toggle keydown', '#record-mode-menu click', '#record-mode-menu keydown', 'document pointerdown', 'document focusin', 'window blur']],
  ['discard-recording-btn', ['#discard-recording-btn click']],
  ['resume-pending-btn', ['#resume-pending-btn click']],
  ['delete-meeting', ['#delete-meeting click']],
  ['copy-transcript-btn', ['#copy-transcript-btn click']],
  ['save-meeting-transcript-btn', ['#save-meeting-transcript-btn click']],
  ['retry-transcription-btn', ['#retry-transcription-btn click']],
  [null, ['setupTranscriptExportDialog()']],
  ['generate-summary-btn', ['#generate-summary-btn click']],
  ['regenerate-summary-btn', ['#regenerate-summary-btn click']],
  ['copy-summary-btn', ['#copy-summary-btn click']],
  ['save-summary-btn', ['#save-summary-btn click']],
  [null, ['setupHistoryDetailTabs()']],
  ['meeting-tag-btn', ['#meeting-tag-btn click']],
  ['recording-tag-btn', ['renderRecordingTagControl()', '#recording-tag-btn click']],
  ['summary-tag-mismatch-regenerate', ['#summary-tag-mismatch-regenerate click']],
  [null, ['document pointerdown', 'window resize', 'window scroll true', 'document focusout']],
  ['meeting-search', ['#meeting-search input']],
  ['selection-clear', ['#selection-clear click']],
  ['selection-delete', ['#selection-delete click']],
  ['mic-select', ['#mic-select change']],
  ['desktop-select', ['#desktop-select change']],
  ['language-select', ['#language-select change']],
  ['mic-mute-btn', ['#mic-mute-btn click']],
  ['desktop-mute-btn', ['#desktop-mute-btn click']],
  ...EVENTS.map((name) => [name, [name, `clean up: stop ${name}`]]),
  [null, ['initUpdateUi()', 'setupMicPreflightControls()', 'setupRecordingAndExportSettings()', 'setupStorageAndZipExportSettings()']],
  // The languages in Settings are one part: without the picker or its button neither listener is added.
  ['settings-language-picker', ['#settings-summary-language keydown', '#settings-language-picker keydown']],
  [null, ['setupOnboardingWizardControls()']],
];
/** Without one of these the set-up throws at that point. Every other part is skipped when it is missing. */
const REQUIRED = ['refresh-devices', 'refresh-history', 'record-btn', 'mic-select', 'desktop-select', 'language-select', 'onRecordingProgress', 'onRecordingInitProgress', 'onTranscriptionProgress',
  'onAudioLevels', 'onRecordingWarning', 'onRecordingFailed'];

test('the page adds every listener once and in this order', () => {
  const { order, start, run } = started();
  const all = PARTS.flatMap(([, entries]) => entries);
  assert.deepEqual(order, all);
  start();
  assert.equal(order.length, all.length, 'a second set-up adds nothing');
  assert.equal(run('isFirstRecording'), true);
  assert.equal(started({ recordedBefore: true }).run('isFirstRecording'), false);
});

test('a part that the page lacks is skipped or stops the set-up, as before', () => {
  const alias = { 'settings-language-picker': ['settings-language-picker', 'settings-languages-toggle'], 'record-mode-menu': ['record-mode-menu', 'record-mode-toggle'], 'meeting-tag-btn': ['meeting-tag-btn', 'meeting-tag-popover'], 'recording-tag-btn': ['recording-tag-btn', 'recording-tag-popover'] };
  for (const [index, [part]] of PARTS.entries()) {
    if (!part) continue;
    for (const name of alias[part] || [part]) {
      const page = open(EVENTS.includes(name) ? { without: [name] } : { missing: [name] });
      const before = PARTS.slice(0, index).flatMap(([, entries]) => entries);
      if (REQUIRED.includes(name)) {
        assert.throws(page.start, { name: 'TypeError' }, name);
        assert.deepEqual(page.order, before, name);
        assert.doesNotThrow(page.start, 'the set-up counts as done');
      } else {
        page.start();
        assert.deepEqual(page.order, [...before, ...PARTS.slice(index + 1).flatMap(([, entries]) => entries)], name);
      }
    }
  }
});

test('each button does its one thing', async () => {
  const { page, byId, fire, set } = started();
  const timers = [];
  page.setTimeout = (done, delay) => timers.push([done, delay]);
  set({ currentMeetingId: '7' });
  for (const [id, expected] of [
    ['refresh-devices', [['stopMicPreflight'], ['loadAudioDevices', { refresh: true }]]], ['refresh-history', [['loadMeetingHistory', { scan: true }]]],
  ]) {
    assert.deepEqual([fire(id), byId(id).className], [expected, 'spinning'], id);
    const [done, delay] = timers.pop();
    done();
    await settle();
    assert.deepEqual([byId(id).className, delay], ['', 600], id);
  }
  for (const [id, expected] of [
    ['record-btn', ['handleRecordButtonClick', 'event']], ['discard-recording-btn', ['discardRecording']], ['resume-pending-btn', ['resumePendingTranscriptionsFromBanner']],
    ['delete-meeting', ['deleteMeetingHandler', '7']], ['copy-transcript-btn', ['copyMeetingTranscript', 'event']], ['save-meeting-transcript-btn', ['saveMeetingTranscriptToFile', 'event']],
    ['retry-transcription-btn', ['retryMeetingTranscription', 'event']], ['generate-summary-btn', ['handleSummaryGenerationButtonClick', '7', '#generate-summary-btn']],
    ['regenerate-summary-btn', ['handleSummaryGenerationButtonClick', '7', '#regenerate-summary-btn']], ['copy-summary-btn', ['copyMeetingSummary', 'event']],
    ['save-summary-btn', ['saveMeetingSummaryToFile', 'event']], ['selection-clear', ['clearMeetingSelection', 'event']], ['selection-delete', ['deleteCheckedMeetings', 'event']],
    ['mic-mute-btn', ['toggleRecordingSourceMute', 'mic']], ['desktop-mute-btn', ['toggleRecordingSourceMute', 'desktop']],
  ]) assert.deepEqual(fire(id), [expected], id);
  for (const [id, value, expected] of [
    ['mic-select', 'm1', [['syncDeviceSelectTitle', '#mic-select'], ['saveSettings', { micId: 'm1', micDevice: { id: 'm1', name: '', hostApi: '' } }], ['stopMicPreflight'], ['updateMicPreflightControlsVisibility'], ['syncOnboardingAudioDevices']]],
    ['desktop-select', 'd1', [['syncDeviceSelectTitle', '#desktop-select'], ['saveSettings', { desktopId: 'd1', desktopDevice: { id: 'd1', name: '', hostApi: '' } }]]],
    ['language-select', 'en', [['persistTranscriptionEnginePreferences', { transcriptionLanguage: 'en' }]]],
  ]) {
    byId(id).value = value;
    assert.deepEqual(fire(id, 'change'), expected, id);
  }
});

test('the menu of the record button opens, moves and closes with mouse and keys', () => {
  const { page, document, byId, fire, set } = started();
  const [toggle, menu] = [byId('record-mode-toggle'), byId('record-mode-menu')];
  const items = ['mic-only', 'desktop-only'].map((mode) => {
    const item = document.createElement('button');
    item.setAttribute('role', 'menuitem');
    item.dataset.captureMode = mode;
    menu.append(item);
    return item;
  });
  const back = ['closeRecordModeMenu', { restoreFocus: true }];
  const away = ['closeRecordModeMenu', { restoreFocus: false }];
  menu.hidden = true;
  assert.deepEqual(fire(toggle), [['openRecordModeMenu']]);
  assert.deepEqual(fire(toggle, 'keydown', { key: 'Escape' }), []);
  for (const type of ['pointerdown', 'focusin']) assert.deepEqual(fire(document, type, { target: document.body }), [], type);
  assert.deepEqual(fire(menu, 'keydown', { key: 'Escape' }), []);
  assert.deepEqual(fire(page, 'blur'), [away]);
  menu.hidden = false;
  assert.deepEqual(fire(toggle), [back]);
  assert.deepEqual([fire(toggle, 'keydown', { key: 'Escape' }), fire(toggle, 'keydown', { key: 'a' })], [[back, 'prevented'], []]);
  for (const type of ['pointerdown', 'focusin']) {
    assert.deepEqual([items[0], toggle, document.body].map((target) => fire(document, type, { target })), [[], [], [away]], type);
  }
  assert.deepEqual(fire(menu, 'click', { target: items[1] }), [back, ['startRecording', 'desktop-only']]);
  for (const target of [menu, {}, null]) assert.deepEqual(fire(menu, 'click', { target }), []);
  document.activeElement = items[0];
  assert.deepEqual([fire(menu, 'keydown', { key: 'ArrowDown' }), items.indexOf(document.activeElement)], [['prevented'], 1]);
  assert.deepEqual([fire(menu, 'keydown', { key: 'a' }), items.indexOf(document.activeElement)], [[], 1]);
  assert.deepEqual(fire(menu, 'keydown', { key: 'Escape' }), [back, 'prevented']);
  set({ recordingState: 'recording' });
  assert.deepEqual([fire(toggle), fire(menu, 'click', { target: items[1] })], [[], [back]], 'nothing starts during a recording');
});

test('the tag buttons open one picker, and only a real choice is kept', async () => {
  const { page, document, byId, fire, set, run, calls, absent } = started();
  const pickers = [];
  page.toggleTagPickerPopover = ({ onSelect, ...options }) => { pickers.push(onSelect); calls.push(['picker', `${options.triggerBtn.id} ${options.popoverEl.id}`, options.currentTag, options.rightAlign]); };
  page.findMeetingById = (id) => (id === '7' ? { tag: 'lecture' } : null);
  assert.deepEqual(fire('meeting-tag-btn'), [['picker', 'meeting-tag-btn meeting-tag-popover', null, undefined], 'stopped']);
  await pickers.at(-1)('interview');
  assert.equal(calls.length, 1, 'no meeting is open');
  set({ currentMeetingId: '7' });
  assert.deepEqual(fire('meeting-tag-btn')[0][2], 'lecture');
  await pickers.at(-1)('interview');
  assert.deepEqual(calls.at(-1), ['commitMeetingTagChange', '7', 'interview']);

  set({ selectedRecordingTag: 'lecture' });
  assert.deepEqual(fire('recording-tag-btn'), [['picker', 'recording-tag-btn recording-tag-popover', 'lecture', true], 'stopped']);
  let renders = 0;
  page.renderRecordingTagControl = () => { renders += 1; };
  const tags = () => plain(run('[selectedRecordingTag, activeRecordingTag]'));
  pickers.at(-1)('meeting');
  assert.deepEqual([tags(), renders], [['meeting', null], 1]);
  set({ recordingState: 'recording' });
  pickers.at(-1)('interview');
  assert.deepEqual([tags(), renders], [['interview', 'interview'], 2]);

  const mismatch = byId('summary-tag-mismatch-regenerate');
  assert.deepEqual(fire(mismatch), [['handleSummaryGenerationButtonClick', '7', '#regenerate-summary-btn']]);
  absent.add('regenerate-summary-btn');
  assert.deepEqual(fire(mismatch), [['handleSummaryGenerationButtonClick', '7', '#summary-tag-mismatch-regenerate']]);
  mismatch.disabled = true;
  assert.deepEqual(fire(mismatch), []);
  mismatch.disabled = false;
  set({ summaryGenerationMeetingId: '9' });
  assert.deepEqual(fire(mismatch), []);

  byId('record-mode-menu').hidden = true;
  const outside = { target: document.body, relatedTarget: document.body };
  const events = [[document, 'pointerdown'], [page, 'resize'], [page, 'scroll'], [document, 'focusout']];
  assert.deepEqual(events.map(([target, type]) => fire(target, type, outside)), [[], [['closeActiveTagPopover']], [], []], 'no picker is open');
  const [triggerBtn, popoverEl] = [byId('meeting-tag-btn'), byId('meeting-tag-popover')];
  set({ activeOpenTagPopover: { triggerBtn, popoverEl } });
  const closed = [['closeActiveTagPopover']];
  assert.deepEqual(events.map(([target, type]) => fire(target, type, outside)), [[['closeActiveTagPopover', { restoreFocus: false }]], closed, closed, closed]);
  const inside = (element) => events.map(([target, type]) => fire(target, type, { target: element, relatedTarget: element }));
  assert.deepEqual([inside(popoverEl), inside(triggerBtn)], [[[], closed, [], []], [[], closed, closed, []]]);
  assert.deepEqual(fire(document, 'focusout', { relatedTarget: null }), []);
});

test('the History search waits for a pause, and an empty search shows the list at once', () => {
  const { page, byId, fire, run, calls } = started();
  const timers = [];
  page.setTimeout = (done, delay) => timers.push([done, delay]);
  page.clearTimeout = (id) => { calls.push(['clear', id]); };
  const type = (value) => { byId('meeting-search').value = value; return fire('meeting-search', 'input'); };
  const state = () => plain(run('[meetingSearchQuery, meetingSearchQueryNormalized, meetingSearchResults, meetingSearchDebounceTimer, meetingSearchEpoch]'));
  assert.deepEqual([type(' plan '), state()], [[], [' plan ', '', null, 1, 0]]);
  assert.deepEqual([type('plans'), state()[3], timers.map(([, delay]) => delay)], [[['clear', 1]], 2, [180, 180]]);
  calls.length = 0;
  timers[1][0]();
  assert.deepEqual([calls, state()[3]], [[['runHistorySearch', 'plans']], null]);
  type('plan');
  run('meetingSearchQueryNormalized = "plan"; meetingSearchResults = [];');
  assert.deepEqual([type('  '), state()], [[['clear', 3], ['renderMeetingList']], ['  ', '', null, null, 1]]);
});

test('messages about the recorder reach the log and the status line', () => {
  const { page, byId, send, set, run } = started();
  const status = byId('status-text');
  const label = page.document.createElement('span');
  label.className = 'button-text';
  assert.deepEqual([send('onRecordingProgress', 'Mixing…'), status.textContent], [[['addLog', 'Mixing…']], '']);
  set({ recordingState: 'stopping' });
  send('onRecordingProgress', { message: 'Saving audio' });
  assert.deepEqual([status.textContent, run('lastStopProgressMessage')], ['Saving audio', 'Saving audio'], 'also without a label in the button');
  byId('record-btn').append(label);
  assert.deepEqual([send('onRecordingProgress', { message: 'Mixing…' }), status.textContent, label.textContent], [[['addLog', 'Mixing…']], 'Mixing…', 'Mixing…']);
  for (const payload of [null, '', {}]) assert.deepEqual(send('onRecordingProgress', payload), []);
  assert.deepEqual([send('onRecordingInitProgress', { stage: 'started', message: 'x' }), status.textContent], [[], 'Mixing…']);
  for (const [state, shown] of [['starting', 'Opening…'], ['countdown', 'Opening…'], ['cancelling', 'Discarding…'], ['recording', 'Discarding…']]) {
    set({ recordingState: state });
    status.textContent = 'Discarding…';
    assert.deepEqual([send('onRecordingInitProgress', { stage: 'mic', message: 'Opening…' }), status.textContent], [[['addLog', 'Opening…']], shown], state);
  }
  set({ recordingState: 'stopping' });
  assert.deepEqual(send('onTranscriptionProgress', 'Line'), [['addLog', 'Line']]);
  set({ transcriptionQueueState: { activeMeetingId: '7', jobs: [] } });
  assert.deepEqual(send('onTranscriptionProgress', 'Line'), [['addLog', '[7] Line']]);
  assert.deepEqual([{ message: 'Step' }, {}, null].map((payload) => send('onDiarizationProgress', payload)), [[['addLog', 'Step']], [], []]);
});

test('a quit locks the controls until it is cancelled, and a recording that it saved is announced', async () => {
  const { page, byId, send, set, run, calls } = started();
  const controls = [['updateButtonUI'], ['updateControlsState'], ['syncSourceMuteControlsUI']];
  const status = byId('status-text');
  const closed = [];
  set({ closeSummaryLanguageConfirmation: (value) => closed.push(value) });
  for (const [state, payload, message, shown] of [['idle', 'Closing…', 'Closing…', 'Closing…'], ['stopping', { message: 'Saving…' }, 'Saving…', 'Saving…'], ['recording', 'Wait', 'Wait', ''], ['idle', {}, null, ''], ['idle', null, null, '']]) {
    status.textContent = '';
    set({ recordingState: state, rendererQuitCommitted: false });
    assert.deepEqual([send('onAppQuitProgress', payload), status.textContent, run('rendererQuitCommitted')], [[...controls, ...(message ? [['addLog', message]] : [])], shown, true], state);
  }
  assert.deepEqual(closed, [null, null, null, null, null]);
  assert.deepEqual([send('onAppQuitProgress', { code: 'QUIT_CANCELLED', message: 'x' }), run('rendererQuitCommitted'), closed.length], [controls, false, 5]);
  set({ closeSummaryLanguageConfirmation: null });
  assert.doesNotThrow(() => send('onAppQuitProgress', 'x'));

  // What the user gets: the controls at once, and "saved" only when History has answered.
  const line = () => page.ensureRecordCardLines().result;
  const released = (text) => [['addLog', text, 'warning'], ['stopTimer'], ['visualizer stop'], ['loadMeetingHistory', { scan: true }], ['setRecordingState', 'idle']];
  const saved = { audioPath: '/r/a.opus', duration: 65, message: 'Saved.' };
  let answer;
  page.loadMeetingHistory = (options) => { calls.push(['loadMeetingHistory', plain(options)]); return new Promise((resolve) => { answer = resolve; }); };
  assert.deepEqual(send('onRecordingSavedDuringQuit', saved), released('Saved.'));
  await settle();
  assert.equal(line().childNodes.length, 0, 'History has not answered yet');
  set({ meetings: [{ id: '7', audioPath: '/r/a.opus' }] });
  answer({});
  await settle();
  assert.equal(line().querySelector('time').textContent, '01:05');
  assert.match(line().querySelector('.record-result-text').textContent, /^Recording saved · /);
  assert.deepEqual(line().querySelectorAll('button').map((button) => button.textContent), ['Open in History', '×']);

  // Main sends this only after its own save, so the words hold also when History cannot be read. There is nothing to open then.
  page.loadMeetingHistory = async () => { throw new Error('x'); };
  set({ audioVisualizer: null, meetings: [] });
  for (const payload of [null, {}]) {
    page.clearRecordingOutcome();
    assert.deepEqual(send('onRecordingSavedDuringQuit', payload)[0], ['addLog', 'Recording saved during quit attempt. Open History to continue.', 'warning']);
    await settle();
    assert.equal(line().querySelector('.record-result-text').textContent, 'Recording saved');
    assert.deepEqual(line().querySelectorAll('button').map((button) => button.textContent), ['×']);
  }
  assert.deepEqual(calls.filter(([name]) => name === 'setTranscriptMessage'), [], 'the outcome is told once, by the line');
});

test('a queue event refreshes History once for each job that has just ended', async () => {
  const { page, send, set, calls } = started();
  let accepted = true;
  page.applyTranscriptionQueueState = () => accepted;
  set({ currentMeetingId: '7' });
  const job = (meetingId, status) => ({ meetingId, status });
  const queue = (...jobs) => send('onTranscriptionQueueState', { jobs });
  const cache = (id) => ['invalidateMeetingDetailCache', id];
  const reload = ['loadMeetingHistory', { fromQueueEvent: true }];
  assert.deepEqual(queue(job('7', 'active'), job(8, 'queued'), null, job('', 'ready')), [cache('7'), cache('8')]);
  assert.deepEqual(queue(job('7', 'ready'), job(8, 'ready')), [cache('7'), ['showCompletionToast', job('7', 'ready')], ['refreshMeetingDetails', '7'], cache('8'), ['showCompletionToast', job(8, 'ready')], ['prefetchReadyMeetingDetails', '8'], reload]);
  assert.deepEqual(queue(job('7', 'ready'), job(8, 'ready')), [], 'the same rows again');
  assert.deepEqual(queue(job('7', 'failed'), job(8, 'cancelled')), [cache('7'), ['refreshMeetingDetails', '7'], cache('8'), reload]);
  assert.deepEqual(queue(job(8, 'cancelled')), []);
  assert.deepEqual(queue(job('7', 'failed'), job(8, 'cancelled')), [cache('7'), ['refreshMeetingDetails', '7'], reload], 'a row that was gone counts again');
  queue(job(8, 'active'));
  assert.deepEqual(queue(job(8, 'cancelled')), [cache('8'), reload], 'a second run of the same recording');
  for (const payload of [null, {}, { jobs: 'x' }]) assert.deepEqual(send('onTranscriptionQueueState', payload), []);
  accepted = false;
  assert.deepEqual(queue(job('9', 'ready')), []);
  accepted = true;
  page.loadMeetingHistory = async () => { throw new Error('x'); };
  assert.equal(queue(job('9', 'ready')).length, 3);
  await settle();
  assert.equal(calls.length, 3);
});

test('an error of a summary is kept only for the attempt that is running', () => {
  const { send, set, run } = started();
  const failure = { phase: 'error', errorCode: 'A', message: 'x' };
  const kept = (payload, running) => {
    set({ lastSummaryErrorEvent: null, summaryGenerationMeetingId: running });
    assert.deepEqual(send('onSummaryProgress', payload), []);
    return plain(run('lastSummaryErrorEvent'));
  };
  assert.deepEqual(kept(failure, '7'), { meetingId: null, errorCode: 'A', errorDetails: null });
  assert.deepEqual(kept({ ...failure, meetingId: 7, errorDetails: { n: 1 } }, '7'), { meetingId: 7, errorCode: 'A', errorDetails: { n: 1 } });
  assert.deepEqual([kept({ ...failure, meetingId: '8' }, '7'), kept(failure, null)], [null, null]);
  assert.deepEqual([{ phase: 'error', message: 'Odd' }, { phase: 'draft', errorCode: 'A', message: 'Step' }, {}, null].map((payload) => send('onSummaryProgress', payload)), [[['addLog', 'Odd']], [['addLog', 'Step']], [], []]);
  assert.equal(run('lastSummaryErrorEvent'), null);
});

test('levels, mutes, warnings and failures count only for the session that records', () => {
  const page = started();
  const { byId, send, set, run } = page;
  const recording = (recordingState, activeRecordingSessionId = 's1') => set({ recordingState, activeRecordingSessionId });
  const status = byId('status-text');
  const old = { sessionId: 's0', message: 'Old', mutedSources: {} };
  recording('recording');
  assert.deepEqual(['onAudioLevels', 'onRecordingMuteStateChanged', 'onRecordingWarning', 'onRecordingFailed'].map((name) => send(name, old)), [[], [], [], []], 'an older session');
  assert.deepEqual([send('onAudioLevels', { sessionId: 's1', mic: 1 }), send('onAudioLevels', { mic: 2 })], [[['levels', { sessionId: 's1', mic: 1 }]], [['levels', { mic: 2 }]]]);
  recording('recording', null);
  assert.equal(send('onAudioLevels', { sessionId: 's0' }).length, 1, 'the session is not known yet');
  recording('countdown');
  assert.deepEqual(send('onAudioLevels', { mic: 1 }), []);

  const muted = { mic: true, desktop: false };
  for (const state of ['recording', 'countdown']) {
    recording(state);
    assert.deepEqual(send('onRecordingMuteStateChanged', { sessionId: 's1', mutedSources: muted }), [['applyAuthoritativeMuteState', muted, {}]]);
  }
  assert.deepEqual(send('onRecordingMuteStateChanged', { mutedSources: muted, desktopDegraded: false }), [['applyAuthoritativeMuteState', muted, { desktopDegraded: false }]]);
  assert.equal(send('onRecordingMuteStateChanged', null).length, 1);
  recording('idle');
  assert.deepEqual(send('onRecordingMuteStateChanged', { mutedSources: muted }), []);

  const warn = (state, warning) => {
    recording(state);
    status.textContent = '';
    byId('status-indicator').style.backgroundColor = '';
    set({ activeDesktopDegraded: false, activeRecordingMutedSources: { mic: true, desktop: true }, pausedWarningShown: false });
    const calls = send('onRecordingWarning', { message: 'Careful', ...warning });
    return [calls, status.textContent, byId('status-indicator').style.backgroundColor, ...plain(run('[activeDesktopDegraded, activeRecordingMutedSources.desktop]'))];
  };
  const logged = ['addLog', '⚠️ Careful', 'warning'];
  assert.deepEqual(warn('recording', { sessionId: 's1' }), [[logged], '', '', false, true]);
  assert.deepEqual(warn('countdown', { level: 'error', help: 'Do this.' }), [[['addLog', '⚠️ Careful', 'error'], ['addLog', 'Do this.', 'warning']], '', '', false, true]);
  assert.equal(warn('initializing', {})[1], 'Careful');
  assert.deepEqual(warn('recording', { type: 'heartbeat_lost' }), [[logged], 'Warning: Recording may be paused', '#f59e0b', false, true]);
  for (const state of ['recording', 'countdown']) assert.deepEqual(warn(state, { code: 'DESKTOP_SPOOL_FAILED' }), [[logged, ['syncSourceMuteControlsUI']], state === 'countdown' ? 'Desktop audio is no longer recorded.' : '', '', true, false]);
  assert.deepEqual([warn('stopping', { code: 'DESKTOP_SPOOL_FAILED' }), warn('recording', { code: 'OTHER' })], [[[logged], '', '', false, true], [[logged], '', '', false, true]]);

  const failed = [['stopTimer'], ['visualizer stop'], ['addLog', 'Recording failed. Gone', 'error'], ['setRecordingState', 'idle']];
  recording('recording');
  assert.deepEqual(send('onRecordingFailed', { sessionId: 's1', message: 'Gone' }), failed);
  assert.deepEqual(send('onRecordingFailed', { message: 'Gone', help: 'Do this.' }), [['addLog', 'Do this.', 'warning'], ...failed]);
  set({ audioVisualizer: null });
  assert.equal(send('onRecordingFailed', { message: 'Gone' }).length, 3);
  recording('recording');
  assert.deepEqual(send('onAudioLevels', { mic: 1 }), []);
  for (const state of ['stopping', 'cancelling']) {
    recording(state);
    assert.deepEqual(send('onRecordingFailed', { message: 'Gone' }), [], state);
  }
});

test('the recovery listener asks main again on a change, is added once and ends with the page', async () => {
  const asked = [];
  let changed;
  let stopped = 0;
  const { page } = loadRendererPage({ electronAPI: {
    getRecordingRecoveryState: async () => { asked.push('query'); return { status: 'idle' }; },
    onRecordingRecoveryStateChanged: (handler) => {
      assert.equal(changed, undefined, 'added once');
      changed = handler;
      return () => { stopped += 1; };
    },
  } });
  page.setupRecordingRecoveryUi();
  page.setupRecordingRecoveryUi();
  changed({ status: 'available' });
  await settle();
  assert.deepEqual(asked, ['query']);
  assert.equal(stopped, 0);
  page.runCleanup();
  page.runCleanup();
  assert.equal(stopped, 1);
});
