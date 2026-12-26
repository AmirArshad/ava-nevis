'use strict';

/** What is asked before recordings are deleted, and what is said about files that are still there. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeDeleteQuestion, isCitedInChat, describeFilesLeft, describeMoved } = require('../../src/renderer/delete-question-helpers');

test('one recording is named, and the safe answer comes first', () => {
  assert.deepEqual(describeDeleteQuestion({ titles: ['Budget review'], citedInChat: true }), {
    title: 'Delete "Budget review"?',
    message: [
      'The audio, transcript and any summary are deleted from this computer permanently. This cannot be undone.',
      'Answers in Chat keep the words they quoted.',
    ],
    actions: [{ id: 'cancel', label: 'Cancel', kind: 'secondary' }, { id: 'delete', label: 'Delete', kind: 'danger' }],
    cancelId: 'cancel',
  });
  for (const title of ['', '  ', null, undefined]) {
    assert.equal(describeDeleteQuestion({ titles: [title] }).title, 'Delete "Recording without a title"?');
  }
});

test('several recordings are counted', () => {
  const { title, message } = describeDeleteQuestion({ titles: ['A', 'B', 'C'], citedInChat: false });
  assert.equal(title, 'Delete 3 recordings?');
  assert.deepEqual(message, ['Their audio, transcripts and summaries are deleted from this computer permanently. This cannot be undone.']);
});

test('with Recently Deleted the question says where the recordings go and what they still use', () => {
  const ask = (titles, more) => describeDeleteQuestion({ titles, movesToRecentlyDeleted: true, ...more }).message;
  const one = 'It moves to Recently Deleted and is kept for 30 days. It still uses storage until it is deleted permanently.';
  assert.deepEqual(ask(['A'], { citedInChat: false }), [one]);
  assert.deepEqual(ask(['A'], { citedInChat: true }), [one, 'Answers in Chat keep the words they quoted.']);
  assert.deepEqual(ask(['A', 'B'], { citedInChat: false }),
    ['They move to Recently Deleted and are kept for 30 days. They still use storage until they are deleted permanently.']);
});

test('the message after a move names one recording and counts several', () => {
  assert.equal(describeMoved(['Budget review']), 'Moved “Budget review” to Recently Deleted.');
  assert.equal(describeMoved([' ']), 'Moved “Recording without a title” to Recently Deleted.');
  assert.equal(describeMoved(['A', 'B']), 'Moved 2 recordings to Recently Deleted.');
});

test('Chat is mentioned unless it is known to have no quotes', () => {
  for (const citedInChat of [null, undefined]) assert.equal(describeDeleteQuestion({ titles: ['A'], citedInChat }).message.length, 2);
  const threads = [{ citedMeetingIds: ['1'] }, { citedMeetingIds: [] }];
  assert.equal(isCitedInChat(threads, [1]), true);
  assert.equal(isCitedInChat(threads, ['10']), false);
  assert.equal(isCitedInChat([], ['1']), false);
  assert.equal(isCitedInChat(undefined, ['1']), null);
  assert.equal(isCitedInChat([{ id: 'from a main that does not say it' }], ['1']), null);
});

test('files that are left are one sentence about all deletes', () => {
  const left = (filesLeft, filesKept = 0) => ({ success: true, filesLeft, filesKept, filesShared: 1 });
  for (const unknown of [left(null), left(0, null)]) {
    assert.match(describeFilesLeft([left(0), unknown]), /2 recordings.*History.*some files may still be on this computer/i);
  }
  assert.equal(describeFilesLeft([left(1), left(0)]), 'Deleted. 1 file is in use and will be removed later.');
  assert.equal(describeFilesLeft([left(1), left(2)]), 'Deleted. 3 files are in use and will be removed later.');
  assert.equal(describeFilesLeft([left(1), left(0, 1)]), 'Deleted. 2 files are in use and stay on this computer.');
  assert.equal(describeFilesLeft([left(1), left(1)], { someFailed: true }), 'Deleted 2 recordings. 2 files are in use and will be removed later.');
});
