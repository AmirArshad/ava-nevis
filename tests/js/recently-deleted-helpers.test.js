'use strict';

/** What Recently Deleted says: rows, questions, and the message after each answer of main. */

const test = require('node:test');
const assert = require('node:assert/strict');
const helpers = require('../../src/renderer/recently-deleted-helpers');
const { formatBytes } = require('../../src/renderer/formatters');

const entry = (token, fields = {}) => ({
  token, recordingId: `id-${token}`, title: `Title ${token}`, recordedAtIso: '2026-12-14T09:30:00', durationSeconds: 126,
  deletedAtIso: '2026-12-20T10:00:00Z', daysLeft: 12, due: false, sizeBytes: 620, fileCount: 3, hasTranscript: true, hasSummary: false, ...fields,
});
const broken = (token) => ({ token, reason: 'damaged', sizeBytes: null });
const list = (entries, unreadable = [], fields = {}) => ({ success: true, retentionDays: 30, totalBytes: 900, entries, unreadable, ...fields });
const factsOf = (fields) => helpers.buildRecentlyDeletedView(list([entry('a', fields)])).entries[0].facts;

test('the first line says how long recordings are kept and what they still use', () => {
  const view = helpers.buildRecentlyDeletedView(list([entry('a')]));
  assert.equal(view.intro,
    `Recordings are kept here for 30 days and then deleted permanently. Until then they still use storage: ${formatBytes(900)} in total.`);
  // The number of days belongs to main.
  assert.match(helpers.buildRecentlyDeletedView(list([entry('a')], [], { retentionDays: 7 })).intro, /for 7 days/);
});

test('the facts of an entry are date, length, size and days left, and an unknown one is left out', () => {
  assert.equal(factsOf(), `14 Dec 2026 · 2:06 · ${formatBytes(620)} · 12 days left`);
  assert.equal(factsOf({ durationSeconds: 3723.9 }).split(' · ')[1], '1:02:03');
  assert.equal(factsOf({ recordedAtIso: null, durationSeconds: null }), `${formatBytes(620)} · 12 days left`);
  assert.equal(factsOf({ recordedAtIso: 'x', durationSeconds: 0, sizeBytes: null }), '12 days left');
});

test('the days left are those of main, whatever the dates of the entry say', () => {
  const days = (fields) => factsOf(fields).split(' · ').at(-1);
  assert.equal(days({ daysLeft: 12, deletedAtIso: '1999-01-01T00:00:00Z' }), '12 days left');
  assert.equal(days({ daysLeft: 1 }), '1 day left');
  assert.equal(days({ daysLeft: 0 }), 'Less than 1 day left');
  assert.equal(days({ daysLeft: 0, due: true }), 'Due to be deleted');
});

test('entries keep the order of main, and buttons are named with their recording', () => {
  const { entries } = helpers.buildRecentlyDeletedView(list([
    entry('b', { deletedAtIso: '2026-12-01T00:00:00Z' }), entry('a', { title: ' ' }),
  ]));
  assert.deepEqual(entries.map(({ token, title, restoreName, deleteName }) => [token, title, restoreName, deleteName]), [
    ['b', 'Title b', 'Restore Title b', 'Delete Title b now'],
    ['a', 'Recording without a title', 'Restore Recording without a title', 'Delete Recording without a title now'],
  ]);
});

