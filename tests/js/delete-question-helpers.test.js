'use strict';

/** What is asked before recordings are deleted, and what is said afterwards. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeDeleteQuestion, isCitedInChat, describeMoved } = require('../../src/renderer/delete-question-helpers');

const ONE = 'It moves to Recently Deleted and is kept for 30 days. It still uses storage until it is deleted permanently.';
const SEVERAL = 'They move to Recently Deleted and are kept for 30 days. They still use storage until they are deleted permanently.';

test('one recording is named, and the safe answer comes first', () => {
  assert.deepEqual(describeDeleteQuestion({ titles: ['Budget review'], citedInChat: true }), {
    title: 'Delete "Budget review"?',
    message: [ONE, 'Answers in Chat keep the words they quoted.'],
    actions: [{ id: 'cancel', label: 'Cancel', kind: 'secondary' }, { id: 'delete', label: 'Delete', kind: 'danger' }],
    cancelId: 'cancel',
  });
  for (const title of ['', '  ', null, undefined]) {
    assert.equal(describeDeleteQuestion({ titles: [title] }).title, 'Delete "Untitled recording"?');
  }
});

test('several recordings are counted', () => {
  const { title, message } = describeDeleteQuestion({ titles: ['A', 'B', 'C'], citedInChat: false });
  assert.equal(title, 'Delete 3 recordings?');
  assert.deepEqual(message, [SEVERAL]);
});

test('hidden recordings are counted before anything else is said', () => {
  const first = (titles, hidden) => describeDeleteQuestion({ titles, hidden }).message[0];
  assert.equal(first(['A', 'B', 'C'], 1), '1 of these recordings is hidden by your current search or tag filter.');
  assert.equal(first(['A', 'B', 'C'], 2), '2 of these recordings are hidden by your current search or tag filter.');
  assert.equal(first(['A', 'B', 'C'], 0), SEVERAL);
});

test('Chat is mentioned unless it is known to have no quotes', () => {
  for (const citedInChat of [null, undefined]) {
    assert.deepEqual(describeDeleteQuestion({ titles: ['A'], citedInChat }).message, [ONE, 'If answers in Chat quoted this recording, they keep those words.']);
    assert.deepEqual(describeDeleteQuestion({ titles: ['A', 'B'], citedInChat }).message, [SEVERAL, 'If answers in Chat quoted these recordings, they keep those words.']);
  }
  const threads = [{ citedMeetingIds: ['1'] }, { citedMeetingIds: [] }];
  assert.equal(isCitedInChat(threads, [1]), true);
  assert.equal(isCitedInChat(threads, ['10']), false);
  assert.equal(isCitedInChat([], ['1']), false);
  assert.equal(isCitedInChat(undefined, ['1']), null);
  assert.equal(isCitedInChat([{ id: 'from a main that does not say it' }], ['1']), null);
});

test('the message after a move names one recording and counts several', () => {
  assert.equal(describeMoved(['Budget review']), 'Moved “Budget review” to Recently Deleted.');
  assert.equal(describeMoved([' ']), 'Moved “Untitled recording” to Recently Deleted.');
  assert.equal(describeMoved(['A', 'B']), 'Moved 2 recordings to Recently Deleted.');
});
