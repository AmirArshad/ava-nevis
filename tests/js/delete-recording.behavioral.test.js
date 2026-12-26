'use strict';

/** Deleting recordings from History: what the player, the open recording and the check marks do. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

/** History with the recordings a, b and c. Recording b is open and plays at second 42. */
function history({ answers = {}, paused = false, removedAnyway = [] } = {}) {
  const deletes = [];
  /** `[text, address of the player]` of every message about a failed delete. */
  const alerts = [];
  let page;
  let deleted = [];
  const all = ['a', 'b', 'c'].map((id) => ({ id, title: id.toUpperCase(), audioPath: `${id}.opus`, transcriptionStatus: 'completed' }));
  const loaded = loadRendererPage({
    electronAPI: {
      buildFileUrl: (path) => `file:///${path}`,
      listMeetings: async () => all.filter(({ id }) => !deleted.includes(id)).map((meeting) => ({ ...meeting })),
      getMeeting: async (id) => ({ ...all.find((meeting) => meeting.id === id), transcript: 'text' }),
      deleteMeeting: async (id) => {
        deletes.push([id, player.src]);
        if (removedAnyway.includes(id)) deleted = [...deleted, id];
        await answers[id]?.(page);
        deleted = [...deleted, id];
      },
    },
    globals: { Event, confirm: () => true, alert: (text) => { alerts.push([text, player.src]); }, setTimeout: (run) => setImmediate(run) },
  });
  page = loaded.page;
  const { showAppToast } = page;
  page.showAppToast = (text, ...rest) => { alerts.push([text, player.src]); return showAppToast(text, ...rest); };
  loaded.document.dispatchEvent = () => {};
  const player = loaded.byId('audio-player');
  Object.defineProperty(player, 'src', { get: () => player.getAttribute('src') || '', set: (value) => player.setAttribute('src', value) });
  Object.assign(player, {
    paused: true, currentTime: 0, duration: NaN, readyState: 0,
    load() { Object.assign(player, { paused: true, currentTime: 0, duration: NaN, readyState: 0 }); },
    play: async () => { player.paused = false; },
    pause() { player.paused = true; },
    /** The file is open and its length is known. */
    ready() { Object.assign(player, { duration: 100, readyState: 1 }); player.fire('loadedmetadata'); },
  });
  let resets = 0;
  page.__resetCustomAudioPlayer = () => { resets += 1; };
  loaded.set({ meetings: all.map((meeting) => ({ ...meeting })), currentMeetingId: 'b' });
  page.setMeetingAudioSource('b.opus');
  player.ready();
  Object.assign(player, { currentTime: 42, paused });
  resets = 0;
  return {
    ...loaded, player, deletes, alerts,
    check: (...ids) => ids.forEach((id) => page.toggleMeetingChecked(id)),
    checked: () => [...loaded.run('checkedMeetingIds')],
    ids: () => plain(loaded.run('meetings')).map(({ id }) => id),
    playing: () => [player.src, player.currentTime, !player.paused],
    resets: () => resets,
  };
}
const locked = async () => { throw new Error('The file is in use.'); };
const PLAYING = ['file:///b.opus', 42, true];

test('deleting another recording leaves the open one playing', async () => {
  const single = history();
  single.check('a', 'c');
  await single.page.deleteMeetingHandler('a');
  assert.deepEqual([single.playing(), single.resets(), single.checked(), single.ids()], [PLAYING, 0, ['c'], ['b', 'c']]);
  assert.equal(single.byId('selection-count-text').textContent, '1 selected');

  const bulk = history();
  bulk.check('a', 'c');
  await bulk.page.deleteCheckedMeetings();
  assert.deepEqual([bulk.playing(), bulk.resets(), bulk.checked(), bulk.ids()], [PLAYING, 0, [], ['b']]);
  assert.equal(bulk.run('currentMeetingId'), 'b');
});

test('the open recording lets go of its file before it is deleted', async () => {
  for (const method of ['deleteMeetingHandler', 'deleteCheckedMeetings']) {
    const { page, check, deletes, run, byId, player, resets, checked } = history();
    check('b');
    await page[method]('b');
    assert.deepEqual(deletes, [['b', '']], method);
    assert.deepEqual([run('currentMeetingId'), player.src, checked()], [null, '', []]);
    assert.equal(byId('meeting-details').style.display, 'none');
    assert.ok(resets() > 0, 'the progress bar starts again');
  }
});

