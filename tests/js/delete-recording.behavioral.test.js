'use strict';

/** Deleting recordings from History: what the player, the open recording and the check marks do. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

/** History with the recordings a, b and c. Recording b is open and plays at second 42. */
function history({ answers = {}, paused = false, removedAnyway = [], answer = () => 'delete', threads = [], realQuestion = false } = {}) {
  const deletes = [];
  /** Every question that was asked. */
  const questions = [];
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
      listChatThreads: async () => ({ threads }),
      deleteMeeting: async (id) => {
        deletes.push([id, player.src]);
        if (removedAnyway.includes(id)) deleted = [...deleted, id];
        const outcome = await answers[id]?.(page);
        deleted = [...deleted, id];
        return outcome || { success: true, filesLeft: 0, filesKept: 0, filesShared: 0 };
      },
    },
    globals: { Event, confirm: () => { throw new Error('no window of the system'); }, alert: (text) => { alerts.push([text, player.src]); }, setTimeout: (run) => setImmediate(run) },
  });
  page = loaded.page;
  if (!realQuestion) page.showQuestionDialog = async (question) => { questions.push(question); return answer(page); };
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
    ...loaded, player, deletes, alerts, questions,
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

const PERMANENT = 'The audio, transcript and any summary are deleted from this computer permanently. This cannot be undone.';

test('the question names the recording, and nothing is deleted without its answer', async () => {
  const { page, questions, deletes, ids, playing } = history({ answer: () => 'cancel' });
  await page.deleteMeetingHandler('b');
  assert.deepEqual(plain(questions).map(({ title, message, cancelId }) => [title, message, cancelId]), [['Delete "B"?', [PERMANENT], 'cancel']]);
  assert.deepEqual([deletes, ids(), playing()], [[], ['a', 'b', 'c'], PLAYING]);
});

test('one checked recording is named too, and several are counted', async () => {
  const { page, check, questions } = history({ answer: () => 'cancel' });
  check('c');
  await page.deleteCheckedMeetings();
  check('a');
  await page.deleteCheckedMeetings();
  assert.deepEqual(plain(questions).map(({ title }) => title), ['Delete "C"?', 'Delete 2 recordings?']);
});

test('the question says that Chat keeps its quotes when citations are present or unknown', async () => {
  const cited = async (options, ...checked) => {
    const { page, check, questions } = history({ answer: () => 'cancel', ...options });
    check(...checked);
    await page.deleteCheckedMeetings();
    return plain(questions[0].message).slice(1);
  };
  const threads = [{ id: 't1', citedMeetingIds: [] }, { id: 't2', citedMeetingIds: ['b'] }];
  const SENTENCE = ['Answers in Chat keep the words they quoted.'];
  assert.deepEqual(await cited({ threads }, 'b'), SENTENCE);
  assert.deepEqual(await cited({ threads }, 'a', 'b'), SENTENCE);
  assert.deepEqual(await cited({ threads }, 'a', 'c'), []);
  assert.deepEqual(await cited({ threads: null }, 'b'), SENTENCE, 'not known');
});

test('the question also opens when Chat does not answer', async () => {
  for (const listChatThreads of [() => new Promise(() => {}), async () => { throw new Error('damaged'); }, undefined]) {
    const { page, questions } = history({ answer: () => 'cancel' });
    page.window.electronAPI.listChatThreads = listChatThreads;
    await page.deleteMeetingHandler('b');
    assert.deepEqual(plain(questions[0].message), [PERMANENT, 'Answers in Chat keep the words they quoted.']);
  }
});

test('a late Chat error after Cancel leaves the question answered and uses a read-only lookup', async () => {
  const { page, questions } = history({ answer: () => 'cancel' });
  let rejectLookup;
  let options;
  page.window.electronAPI.listChatThreads = (value) => {
    options = value;
    return new Promise((resolve, reject) => { rejectLookup = reject; });
  };
  await page.deleteMeetingHandler('b');
  rejectLookup(new Error('late'));
  await new Promise(setImmediate);
  assert.deepEqual(plain(options), { readOnly: true });
  assert.equal(questions.length, 1);
});

test('the delete takes exactly the recordings that the question named', async () => {
  const bulk = history({ answer: (page) => { page.toggleMeetingChecked('b'); page.toggleMeetingChecked('a'); return 'delete'; } });
  bulk.check('a', 'c');
  await bulk.page.deleteCheckedMeetings();
  assert.deepEqual([bulk.deletes.map(([id]) => id), bulk.ids(), bulk.checked()], [['a', 'c'], ['b'], ['b']]);

  const single = history({ answer: async (page) => { await page.selectMeeting('c'); return 'delete'; } });
  await single.page.deleteMeetingHandler();
  assert.deepEqual([single.deletes.map(([id]) => id), single.run('currentMeetingId')], [['b'], 'c']);
});

