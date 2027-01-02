'use strict';

/** What the list in History says about a search: while it runs, when it fails and when it holds only a part. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const recording = (id, title = `Recording ${id}`) => ({ id: String(id), title, date: '2026-01-02T10:00:00', duration: '04:10', transcriptionStatus: 'completed' });
const LIBRARY = [recording(1, 'Budget review'), recording(2, 'Standup')];
const FAILED = 'Full-text search failed, so only titles were searched. Try again in a moment.';

function open(meetings = LIBRARY) {
  const asked = [];
  const timers = [];
  const library = { meetings };
  const loaded = loadRendererPage({
    electronAPI: {
      searchHistory: (request) => new Promise((resolve, reject) => { asked.push({ request: plain(request), resolve, reject }); }),
      listMeetings: async () => library.meetings,
    },
    globals: { setTimeout: (run, ms) => { timers.push([ms, run]); return timers.length; } },
  });
  const list = loaded.byId('meeting-list');
  loaded.set({ meetings });
  loaded.page.renderMeetingList();
  return {
    ...loaded, asked, library,
    search: (words) => { void loaded.page.runHistorySearch(words); },
    answer: async (at, reply) => { if (reply instanceof Error) asked[at].reject(reply); else asked[at].resolve(reply); await settle(); },
    /** The delay after which a search that still runs says so is over. */
    wait: () => timers.filter(([ms]) => ms === 300).forEach(([, run]) => run()),
    rows: () => list.querySelectorAll('.meeting-item').map((row) => row.dataset.id),
    notes: () => list.querySelectorAll('.placeholder').map((note) => note.textContent),
    first: () => list.children[0].className,
    last: () => list.children.at(-1).className,
  };
}

test('a search that runs says so, and never that nothing matches', async () => {
  for (const [words, rows] of [['quarter', []], ['budget', ['1']]]) {
    const view = open();
    view.search(words);
    assert.deepEqual(view.notes(), [], 'a quick search does not make the rows jump');
    view.wait();
    assert.deepEqual([view.rows(), view.notes()], [rows, ['Searching…']], words);
    // A queue event draws the list again.
    view.page.renderMeetingList();
    assert.deepEqual([view.rows(), view.notes()], [rows, ['Searching…']], words);
    await view.answer(0, { meetings: [] });
    assert.deepEqual([view.rows(), view.notes()], [[], ['No matching recordings']]);
    view.wait();
    assert.deepEqual(view.notes(), ['No matching recordings']);
  }
});

test('a search that failed says that only titles were checked, until the next one', async () => {
  for (const reply of [new Error('The Library index is busy. Try again in a moment.'), {}, null, { meetings: 'none' }]) {
    const view = open();
    view.search('quarter');
    await view.answer(0, reply);
    assert.deepEqual([view.rows(), view.notes()], [[], [FAILED]]);
    view.search('budget');
    await view.answer(1, reply);
    assert.deepEqual([view.rows(), view.notes(), view.first()], [['1'], [FAILED], 'placeholder search-note']);
    view.search('standup');
    await view.answer(2, { meetings: [{ meetingId: '2' }] });
    assert.deepEqual([view.rows(), view.notes()], [['2'], []]);
    view.search('quarter');
    await view.answer(3, reply);
    view.search('');
    assert.deepEqual([view.rows(), view.notes()], [['1', '2'], []]);
  }
});

test('an older search neither draws its rows nor says that it failed, and each names the chosen tag', async () => {
  const tagged = LIBRARY.map((item) => ({ ...item, tag: 'meeting' }));
  for (const late of [{ meetings: [{ meetingId: '1' }] }, new Error('busy')]) {
    const view = open(tagged);
    view.set({ activeHistoryTagFilter: 'meeting' });
    view.search('old');
    view.search('new');
    await view.answer(1, { meetings: [{ meetingId: '2' }] });
    await view.answer(0, late);
    assert.deepEqual([view.rows(), view.notes()], [['2'], []]);
    assert.deepEqual(view.asked.map(({ request }) => request.tags), [['meeting'], ['meeting']]);
  }
});

test('a search is asked again after the list was read, because its rows can have changed', async () => {
  const view = open();
  view.search('budget');
  await view.answer(0, { meetings: [{ meetingId: '1' }] });
  view.library.meetings = [...LIBRARY, recording(3, 'Budget 2027')];
  await view.page.loadMeetingHistory();
  assert.deepEqual(view.asked.map(({ request }) => request.query), ['budget', 'budget']);
  await view.answer(1, { meetings: [{ meetingId: '1' }, { meetingId: '3' }] });
  assert.deepEqual(view.rows(), ['1', '3']);
});

test('a search that gives as many as it may says that there can be more', async () => {
  for (const [count, notes] of [[49, []], [50, ['Showing the 50 best matches. Add a word to narrow the search.']]]) {
    const many = Array.from({ length: count }, (_, index) => recording(index + 1));
    const view = open(many);
    view.search('recording');
    assert.equal(view.asked[0].request.limit, 50);
    await view.answer(0, { meetings: many.map(({ id }) => ({ meetingId: id })) });
    assert.deepEqual([view.rows().length, view.notes()], [count, notes]);
    if (notes.length) assert.equal(view.last(), 'placeholder search-note');
    // The whole list has no such line.
    view.search('');
    assert.deepEqual(view.notes(), []);
  }
});
