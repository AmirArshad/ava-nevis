'use strict';

/** The four channels of Recently Deleted: what main asks Python, and what the page hears. */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { openLibrary, settle } = require('./library-client-helpers');

const TOKEN = 'abcdefgh1234';
const LIST = 'list-recently-deleted';
const RESTORE = 'restore-recently-deleted';
const DELETE = 'delete-recently-deleted';
const DELETE_ALL = 'delete-all-recently-deleted';
const CHANGING = [[RESTORE, { token: TOKEN }], [DELETE, { token: TOKEN }], [DELETE_ALL, { tokens: [TOKEN] }]];
const tokens = (count) => Array.from({ length: count }, (_, index) => `t${String(index).padStart(9, '0')}`);
const deleted = (list, more = {}) => ({ success: true, deleted: list, missing: [], failed: [], filesLeft: 0, ...more });

/** Asks, ends the one run of Python and gives the answer. */
async function answerOf(t, [channel, payload], reply, code = 0, stderr = '') {
  const library = openLibrary(t);
  const answer = library.ask(channel, payload);
  await settle();
  assert.equal(library.runs.length, 1);
  await library.runs[0].end(reply, code, stderr);
  await answer.done;
  return { ...library, answer };
}

test('only the page of the app may ask', async (t) => {
  const library = openLibrary(t);
  for (const [channel, payload] of [[LIST], ...CHANGING]) {
    await assert.rejects(library.askFrom({}, channel, payload), /untrusted/);
  }
  assert.equal(library.runs.length, 0);
});

test('an argument that is not as described is refused before Python starts', async (t) => {
  const library = openLibrary(t);
  const badTokens = [undefined, null, '', 7, 'short', 'ABCDEFGH', 'abcdefghijklm', '../abcdefg', 'abcdefgh\n', '--abcdefg', [TOKEN]];
  const requests = [
    ...[RESTORE, DELETE].flatMap((channel) => [
      undefined, null, TOKEN, [TOKEN], {}, { token: TOKEN, force: true }, ...badTokens.map((token) => ({ token })),
    ].map((payload) => [channel, payload])),
    ...[
      undefined, null, [TOKEN], { tokens: TOKEN }, { tokens: [] }, { tokens: [TOKEN, TOKEN] }, { tokens: [TOKEN], all: true },
      { tokens: tokens(10_001) }, ...badTokens.map((token) => ({ tokens: ['abcdefgh', token] })),
    ].map((payload) => [DELETE_ALL, payload]),
  ];
  for (const [channel, payload] of requests) {
    const answer = library.ask(channel, payload);
    await answer.done;
    assert.equal(answer.value?.success, false, `${channel} ${JSON.stringify(payload)}`);
    assert.equal(answer.value.code, 'INVALID_REQUEST');
    assert.equal(typeof answer.value.message, 'string');
  }
  assert.equal(library.runs.length, 0);
});

test('the list of Python reaches the page unchanged', async (t) => {
  const reply = {
    success: true, retentionDays: 30, totalBytes: 12,
    entries: [{ token: TOKEN, recordingId: 'm1', title: null, daysLeft: 0, due: true }],
    unreadable: [{ token: 'Some folder', reason: 'damaged', sizeBytes: null }],
  };
  const { answer, runs, userData } = await answerOf(t, [LIST], reply);
  assert.deepEqual(answer.value, reply);
  assert.deepEqual([runs[0].module, runs[0].command, runs[0].args], ['meeting_manager', LIST, []]);
  assert.equal(runs[0].recordingsDir, path.join(userData, 'recordings'));
});

test('a list that cannot be read is a refusal, also when Python broke', async (t) => {
  for (const [reply, code] of [
    [{ success: false, code: 'RECENTLY_DELETED_UNAVAILABLE', message: 'denied' }, 0], ['', 1], ['Traceback', 0], ['null', 0],
    [{ success: true, entries: [] }, 0],
  ]) {
    const { answer } = await answerOf(t, [LIST], reply, code, 'denied');
    assert.equal(answer.value.success, false);
    assert.equal(answer.value.code, 'RECENTLY_DELETED_UNAVAILABLE');
    assert.equal(typeof answer.value.message, 'string');
  }
});

test('a restore answers with the ID and the names the recording has now', async (t) => {
  const reply = { success: true, token: TOKEN, meetingId: 'm1_2', idChanged: true, filesRenamed: false, title: null };
  const { answer, runs } = await answerOf(t, [RESTORE, { token: TOKEN }], reply);
  assert.deepEqual(answer.value, reply);
  assert.deepEqual([runs[0].command, runs[0].args], [RESTORE, [TOKEN]]);
});

test('a refusal of Python reaches the page and does not throw', async (t) => {
  for (const code of ['ENTRY_NOT_FOUND', 'ENTRY_UNREADABLE', 'FILE_IN_USE', 'LIBRARY_UNREADABLE', 'STORAGE_FULL', 'RESTORE_FAILED']) {
    const refusal = { success: false, code, message: 'why' };
    assert.deepEqual((await answerOf(t, [RESTORE, { token: TOKEN }], refusal)).answer.value, refusal);
  }
  const unavailable = { success: false, code: 'RECENTLY_DELETED_UNAVAILABLE', message: 'why' };
  for (const request of CHANGING) {
    assert.deepEqual((await answerOf(t, request, unavailable)).answer.value, unavailable);
  }
});

