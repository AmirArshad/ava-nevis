'use strict';

/** Which of several new recordings opens by itself on Home, when the list and the texts are read at different speed. */

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadRendererPage, settle } = require('./renderer-page-helpers');

/** An empty Home with the recordings that were just imported. Every answer of main waits until the test gives it. */
function openHome(ids) {
  const reads = {};
  const lists = [];
  let publish;
  const library = new Set(ids);
  const loaded = loadRendererPage({ electronAPI: {
    onTranscriptionProgress() {},
    onTranscriptionQueueState: (listener) => { publish = listener; },
    listMeetings: () => new Promise((resolve) => { lists.push(() => resolve([...library].map((id) => ({ id, title: id })))); }),
    getMeeting: (id) => new Promise((resolve, reject) => { reads[id] = { resolve, reject }; }),
  } });
  const { page, run, set } = loaded;
  for (const name of ['renderMeetingList', 'renderActivityList', 'announceJobOutcome', 'showCompletionToast', 'prefetchReadyMeetingDetails']) page[name] = () => {};
  const free = { home: true };
  page.isPlaceOnHomeFree = () => run('currentMeetingId') === null && free.home;
  page.activateHistoryDetailTab = () => {};
  set({ 'recordingView.panes': { record: {} } });
  const opened = [];
  page.selectMeeting = async (id) => { run('meetingSelectionRequestEpoch += 1'); set({ currentMeetingId: id }); opened.push(id); };
  for (const id of ids) run('recordingView.fresh').add(id);
  page.setupQueueEvents();
  let seq = 0;
  const done = [];
  return {
    opened, free, run, set, library,
    ready(...more) {
      done.push(...more);
      seq += 1;
      publish({ seq, jobs: done.map((meetingId) => ({ meetingId, title: meetingId, status: 'ready' })) });
    },
    async list(n) { lists[n](); await settle(); },
    async read(id) { reads[id].resolve({ id, title: id }); await settle(); },
    async failRead(id) { reads[id].reject(new Error('locked')); await settle(); },
    isRead: (id) => Boolean(reads[id]),
  };
}

test('the first import that is ready opens, also when a later one is read faster', async () => {
  const home = openHome(['a', 'b']);
  home.ready('a');
  await home.list(0);
  home.ready('b');
  await home.list(1);
  if (home.isRead('b')) await home.read('b');
  assert.deepEqual(home.opened, []);
  await home.read('a');
  assert.deepEqual(home.opened, ['a']);
});

test('the first import opens also when the list for the later one is there before its own', async () => {
  const home = openHome(['a', 'b']);
  home.ready('a');
  home.ready('b');
  await home.list(1);
  if (home.isRead('b')) await home.read('b');
  await home.list(0);
  await home.read('a');
  assert.deepEqual(home.opened, ['a']);
});

test('of two that are ready in one message the first opens', async () => {
  const home = openHome(['a', 'b']);
  home.ready('a', 'b');
  await home.list(0);
  if (home.isRead('b')) await home.read('b');
  await home.read('a');
  assert.deepEqual(home.opened, ['a']);
});

test('the next one opens when the first was deleted or cannot be read', async () => {
  for (const lose of [
    async (home) => { home.set({ meetings: [{ id: 'b', title: 'b' }] }); await home.read('a'); },
    async (home) => home.failRead('a'),
  ]) {
    const home = openHome(['a', 'b']);
    home.ready('a');
    await home.list(0);
    home.ready('b');
    await home.list(1);
    await lose(home);
    await home.read('b');
    assert.deepEqual(home.opened, ['b']);
  }
});

test('a later one that waited never opens over what the person or a capture did meanwhile', async () => {
  for (const act of [
    (home) => { home.free.home = false; },
    // Something was opened and closed again.
    (home) => { home.run('meetingSelectionRequestEpoch += 1'); },
  ]) {
    const home = openHome(['a', 'b']);
    home.ready('a');
    await home.list(0);
    home.ready('b');
    await home.list(1);
    act(home);
    await home.failRead('a');
    if (home.isRead('b')) await home.read('b');
    assert.deepEqual(home.opened, []);
  }
  // Closed right after it had opened: the next one is no answer to that.
  const home = openHome(['a', 'b']);
  home.ready('a');
  await home.list(0);
  home.ready('b');
  await home.list(1);
  await home.read('a');
  home.set({ currentMeetingId: null });
  if (home.isRead('b')) await home.read('b');
  assert.deepEqual(home.opened, ['a']);
});