test('loading, failed, empty and a list of only unreadable entries are four things', () => {
  const state = (reply) => {
    const { state: name, title, text, unreadable, canDeleteAll, details } = helpers.buildRecentlyDeletedView(reply);
    return { name, title, text, unreadable, canDeleteAll, details };
  };
  const nothing = { title: '', text: '', unreadable: '', canDeleteAll: false, details: '' };
  assert.deepEqual(state(null), { ...nothing, name: 'loading', text: 'Loading…' });
  assert.deepEqual(state(list([])), {
    ...nothing, name: 'empty', title: 'Nothing in Recently Deleted',
    text: 'A recording you delete in History is kept here for 30 days. After that it is deleted permanently.',
  });
  assert.deepEqual(state(list([], [broken('x')])), {
    ...nothing, name: 'list', unreadable: '1 recording cannot be read right now. It is kept.',
  });
  assert.deepEqual(state(list([entry('a')], [broken('x'), broken('y')])), {
    ...nothing, name: 'list', unreadable: '2 recordings cannot be read right now. They are kept.', canDeleteAll: true,
  });
  const failed = { ...nothing, name: 'failed', title: 'Recently Deleted could not be read', text: 'Nothing in it was changed. Try again.' };
  assert.deepEqual(state({ success: false, code: 'RECENTLY_DELETED_UNAVAILABLE', message: 'EIO: raw' }), { ...failed, details: 'EIO: raw' });
  for (const reply of [{}, [], { success: true }, { success: true, entries: [] }]) assert.deepEqual(state(reply), failed);
});

test('the row in History counts unreadable entries too and is away while there is nothing to say', () => {
  assert.deepEqual(helpers.describeHistoryRow(list([entry('a'), entry('b')], [broken('x')])), {
    title: 'Recently Deleted', facts: `3 recordings · ${formatBytes(900)}`,
  });
  assert.equal(helpers.describeHistoryRow(list([entry('a')])).facts, `1 recording · ${formatBytes(900)}`);
  for (const reply of [null, list([]), { success: false }]) assert.equal(helpers.describeHistoryRow(reply), null);
});

test('the focus goes to the next entry, else to the one before', () => {
  const next = (token, after, before = ['a', 'b', 'c']) => helpers.findNextEntry(before, token, after);
  assert.equal(next('b', ['a', 'c']), 'c');
  assert.equal(next('c', ['a', 'b']), 'b');
  assert.equal(next('b', ['a']), 'a');
  assert.equal(next('b', []), null);
  assert.equal(next('x', ['b', 'c']), 'b');
});

test('the question for one entry names it and its token', () => {
  assert.deepEqual(helpers.buildDeleteQuestion(entry('a', { title: 'Budget review' })), {
    tokens: ['a'],
    title: 'Delete "Budget review" now?',
    message: ['The audio, transcript and any summary are deleted from this computer permanently. This cannot be undone.'],
    confirm: 'Delete now',
  });
});

test('the question for all names the readable entries only, and says what stays', () => {
  assert.deepEqual(helpers.buildDeleteAllQuestion(list([entry('a'), entry('b'), entry('c')])), {
    tokens: ['a', 'b', 'c'],
    title: 'Delete everything in Recently Deleted?',
    message: ['This deletes 3 recordings permanently. This cannot be undone.'],
    confirm: 'Delete all',
  });
  const some = helpers.buildDeleteAllQuestion(list([entry('a'), entry('b'), entry('c')], [broken('x')]));
  assert.deepEqual([some.tokens, some.title, some.message], [['a', 'b', 'c'], 'Delete 3 recordings now?', [
    'This deletes 3 recordings permanently. This cannot be undone.', '1 recording cannot be read and will stay in Recently Deleted.',
  ]]);
  const one = helpers.buildDeleteAllQuestion(list([entry('a')], [broken('x'), broken('y')]));
  assert.deepEqual([one.title, one.message], ['Delete 1 recording now?', [
    'This deletes 1 recording permanently. This cannot be undone.', '2 recordings cannot be read and will stay in Recently Deleted.',
  ]]);
});

test('an ID that is in History belongs to it, and an unknown list claims nothing', () => {
  const reply = list([entry('a', { recordingId: '1' }), entry('b', { recordingId: 2 }), entry('c', { recordingId: null })], [broken('x')]);
  assert.deepEqual([...helpers.listOnlyHere(reply, [{ id: 1 }, { id: '3' }])], ['2']);
  assert.deepEqual([...helpers.listOnlyHere(reply, [])], ['1', '2']);
  for (const unknown of [null, { success: false }]) assert.equal(helpers.listOnlyHere(unknown, []).size, 0);
});

