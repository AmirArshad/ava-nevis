'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');
const { parseTranscriptMarkdownSegments } = require('../../src/renderer/history-detail-helpers');
const { resolveLoadedList } = require('../../src/renderer/meeting-helpers');

const appSource = readAppSource();

test('only the latest History refresh can update History and Activity', async (t) => {
  for (const outcome of ['success', 'error']) {
    await t.test(`older request settles with ${outcome}`, async () => {
      const requests = [];
      const historyRenders = [];
      const activityRenders = [];
      let completeScan;
      const context = vm.createContext({
        window: { electronAPI: {
          listMeetings: () => new Promise((resolve, reject) => { requests.push({ resolve, reject }); }),
          scanRecordings: () => new Promise((resolve) => { completeScan = resolve; }),
        } },
        document: { getElementById: () => null },
        console: { error: () => assert.fail('Superseded error was logged') },
        meetings: [],
        meetingHistoryRequestEpoch: 0,
        meetingListChanges: 0,
        resolveLoadedList,
        dropUnlistedChecks() {},
        meetingSearchQueryNormalized: '',
        currentMeetingId: null,
        meetingList: {},
        addLog() {},
        setPlaceholder: () => assert.fail('Superseded error replaced History'),
        renderMeetingList: () => historyRenders.push(context.meetings),
        renderActivityList: () => activityRenders.push(context.meetings),
      });
      vm.runInContext(extractTopLevelFunctionSource(appSource, 'loadMeetingHistory'), context);

      const older = context.loadMeetingHistory();
      const newer = context.loadMeetingHistory();
      const current = [{ id: 'kept', transcriptionStatus: 'completed' }];
      requests[1].resolve(current);
      await newer;

      if (outcome === 'success') {
        requests[0].resolve([{ id: 'removed' }, { id: 'kept', transcriptionStatus: 'pending' }]);
      } else {
        requests[0].reject(new Error('Older list failed'));
      }
      await older;
      assert.equal(context.meetings, current);
      assert.deepEqual(historyRenders, [current]);
      assert.deepEqual(activityRenders, [current]);

      if (outcome === 'success') {
        const scanningRefresh = context.loadMeetingHistory({ scan: true });
        const refreshDuringScan = context.loadMeetingHistory();
        requests[2].resolve(current);
        await refreshDuringScan;
        completeScan({ added: 1 });
        await new Promise((resolve) => setImmediate(resolve));
        const afterScan = [...current, { id: 'recovered' }];
        requests[3].resolve(afterScan);
        await scanningRefresh;
        assert.equal(context.meetings, afterScan);
      }
    });
  }
});