test('a second click does not ask again', async () => {
  let release;
  const { page, questions, deletes } = history({ answer: () => new Promise((resolve) => { release = resolve; }) });
  const first = page.deleteMeetingHandler('a');
  const second = page.deleteMeetingHandler('c');
  await second;
  await settle();
  release('delete');
  await first;
  assert.deepEqual([questions.length, deletes.map(([id]) => id)], [1, ['a']]);
});

test('files that are still there are counted after a delete that succeeded', async () => {
  const left = (filesLeft, filesKept = 0) => async () => ({ success: true, filesLeft, filesKept, filesShared: 0 });
  const single = async (answer) => {
    const { page, alerts } = history({ answers: { a: answer } });
    await page.deleteMeetingHandler('a');
    return alerts.map(([text]) => text);
  };
  assert.deepEqual(await single(left(0)), []);
  assert.deepEqual(await single(left(1)), ['Deleted. 1 file is in use and will be removed later.']);
  assert.deepEqual(await single(left(2)), ['Deleted. 2 files are in use and will be removed later.']);
  assert.deepEqual(await single(left(0, 1)), ['Deleted. 1 file is in use and stays on this computer.']);
  const unknown = history({ answers: { a: left(null, null) } });
  let refreshed = 0;
  unknown.page.refreshHistoryAttention = () => { refreshed += 1; };
  await unknown.page.deleteMeetingHandler('a');
  assert.match(unknown.alerts[0][0], /deleted from History.*some files may still be on this computer/i);
  assert.equal(refreshed, 1);

  const bulk = history({ answers: { a: left(1), b: left(2) } });
  bulk.check('a', 'b', 'c');
  await bulk.page.deleteCheckedMeetings();
  assert.deepEqual(bulk.alerts.map(([text]) => text), ['Deleted. 3 files are in use and will be removed later.']);
});

test('after a delete that failed nothing is called deleted but what is', async () => {
  const single = history({ answers: { a: locked } });
  await single.page.deleteMeetingHandler('a');
  assert.deepEqual(single.alerts.map(([text]) => /^Deleted/.test(text)), [false]);

  const bulk = history({ answers: { a: locked, b: async () => ({ success: true, filesLeft: 1, filesKept: 0, filesShared: 0 }) } });
  bulk.check('a', 'b');
  await bulk.page.deleteCheckedMeetings();
  assert.deepEqual(bulk.alerts.map(([text]) => text).sort(), [
    '"A" could not be deleted. Some of its files may already be gone. If it is still in History, try again.',
    'Deleted 1 recording. 1 file is in use and will be removed later.',
  ]);
});

test('deleting several closes an open recording that a stopped delete did remove', async () => {
  const stopped = async () => { throw new Error('Failed to delete meeting: Python was stopped.'); };
  const { page, check, checked, player, run, byId, ids, alerts } = history({ answers: { a: locked, b: stopped }, removedAnyway: ['b'] });
  const sources = [];
  const { setMeetingAudioSource } = page;
  page.setMeetingAudioSource = (path) => { sources.push(path); return setMeetingAudioSource(path); };
  check('a', 'b');
  await page.deleteCheckedMeetings();
  assert.deepEqual([run('currentMeetingId'), player.src, checked(), ids()], [null, '', ['a'], ['a', 'c']]);
  assert.equal(byId('meeting-details').style.display, 'none');
  assert.deepEqual(sources.filter(Boolean), [], 'its file is not loaded again');
  assert.equal(alerts.length, 1);
});

test('the question starts on Cancel, and Escape gives the focus back to the button in the list', async () => {
  for (const rebuilt of [false, true]) {
    const { page, document, deletes } = history({ realQuestion: true });
    const button = () => document.getElementById('meeting-list').querySelector('.meeting-item[data-id="c"]').querySelector('.delete-btn-list');
    page.renderMeetingList();
    const trigger = button();
    trigger.focus();
    const done = page.deleteMeetingHandler('c');
    await settle();
    const dialog = document.body.children.at(-1);
    assert.deepEqual(dialog.querySelectorAll('button').map(({ textContent }) => textContent), ['Cancel', 'Delete']);
    assert.equal(document.activeElement.textContent, 'Cancel');
    if (rebuilt) {
      // A refresh builds the rows again while the question is open.
      page.renderMeetingList();
      Object.defineProperty(trigger, 'isConnected', { value: false });
      assert.notEqual(button(), trigger);
    }
    document.fire('keydown', { key: 'Escape' });
    await done;
    assert.equal(document.activeElement, button());
    assert.deepEqual(deletes, []);
  }
});

test('after a delete from the list the focus is on the next recording, not on its Delete', async () => {
  const { page, document, ids } = history({ realQuestion: true });
  page.renderMeetingList();
  const row = (id) => document.getElementById('meeting-list').querySelector(`.meeting-item[data-id="${id}"]`);
  row('a').querySelector('.delete-btn-list').focus();
  const done = page.deleteMeetingHandler('a');
  await settle();
  document.body.children.at(-1).querySelectorAll('button')[1].click();
  await done;
  assert.deepEqual(ids(), ['b', 'c']);
  assert.equal(document.activeElement, row('b').querySelector('.meeting-info'));
});
