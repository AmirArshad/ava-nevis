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
        return outcome || { success: true };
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

test('a failed delete before the audio has loaded keeps the place that a citation asked for', async () => {
  for (const method of ['deleteMeetingHandler', 'deleteCheckedMeetings']) {
    const { page, check, player, playing } = history({ paused: true, answers: { b: locked } });
    page.setMeetingAudioSource('b.opus');
    page.seekMeetingAudio(30);
    check('b');
    await page[method]('b');
    player.ready();
    await settle();
    assert.deepEqual(playing(), ['file:///b.opus', 30, false], method);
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
  assert.deepEqual([halfway.alerts.map(([text]) => text), halfway.ids()], [['Deleting "A" did not finish, and it is no longer in Library. Look for it in Recently Deleted.'], ['b', 'c']]);

  const before = history({ answers: { a: stopped } });
  await before.page.deleteMeetingHandler('a');
  assert.deepEqual([before.alerts.map(([text]) => text), before.ids()], [['"A" could not be deleted. If it is still in Library, try again. Otherwise look for it in Recently Deleted.'], ['a', 'b', 'c']]);

  // The list cannot be read either, so nobody knows.
  const unread = history({ answers: { a: stopped }, removedAnyway: ['a'] });
  unread.page.window.electronAPI.listMeetings = async () => { throw new Error('no answer'); };
  await unread.page.deleteMeetingHandler('a');
  assert.equal(unread.alerts[0][0], '"A" could not be deleted. If it is still in Library, try again. Otherwise look for it in Recently Deleted.');
});

test('an open recording that a stopped delete did remove closes, and its file is not loaded again', async () => {
  const view = history({ answers: { b: async () => { throw new Error('Failed to delete meeting: Python was stopped.'); } }, removedAnyway: ['b'] });
  const { page, player, run, byId, alerts, check, checked } = view;
  check('b');
  const sources = [];
  const { setMeetingAudioSource } = page;
  page.setMeetingAudioSource = (path) => { sources.push(path); return setMeetingAudioSource(path); };
  await page.deleteMeetingHandler('b');
  assert.deepEqual(alerts.map(([text]) => text), ['Deleting "B" did not finish, and it is no longer in Library. Look for it in Recently Deleted.']);
  assert.deepEqual([run('currentMeetingId'), player.src, checked()], [null, '', []]);
  assert.equal(byId('meeting-details').style.display, 'none');
  assert.deepEqual(sources.filter(Boolean), []);
});

test('a list that was asked for before a stopped delete does not keep the recording open', async () => {
  let answerOld;
  const view = history({
    answers: {
      b: async (page) => {
        const { electronAPI } = page.window;
        const { listMeetings } = electronAPI;
        const old = [{ id: 'b', title: 'B', audioPath: 'b.opus', transcriptionStatus: 'completed' }, ...await listMeetings()];
        electronAPI.listMeetings = () => new Promise((resolve) => { answerOld = () => resolve(old); });
        void page.loadMeetingHistory({ fromQueueEvent: true });
        electronAPI.listMeetings = listMeetings;
        throw new Error('Failed to delete meeting: Python was stopped.');
      },
    },
    removedAnyway: ['b'],
  });
  const deleting = view.page.deleteMeetingHandler('b');
  await settle();
  answerOld?.();
  await deleting;
  assert.deepEqual([view.ids(), view.run('currentMeetingId'), view.player.src], [['a', 'c'], null, '']);
});

test('while a delete runs, its recordings are not asked about again, and others are', async () => {
  let finish = null;
  const { page, check, questions, deletes, alerts } = history({
    answers: { a: async () => { if (!finish) await new Promise((resolve) => { finish = resolve; }); } },
  });
  check('a', 'b');
  const first = page.deleteCheckedMeetings();
  while (!finish) await settle();
  await page.deleteCheckedMeetings();
  await page.deleteMeetingHandler('a');
  assert.equal(questions.length, 1);
  await page.deleteMeetingHandler('c');
  finish();
  await first;
  assert.deepEqual([questions.length, deletes.map(([id]) => id)], [2, ['a', 'c', 'b']]);
  assert.equal(alerts.some(([text]) => /did not finish/.test(text)), false);
  await page.deleteMeetingHandler('a');
  assert.equal(questions.length, 3, 'afterwards it can be asked again');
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
  assert.equal(alerts[0][0], '"A" and "C" could not be deleted. Some of the files are open in another program. Close that program, then try again.');
  assert.equal(byId('app-toast').querySelector('pre').textContent, 'A: The file is in use.\n\nC: EBUSY: ~\\c.opus');
});

const MOVES = 'It moves to Recently Deleted and is kept for 30 days. It still uses storage until it is deleted permanently.';

test('the question names the recording, and nothing is deleted without its answer', async () => {
  const { page, questions, deletes, ids, playing } = history({ answer: () => 'cancel' });
  await page.deleteMeetingHandler('b');
  assert.deepEqual(plain(questions).map(({ title, message, cancelId }) => [title, message, cancelId]), [['Delete "B"?', [MOVES], 'cancel']]);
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

test('the question says how many of the recordings the list does not show', async () => {
  const { page, check, questions, set } = history({ answer: () => 'cancel' });
  check('a', 'b', 'c');
  const ask = async (words) => {
    set({ meetingSearchQueryNormalized: words, meetingSearchResults: null });
    page.renderMeetingList();
    await page.deleteCheckedMeetings();
    return plain(questions.at(-1).message)[0];
  };
  assert.equal(await ask('b'), '2 of these recordings are hidden by your current search or tag filter.');
  assert.equal(await ask('no title'), 'All of these recordings are hidden by your current search or tag filter.');
  assert.match(await ask(''), /^They move to Recently Deleted/);
  check('a', 'b');
  assert.equal(await ask('b'), 'This recording is hidden by your current search or tag filter.');
});

test('a recording that left the list has no check mark any more, and the others keep theirs', async () => {
  const { page, check, checked, set, byId } = history();
  check('a', 'x');
  assert.equal(byId('selection-count-text').textContent, '2 selected');
  await page.loadMeetingHistory();
  assert.deepEqual([checked(), byId('selection-count-text').textContent], [['a'], '1 selected']);
  // A search hides rows, and their recordings are still there.
  set({ meetingSearchQueryNormalized: 'b', meetingSearchResults: null });
  await page.loadMeetingHistory();
  assert.deepEqual(checked(), ['a']);
});

test('a click on the recording that is open already leaves its sound alone', async () => {
  const { page, player, set, run } = history();
  await page.selectMeeting('b');
  await settle();
  assert.deepEqual([player.paused, player.currentTime], [false, 42]);
  // A file that could not be played is loaded again, and so is one that has another path now.
  player.error = { code: 4 };
  await page.selectMeeting('b');
  assert.equal(player.currentTime, 0);
  Object.assign(player, { error: null, currentTime: 42 });
  set({ meetings: run('meetings').map((meeting) => ({ ...meeting, audioPath: `new-${meeting.audioPath}` })) });
  await page.selectMeeting('b');
  assert.deepEqual([player.src, player.currentTime], ['file:///new-b.opus', 0]);
  player.currentTime = 42;
  await page.selectMeeting('c');
  assert.deepEqual([player.src, player.currentTime], ['file:///new-c.opus', 0]);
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
  assert.deepEqual(await cited({ threads: null }, 'b'), ['If answers in Chat quoted this recording, they keep those words.'], 'not known');
});

test('the question also opens when Chat does not answer', async () => {
  for (const listChatThreads of [() => new Promise(() => {}), async () => { throw new Error('damaged'); }, undefined]) {
    const { page, questions } = history({ answer: () => 'cancel' });
    page.window.electronAPI.listChatThreads = listChatThreads;
    await page.deleteMeetingHandler('b');
    assert.deepEqual(plain(questions[0].message), [MOVES, 'If answers in Chat quoted this recording, they keep those words.']);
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

test('after a delete the recording is named, and several are counted', async () => {
  const single = history();
  await single.page.deleteMeetingHandler('a');
  assert.deepEqual(single.alerts.map(([text]) => text), ['Moved “A” to Recently Deleted.']);

  const bulk = history();
  bulk.check('a', 'b', 'c');
  await bulk.page.deleteCheckedMeetings();
  assert.deepEqual(bulk.alerts.map(([text]) => text), ['Moved 3 recordings to Recently Deleted.']);
});

test('after a delete that failed nothing is called deleted but what is', async () => {
  const single = history({ answers: { a: locked } });
  await single.page.deleteMeetingHandler('a');
  assert.deepEqual(single.alerts.map(([text]) => /^Deleted/.test(text)), [false]);

  const bulk = history({ answers: { a: locked } });
  bulk.check('a', 'b');
  await bulk.page.deleteCheckedMeetings();
  assert.deepEqual(bulk.alerts.map(([text]) => text).sort(), [
    '"A" could not be deleted. If it is still in Library, try again. Otherwise look for it in Recently Deleted.',
    'Moved “B” to Recently Deleted.',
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