test('L8: caption re-transcribe and the names of Prepare summary clear in-flight queue history refresh before reloading', async () => {
  let clearedCount = 0;
  const requests = [];
  const context = vm.createContext({
    window: {
      electronAPI: {
        listMeetings: () => new Promise((resolve) => { requests.push(resolve); }),
        retryTranscription: async () => ({ meeting: { id: 'm1', title: 'Updated' } }),
      },
    },
    document: { getElementById: () => null },
    console,
    meetings: [],
    meetingHistoryRequestEpoch: 0,
    meetingListChanges: 0,
    resolveLoadedList,
    dropUnlistedChecks() {},
    meetingSearchQueryNormalized: '',
    currentMeetingId: null,
    meetingList: {},
    inFlightQueueHistoryRefreshPromise: null,
    activeTranscriptExportContext: null,
    captionRetranscriptionIds: new Set(),
    retriesAwaitingAnswer: new Set(),
    offersRetryModel: () => false,
    renderTranscriptExportRetranscribeState() {},
    addLog() {},
    setPlaceholder() {},
    renderMeetingList() {},
    renderActivityList() {},
    syncMeetingInList() {},
    buildOrdinaryRetryOptions: (id) => ({ meetingId: id }),
    findMeetingById: () => null,
    describeRetryRun: () => '…',
    fetchMeetingDetailsCoalesced: async () => null,
    clearInFlightQueueHistoryRefresh() {
      clearedCount += 1;
      context.inFlightQueueHistoryRefreshPromise = null;
    },
  });
  vm.runInContext(extractTopLevelFunctionSource(appSource, 'loadMeetingHistory'), context);
  vm.runInContext(extractTopLevelFunctionSource(appSource, 'retryTranscriptionAskingFirst'), context);
  vm.runInContext(extractTopLevelFunctionSource(appSource, 'retranscribeMeetingForCaptions'), context);

  // Start an in-flight queue-triggered refresh.
  const queueRefresh = context.loadMeetingHistory({ fromQueueEvent: true });
  assert.equal(requests.length, 1);
  assert.ok(context.inFlightQueueHistoryRefreshPromise);

  // Caption re-transcribe must clear the pre-mutation in-flight queue refresh and start a fresh listMeetings() call.
  const retranscribePromise = context.retranscribeMeetingForCaptions('m1');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(clearedCount, 1);
  assert.equal(requests.length, 2, 'post-mutation loadMeetingHistory must not join pre-mutation queue refresh');

  requests[1]([{ id: 'm1', title: 'Fresh after retranscribe' }]);
  requests[0]([{ id: 'm1', title: 'Stale queue snapshot' }]);
  await Promise.all([queueRefresh, retranscribePromise]);
  assert.equal(context.meetings[0].title, 'Fresh after retranscribe');

  const modalEditIdx = appSource.indexOf('updates.speakerNames = speakerNames;');
  assert.ok(modalEditIdx > 0);
  const modalBlock = appSource.slice(modalEditIdx, modalEditIdx + 650);
  assert.ok(modalBlock.includes('clearInFlightQueueHistoryRefresh()'), 'Prepare Summary speaker-name edit must clear in-flight queue refresh');
});

const NAMED = {
  id: '1', title: 'A', transcriptionStatus: 'completed', transcriptionResult: { attemptId: 'attempt-1' },
  transcript: '**[00:00 - 00:02]** **Speaker 1:**\nHi.\n',
};
const withName = { ...NAMED, ai: { diarization: { status: 'completed', speakerNames: { 'Speaker 1': 'Mina' } } } };
const FRESH = { id: '5', title: 'New', audioPath: '/r/new.opus', transcriptionStatus: 'pending' };

/** Each change with what it leaves in the library, and what the page must then show of recording 1 and of the list. */
const CHANGES_OF_THE_LIST = [
  ['a tag', [{ ...NAMED, tag: 'lecture' }], (page) => page.commitMeetingTagChange('1', 'lecture')],
  ['a speaker name', [withName], async (page, run) => {
    page.renderHistorySpeakers(NAMED, parseTranscriptMarkdownSegments(NAMED.transcript));
    const field = run('historySpeakers').fields.get('Speaker 1');
    field.value = 'Mina';
    field.fire('keydown', { key: 'Enter' });
    await run('historySpeakers').flushPendingSaves();
  }],
  ['a restore', [FRESH, NAMED], (page) => page.restoreFromRecentlyDeleted({ token: 't5', title: 'New' }, page.document.createElement('button'))],
  ['an import', [FRESH, NAMED], async (page, run, byId) => {
    page.setupAudioImport();
    byId('import-audio-button').fire('click');
    await settle();
    byId('import-audio-form').fire('submit');
    await settle();
  }],
  ['a stop', [FRESH, NAMED], (page) => page.transcribeAudio()],
];