test('after a failed delete the player works again as before', async () => {
  for (const method of ['deleteMeetingHandler', 'deleteCheckedMeetings']) {
    for (const paused of [false, true]) {
      const { page, check, player, playing, run, checked, ids, alerts } = history({ paused, answers: { b: locked } });
      check('b');
      await page[method]('b');
      assert.equal(player.src, 'file:///b.opus', method);
      assert.equal(alerts[0][1], 'file:///b.opus', 'also while the message is open');
      player.ready();
      await settle();
      assert.deepEqual(playing(), ['file:///b.opus', 42, !paused]);
      assert.deepEqual([run('currentMeetingId'), checked(), ids()], ['b', ['b'], ['a', 'b', 'c']]);
    }
  }
});

test('a partly failed bulk delete keeps the check marks and rows of the recordings that are left', async () => {
  const { page, check, checked, ids, run, player, alerts } = history({ answers: { a: locked, b: async (inPage) => { inPage.toggleMeetingChecked('c'); } } });
  check('a', 'b');
  await page.deleteCheckedMeetings();
  assert.deepEqual([checked(), ids()], [['a', 'c'], ['a', 'c']], 'also one that was checked meanwhile');
  assert.deepEqual([run('currentMeetingId'), player.src], [null, '']);
  assert.match(alerts[0][0], /could not be deleted/);
});

test('a delete that was stopped halfway says what is known about the recording, and no more', async () => {
  // Python saves the library without the recording first, and is stopped while it deletes the files.
  const stopped = async () => { throw new Error('Failed to delete meeting: Python was stopped.'); };
  const halfway = history({ answers: { a: stopped }, removedAnyway: ['a'] });
  await halfway.page.deleteMeetingHandler('a');
  assert.deepEqual([halfway.alerts.map(([text]) => text), halfway.ids()], [['Deleting "A" failed, and it is no longer in History. Some of its files may still be on your computer.'], ['b', 'c']]);

  const before = history({ answers: { a: stopped } });
  await before.page.deleteMeetingHandler('a');
  assert.deepEqual([before.alerts.map(([text]) => text), before.ids()], [['"A" could not be deleted. Some of its files may already be gone. If it is still in History, try again.'], ['a', 'b', 'c']]);

  // The list cannot be read either, so nobody knows.
  const unread = history({ answers: { a: stopped }, removedAnyway: ['a'] });
  unread.page.window.electronAPI.listMeetings = async () => { throw new Error('no answer'); };
  await unread.page.deleteMeetingHandler('a');
  assert.equal(unread.alerts[0][0], '"A" could not be deleted. Some of its files may already be gone. If it is still in History, try again.');
});

test('an open recording that a stopped delete did remove closes, and its file is not loaded again', async () => {
  const view = history({ answers: { b: async () => { throw new Error('Failed to delete meeting: Python was stopped.'); } }, removedAnyway: ['b'] });
  const { page, player, run, byId, alerts, check, checked } = view;
  check('b');
  const sources = [];
  const { setMeetingAudioSource } = page;
  page.setMeetingAudioSource = (path) => { sources.push(path); return setMeetingAudioSource(path); };
  await page.deleteMeetingHandler('b');
  assert.deepEqual(alerts.map(([text]) => text), ['Deleting "B" failed, and it is no longer in History. Some of its files may still be on your computer.']);
  assert.deepEqual([run('currentMeetingId'), player.src, checked()], [null, '', []]);
  assert.equal(byId('meeting-details').style.display, 'none');
  assert.deepEqual(sources.filter(Boolean), []);
});

test('a failed delete does not take the player from a recording that was opened meanwhile', async () => {
  const { page, player, run } = history({ answers: { b: async (inPage) => { await inPage.selectMeeting('c'); throw new Error('locked'); } } });
  await page.deleteMeetingHandler('b');
  assert.deepEqual([run('currentMeetingId'), player.src], ['c', 'file:///c.opus']);
});

test('a recording that was opened while its delete ran does not stay in the player', async () => {
  const { page, player, run } = history({ answers: { a: async (inPage) => { await inPage.selectMeeting('a'); } } });
  await page.deleteMeetingHandler('a');
  assert.deepEqual([run('currentMeetingId'), player.src], [null, '']);
});

test('a failed bulk delete names the recordings by title and never by their id', async () => {
  const { page, check, alerts, byId } = history({ answers: { a: locked, c: async () => { throw new Error('EBUSY: C:\\Users\\mina\\c.opus'); } } });
  page.alert = () => { throw new Error('no window of the system'); };
  check('a', 'b', 'c');
  await page.deleteCheckedMeetings();
  assert.equal(alerts[0][0], '"A" and "C" could not be deleted. Some of the files are open in another program.');
  assert.equal(byId('app-toast').querySelector('pre').textContent, 'A: The file is in use.\n\nC: EBUSY: ~\\c.opus');
});