test('a citation in Chat says where its recording is', () => {
  assert.equal(helpers.CITATION_LABEL, 'In Recently Deleted');
  assert.equal(helpers.CITATION_SENTENCE, 'This recording is in Recently Deleted. Restore it to open it.');
});

test('a restore says when files have new names, and when Chat may not find the recording', () => {
  const reply = { success: true, meetingId: '9', idChanged: true, filesRenamed: false, title: 'Budget review' };
  assert.equal(helpers.describeRestored({ ...reply, idChanged: false }), '“Budget review” was restored to History.');
  assert.equal(helpers.describeRestored({ ...reply, idChanged: false, filesRenamed: true }),
    '“Budget review” was restored to History. Its files were renamed because the original names were already in use.');
  assert.equal(helpers.describeRestored(reply), '“Budget review” was restored to History. Answers in Chat may no longer lead to it.');
  assert.equal(helpers.describeRestored({ ...reply, filesRenamed: true }),
    '“Budget review” was restored to History. Its files were renamed because the original names were already in use. Answers in Chat may no longer lead to it.');
});

test('a delete says so, or that files are still in use', () => {
  assert.equal(helpers.describeDeleted('Budget review', { filesLeft: 0 }), '“Budget review” was deleted permanently.');
  assert.equal(helpers.describeDeleted('Budget review', { filesLeft: 1 }), 'Deleted. 1 file is in use and will be removed later.');
  assert.equal(helpers.describeDeleted('Budget review', { filesLeft: 2 }), 'Deleted. 2 files are in use and will be removed later.');
});

test('"Delete all" says how many were deleted and how many were kept, and is silent about those already gone', () => {
  const entries = [entry('a'), entry('b'), entry('c')];
  const fail = (token) => ({ token, code: 'DELETE_FAILED', message: `raw ${token}` });
  const say = (fields) => helpers.describeDeletedAll({ success: true, deleted: [], missing: [], failed: [], filesLeft: 0, ...fields }, entries);
  assert.deepEqual(say({ deleted: ['a', 'b', 'c'] }), { message: 'Deleted 3 recordings permanently.', failed: false, details: '' });
  assert.equal(say({ deleted: ['a'], missing: ['b', 'c'] }).message, 'Deleted 1 recording permanently.');
  assert.equal(say({ deleted: ['a', 'b', 'c'], filesLeft: 1 }).message, 'Deleted 3 recordings. 1 file is in use and will be removed later.');
  assert.deepEqual(say({ deleted: ['a', 'b'], failed: [fail('c')] }), {
    message: 'Deleted 2 recordings permanently. 1 recording could not be deleted and is still in Recently Deleted. Try again.',
    failed: true, details: 'Title c: raw c',
  });
  assert.deepEqual(say({ failed: [fail('a'), { token: 'b', code: 'FILE_IN_USE' }] }), {
    message: '2 recordings could not be deleted and are still in Recently Deleted. Try again.', failed: true, details: 'Title a: raw a\n\nTitle b: FILE_IN_USE',
  });
  assert.equal(say({ missing: ['a', 'b', 'c'] }), null);
});

const CODES = [
  'INVALID_REQUEST', 'RECORDINGS_MAINTENANCE_IN_PROGRESS', 'QUIT_IN_PROGRESS', 'RECENTLY_DELETED_UNAVAILABLE', 'ENTRY_UNREADABLE',
  'FILE_IN_USE', 'LIBRARY_UNREADABLE', 'STORAGE_FULL', 'RESTORE_FAILED', 'DELETE_FAILED', 'SOMETHING_NEW',
];