test('one entry: deleted, gone or kept', async (t) => {
  const failed = { token: TOKEN, code: 'ENTRY_UNREADABLE', message: 'damaged' };
  const { answer, runs } = await answerOf(t, [DELETE, { token: TOKEN }], deleted([TOKEN], { filesLeft: 2 }));
  assert.deepEqual(answer.value, { success: true, token: TOKEN, filesLeft: 2 });
  assert.deepEqual([runs[0].command, runs[0].args], [DELETE, [TOKEN]]);
  const missing = await answerOf(t, [DELETE, { token: TOKEN }], deleted([], { missing: [TOKEN] }));
  assert.deepEqual([missing.answer.value.success, missing.answer.value.code], [false, 'ENTRY_NOT_FOUND']);
  const kept = await answerOf(t, [DELETE, { token: TOKEN }], deleted([], { failed: [failed] }));
  assert.deepEqual(kept.answer.value, { success: false, code: 'ENTRY_UNREADABLE', message: 'damaged' });
});

test('a changing call that Python broke off or answered oddly rejects', async (t) => {
  for (const request of CHANGING) {
    for (const [reply, code] of [['', 1], ['Traceback', 0], ['[]', 0], [{ success: true }, 0], [{ success: false }, 0]]) {
      const { answer } = await answerOf(t, request, reply, code, 'boom');
      assert.ok(answer.error instanceof Error, `${request[0]} ${JSON.stringify(reply)}`);
    }
  }
  // An answer that leaves an entry out, or tells of one that nobody named, proves nothing.
  for (const list of [[], ['zzzzzzzz'], [TOKEN, 'zzzzzzzz']]) {
    assert.ok((await answerOf(t, [DELETE, { token: TOKEN }], deleted(list))).answer.error instanceof Error);
  }
});

test('many entries go in batches of 500 and the answers are added up', async (t) => {
  const library = openLibrary(t);
  const all = tokens(501);
  const answer = library.ask(DELETE_ALL, { tokens: all });
  await settle();
  assert.deepEqual(library.runs[0].args, all.slice(0, 500));
  const failed = [{ token: all[1], code: 'DELETE_FAILED', message: 'in use' }];
  await library.runs[0].end(deleted(all.slice(2, 500), { missing: [all[0]], failed, filesLeft: 3 }));
  assert.deepEqual(library.runs[1].args, [all[500]]);
  await library.runs[1].end(deleted([all[500]], { filesLeft: 4 }));
  await answer.done;
  assert.deepEqual(answer.value, { success: true, deleted: all.slice(2), missing: [all[0]], failed, filesLeft: 7 });
});

test('a batch that breaks off keeps what the earlier ones reported, and the folder says what became of the rest', async (t) => {
  const all = tokens(1002);
  for (const [reply, code] of [['', 1], [{ success: false, code: 'RECENTLY_DELETED_UNAVAILABLE', message: 'why' }, 0]]) {
    const library = openLibrary(t);
    library.addEntries(`.${all[500]}.removing`, all[501], all[1001]);
    const answer = library.ask(DELETE_ALL, { tokens: all });
    await settle();
    await library.runs[0].end(deleted(all.slice(0, 500), { filesLeft: 1 }));
    await library.runs[1].end(reply, code, 'why');
    await answer.done;
    assert.equal(library.runs.length, 2, 'nothing is deleted after a batch that broke off');
    assert.equal(answer.value.success, true);
    assert.deepEqual(answer.value.deleted, all.slice(0, 500));
    assert.deepEqual(answer.value.missing, all.slice(500).filter((token) => ![all[501], all[1001]].includes(token)));
    assert.deepEqual(answer.value.failed.map((item) => [item.token, item.code]), [[all[501], 'DELETE_FAILED'], [all[1001], 'DELETE_FAILED']]);
    assert.equal(answer.value.filesLeft, 1);
  }
});

test('a delete says that the recording was moved only when Python said so, with a token', async (t) => {
  const reply = async (more) => {
    const library = openLibrary(t);
    const answer = library.ask('delete-meeting', 'm1');
    await settle();
    await library.runs[0].end({ deleted: true, filesLeft: 0, filesKept: 0, filesShared: 1, ...more });
    await answer.done;
    return answer.value;
  };
  const plain = { success: true, filesLeft: 0, filesKept: 0, filesShared: 1 };
  assert.deepEqual(await reply({ movedToRecentlyDeleted: true, token: TOKEN }), { ...plain, movedToRecentlyDeleted: true, token: TOKEN });
  for (const more of [
    {}, { movedToRecentlyDeleted: true }, { token: TOKEN }, { movedToRecentlyDeleted: 'yes', token: TOKEN },
    { movedToRecentlyDeleted: true, token: '../x' }, { movedToRecentlyDeleted: false, token: TOKEN },
  ]) assert.deepEqual(await reply(more), plain);
});
