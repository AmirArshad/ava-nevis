'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');
const { loadRendererPage } = require('./renderer-page-helpers');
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

test('L8: caption re-transcribe and speaker-name edits clear in-flight queue history refresh before reloading', async () => {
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
    meetingSearchQueryNormalized: '',
    currentMeetingId: null,
    meetingList: {},
    inFlightQueueHistoryRefreshPromise: null,
    activeTranscriptExportContext: null,
    captionRetranscriptionIds: new Set(),
    retriesAwaitingAnswer: new Set(),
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

  // Verify speaker-name edit paths in app.js also call clearInFlightQueueHistoryRefresh().
  const speakerEditIdx = appSource.indexOf('speakerNames: { [speaker]: name }');
  assert.ok(speakerEditIdx > 0);
  const inlineBlock = appSource.slice(speakerEditIdx, speakerEditIdx + 450);
  assert.ok(inlineBlock.includes('clearInFlightQueueHistoryRefresh()'), 'inline speaker-name edit must clear in-flight queue refresh');

  const modalEditIdx = appSource.indexOf('updates.speakerNames = speakerNames;');
  assert.ok(modalEditIdx > 0);
  const modalBlock = appSource.slice(modalEditIdx, modalEditIdx + 650);
  assert.ok(modalBlock.includes('clearInFlightQueueHistoryRefresh()'), 'Prepare Summary speaker-name edit must clear in-flight queue refresh');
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
      return [active.closest('.meeting-item')?.dataset.id ?? null, active.className || active.id];
    },
  };
}
const recording = (id, more = {}) => ({ id, title: `Recording ${id}`, date: new Date().toISOString(), duration: '04:10', transcriptionStatus: 'completed', ...more });
const ABC = ['a', 'b', 'c'].map((id) => recording(id));

test('a row says its title, date, length and state, and its delete button names the recording', () => {
  const name = (meeting) => historyRows([meeting]).row('a').querySelector('.meeting-info').getAttribute('aria-label');
  assert.equal(name(recording('a', { title: 'Budget review' })), 'Budget review, just now, 04:10');
  assert.equal(name(recording('a', { duration: '62:03', transcriptionStatus: 'failed' })), 'Recording a, just now, 1:02:03, Transcription failed');
  assert.equal(
    name(recording('a', { transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' })),
    'Recording a, just now, 04:10, Audio only',
  );
  const { row } = historyRows([recording('a', { title: 'Budget review', duration: '62:03' })]);
  assert.equal(row('a').querySelector('.delete-btn-list').getAttribute('aria-label'), 'Delete "Budget review"');
  assert.equal(row('a').querySelector('.meeting-item-duration').textContent, '1:02:03');
});

test('a row leaves out a length that is not known', () => {
  for (const duration of ['0:00', '', undefined]) {
    const row = historyRows([recording('a', { duration, transcriptionStatus: 'failed' })]).row('a');
    assert.equal(row.querySelector('.meeting-info').getAttribute('aria-label'), 'Recording a, just now, Transcription failed');
    assert.deepEqual(row.querySelector('.meeting-meta-row').children.map((part) => part.textContent), ['just now', 'Transcription failed']);
  }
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
