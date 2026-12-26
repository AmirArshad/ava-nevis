'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');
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