test('a list that was asked for before a change does not take the change back when it comes after it', async () => {
  for (const [name, after, change] of CHANGES_OF_THE_LIST) {
    const older = [];
    let library = null;
    const answer = async () => after[0];
    const { page, set, run, byId, document } = loadRendererPage({
      globals: { crypto: globalThis.crypto, TextEncoder },
      electronAPI: {
        // The first answer is late. Every later one is what the library holds then.
        listMeetings: () => (older.length ? Promise.resolve(library) : new Promise((resolve) => { older.push(resolve); })),
        updateMeeting: answer,
        restoreRecentlyDeleted: async () => ({ success: true, token: 't5', meetingId: '5', title: 'New' }),
        listRecentlyDeleted: async () => ({ success: true, entries: [], unreadable: [] }),
        selectImportAudio: async () => ({ success: true, name: 'talk.mp3' }),
        startImportAudio: async () => ({ success: true, meeting: FRESH }),
        finalizeRecordingTranscription: async () => ({ success: true, enqueued: true, meeting: FRESH }),
      },
    });
    for (const part of ['button-icon', 'button-text']) byId('record-btn').append(Object.assign(document.createElement('span'), { className: part }));
    set({
      meetings: [{ ...NAMED }], currentMeetingId: '1', parakeetEngineStatus: { status: 'ready' }, currentAudioFile: '/r/new.opus',
      transcriptionEnginePreferences: { activeEngine: 'parakeet', transcriptionLanguage: 'auto' }, activeRecordingTranscriptionSelection: { engine: 'parakeet', language: 'auto' },
    });
    const refresh = page.loadMeetingHistory({ fromQueueEvent: true });
    await settle();
    assert.equal(older.length, 1, name);
    library = after;
    await change(page, run, byId);
    older[0]([{ ...NAMED }]);
    await refresh;
    await settle();
    const shown = plain(run('meetings')).map(({ id, tag, ai }) => [id, tag, ai?.diarization?.speakerNames]);
    assert.deepEqual(shown, plain(after).map(({ id, tag, ai }) => [id, tag, ai?.diarization?.speakerNames]), name);
  }
});

/** History with rows on the page. `focus(id, control)` puts the keyboard focus on a control of a row. */
function historyRows(meetings, values = {}) {
  const loaded = loadRendererPage();
  const list = loaded.byId('meeting-list');
  const render = (next = meetings) => { loaded.set({ meetings: next.map((meeting) => ({ ...meeting })) }); loaded.page.renderMeetingList(); };
  const row = (id) => list.querySelector(`.meeting-item[data-id="${id}"]`);
  loaded.set(values);
  render();
  return {
    ...loaded, list, render, row,
    focus: (id, control) => row(id).querySelector(control).focus(),
    focused: () => {
      const active = loaded.document.activeElement;
      return [active.closest('.meeting-item')?.dataset.id ?? null, active.className.replace(/^recording-row-(?:open|icon) /, '') || active.id];
    },
  };
}
const recording = (id, more = {}) => ({ id, title: `Recording ${id}`, date: new Date().toISOString(), duration: '04:10', transcriptionStatus: 'completed', ...more });
const ABC = ['a', 'b', 'c'].map((id) => recording(id));

const shows = (row) => row.querySelectorAll('.recording-row-day').concat(row.querySelectorAll('.recording-row-state')).map((part) => part.textContent);