test('every refusal says that nothing happened and that the recording is still there', () => {
  for (const [action, not] of [['restore', /(was not|could not be) restored/], ['delete', /(was not|could not be) deleted/]]) {
    for (const code of CODES) {
      const { message, details } = helpers.describeRefusal(action, [entry('a')], { success: false, code, message: `raw ${code}` });
      assert.match(message, not, code);
      assert.match(message, /“Title a”.*It is still in Recently Deleted\./, code);
      assert.doesNotMatch(message, new RegExp(`raw|${code}`), code);
      assert.equal(details, `raw ${code}`);
    }
  }
  for (const code of CODES) {
    const refuse = (...tokens) => helpers.describeRefusal('deleteAll', tokens.map((token) => entry(token)), { success: false, code, message: 'raw' }).message;
    assert.match(refuse('a', 'b'), /They are still in Recently Deleted\./, code);
    assert.doesNotMatch(refuse('a', 'b'), /recordings is|it were|the recording were/i, code);
    assert.match(refuse('a'), /It is still in Recently Deleted\./, code);
  }
});

test('a code says what is in the way, and an unknown one gets the general sentence', () => {
  const say = (code) => helpers.describeRefusal('restore', [entry('a')], { success: false, code, message: 'raw' }).message;
  assert.match(say('FILE_IN_USE'), /open in another program/);
  assert.match(say('STORAGE_FULL'), /disk is full.*Free some space/);
  assert.match(say('LIBRARY_UNREADABLE'), /list of recordings cannot be read/);
  assert.match(say('QUIT_IN_PROGRESS'), /AvaNevis is closing/);
  assert.match(say('RECORDINGS_MAINTENANCE_IN_PROGRESS'), /still working in the recordings folder/);
  const general = '“Title a” could not be restored. It is still in Recently Deleted. Try again.';
  for (const code of ['RESTORE_FAILED', 'INVALID_REQUEST', 'SOMETHING_NEW', undefined]) assert.equal(say(code), general);
  assert.equal(helpers.describeRefusal('restore', [entry('a')], undefined).message, general);
  assert.equal(helpers.describeRefusal('deleteAll', [entry('a'), entry('b')], { success: false, code: 'FILE_IN_USE', message: 'raw' }).message,
    'A file is open in another program, so the recordings were not deleted. They are still in Recently Deleted. Close that program, then try again.');
  assert.equal(helpers.describeRefusal('deleteAll', [entry('a'), entry('b')], { success: false, code: 'ENTRY_NOT_FOUND', message: 'raw' }).message,
    'The recordings are no longer in Recently Deleted. They may already have been restored or deleted.');
  // The one refusal after which it is not there.
  assert.equal(say('ENTRY_NOT_FOUND'), '“Title a” is no longer in Recently Deleted. It may already have been restored or deleted.');
});

test('after a call that broke off only the list decides what can be said', () => {
  const error = new Error("Error invoking remote method 'x': Error: QUIT_IN_PROGRESS: the process ended");
  const say = (action, entries, reply) => helpers.describeBrokenCall(action, entries, error, reply);
  const one = [entry('a')];
  assert.deepEqual(say('restore', one, list(one)), {
    message: '“Title a” could not be restored. It is still in Recently Deleted. Try again.', details: 'QUIT_IN_PROGRESS: the process ended',
  });
  for (const reply of [list([]), { success: false }]) {
    assert.equal(say('restore', one, reply).message,
      'AvaNevis could not check whether “Title a” was restored. Look for it in History and in Recently Deleted.');
    assert.equal(say('delete', one, reply).message,
      'AvaNevis could not check whether “Title a” was deleted. Check Recently Deleted to see what is still there.');
  }
  assert.equal(say('deleteAll', [entry('a'), entry('b')], list(one)).message,
    'AvaNevis could not check whether the recordings were deleted. Check Recently Deleted to see what is still there.');
});

test('no text says "for good" or shows a home folder', () => {
  const { details } = helpers.describeRefusal('delete', [entry('a')], { code: 'DELETE_FAILED', message: 'EBUSY C:\\Users\\someone\\x.opus' });
  assert.equal(details, 'EBUSY ~\\x.opus');
  const texts = [
    helpers.buildRecentlyDeletedView(list([entry('a')])), helpers.buildRecentlyDeletedView(list([])), helpers.buildDeleteQuestion(entry('a')),
    helpers.buildDeleteAllQuestion(list([entry('a')])),
  ];
  assert.doesNotMatch(JSON.stringify(texts), /for good|capture/i);
});