test('a row says its title, state, day, time and length in words, and its buttons name the recording', () => {
  const name = (meeting) => historyRows([meeting]).row('a').querySelector('.meeting-info').getAttribute('aria-label').replace(/\d\d:\d\d/, 'HH:MM');
  assert.equal(name(recording('a', { title: 'Budget review' })), 'Budget review, Today HH:MM, 4 minutes 10 seconds');
  assert.equal(name(recording('a', { duration: '62:03', transcriptionStatus: 'failed' })), 'Recording a, Couldn’t transcribe, Today HH:MM, 1 hour 2 minutes 3 seconds');
  assert.equal(
    name(recording('a', { transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' })),
    'Recording a, Audio only, Today HH:MM, 4 minutes 10 seconds',
  );
  const { row } = historyRows([recording('a', { title: 'Budget review', duration: '62:03' })]);
  assert.equal(row('a').querySelector('.delete-btn-list').getAttribute('aria-label'), 'Delete "Budget review"');
  assert.equal(row('a').querySelector('.recording-row-rename').getAttribute('aria-label'), 'Rename "Budget review"');
  assert.deepEqual(shows(row('a')), ['Today', '1 h 02']);
});

test('a row leaves out a length that is not known', () => {
  for (const duration of ['0:00', '', undefined]) {
    const row = historyRows([recording('a', { duration })]).row('a');
    assert.match(row.querySelector('.meeting-info').getAttribute('aria-label'), /^Recording a, Today \d\d:\d\d$/);
    assert.deepEqual(shows(row), ['Today']);
  }
});

test('a step of the queue changes the row of its recording in History, and leaves the others as they are', () => {
  const { page, row, set, focus, focused } = historyRows(ABC);
  const before = ['a', 'b', 'c'].map(row);
  focus('b', '.meeting-info');
  set({ transcriptionQueueState: { seq: 2, jobs: [{ meetingId: 'b', status: 'active', phase: 'transcribing', percent: 42 }] } });
  page.refreshMeetingRows(['b']);
  assert.deepEqual([row('a') === before[0], row('b') === before[1], row('c') === before[2]], [true, false, true]);
  assert.deepEqual(shows(row('b')), ['Transcribing 42%']);
  assert.equal(row('b').querySelector('.meeting-row-action').textContent, 'Cancel');
  assert.equal(row('b').querySelector('.delete-btn-list'), null, 'only Cancel while it runs');
  assert.deepEqual(focused(), ['b', 'meeting-info']);
});

test('only the row of the open recording is marked as the current one', () => {
  const { row, page } = historyRows(ABC, { currentMeetingId: 'b' });
  const current = () => ['a', 'b', 'c'].filter((id) => row(id).querySelector('.meeting-info').getAttribute('aria-current') === 'true');
  assert.deepEqual([current(), row('b').classList.contains('selected')], [['b'], true]);
  page.markOpenMeetingRow(row('b'), false);
  page.markOpenMeetingRow(row('c'), true);
  assert.deepEqual([current(), row('b').classList.contains('selected')], [['c'], false]);
});

test('the focus stays on the same control of the same recording when the list is drawn again', () => {
  for (const control of ['.meeting-info', '.meeting-checkbox', '.delete-btn-list']) {
    const { focus, focused, render, row, document } = historyRows(ABC);
    focus('b', control);
    render([recording('new'), ...ABC]);
    assert.deepEqual(focused(), ['b', control.slice(1)]);
    assert.ok(document.activeElement === row('b').querySelector(control), 'the control that is on the page now');
    assert.equal(document.activeElement.focusOptions.preventScroll, true);
  }
});

test('a jump button that is gone hands the focus to its own row', () => {
  const { focus, focused, render, set, page } = historyRows(ABC);
  set({ meetingSearchQueryNormalized: 'budget', meetingSearchResults: [{ meetingId: 'b', bestPassage: { startSec: 5, excerpt: 'budget' } }] });
  page.renderMeetingList();
  focus('b', '.meeting-item-jump-pill');
  set({ meetingSearchQueryNormalized: '', meetingSearchResults: null });
  render();
  assert.deepEqual(focused(), ['b', 'meeting-info']);
});

test('when the recording is gone, the focus goes to the next one and never to its delete button', () => {
  const next = historyRows(ABC);
  next.focus('b', '.delete-btn-list');
  next.render([ABC[0], ABC[2]]);
  assert.deepEqual(next.focused(), ['c', 'meeting-info']);
  next.focus('c', '.delete-btn-list');
  next.render([ABC[0]]);
  assert.deepEqual(next.focused(), ['a', 'meeting-info'], 'the last one falls back to the one before');
  next.render([]);
  assert.equal(next.document.activeElement.textContent, 'Import audio or video');
});

test('drawing the list again never takes the focus from somewhere else', () => {
  const { document, byId, render } = historyRows(ABC);
  for (const element of [byId('meeting-search'), byId('some-dialog-button'), document.body]) {
    document.activeElement = element;
    render([ABC[0]]);
    render(ABC);
    assert.ok(document.activeElement === element);
  }
});

test('the next refresh closes the error of the last one, which is no longer true', async () => {
  let fails = true;
  const { page, byId } = loadRendererPage({
    electronAPI: { scanRecordings: async () => ({ added: 0 }), listMeetings: async () => { if (fails) throw new Error('EPERM'); return []; } },
    globals: { setTimeout: (run, ms) => { if (ms === 600) run(); return 0; } },
  });
  await page.refreshHistoryFromButton();
  assert.equal(byId('app-toast').textContent, 'Could not load recordings. Refresh to try again.');
  fails = false;
  await page.refreshHistoryFromButton();
  assert.equal(byId('app-toast').textContent, '');
});
