'use strict';

/** Recently Deleted and the rest of the app: History, its delete question, Chat, Settings and Needs attention. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { broken, entry, list, open, recording } = require('./recently-deleted-page-fixture');
const { settle } = require('./renderer-page-helpers');
const { getStyle } = require('./style-cascade-helpers');

const isMarked = (page, id) => [page.row(id).classList.contains('selected'), page.row(id).querySelector('.meeting-info').getAttribute('aria-current')];
const OPEN = [true, 'true'];
const NOT_OPEN = [false, null];

test('a click on a recording closes the view, also on the one that was open before', async () => {
  const page = await open({ entries: [entry('a')], meetings: [recording('1'), recording('2')], isOpen: false });
  const click = async (id) => { const info = page.row(id).querySelector('.meeting-info'); info.focus(); info.click(); await settle(); return info; };
  await click('1');
  for (const id of ['1', '2']) {
    await page.page.openRecentlyDeleted();
    const info = await click(id);
    assert.deepEqual([page.view() === null, page.run('currentMeetingId'), isMarked(page, id)], [true, id, OPEN]);
    assert.ok(page.document.activeElement === info, 'the focus stays on the row that was clicked');
  }
});

test('a citation in Chat opens its recording and not the view that stood there', async () => {
  const page = await open({ entries: [entry('a')], meetings: [recording('1'), recording('2')], isOpen: false });
  await page.page.selectMeeting('1');
  for (const id of ['1', '2']) {
    await page.page.openRecentlyDeleted();
    assert.equal(await page.page.openMeetingAtTimestamp(id), true);
    assert.deepEqual([page.view() === null, page.run('currentMeetingId')], [true, id]);
  }
});

test('a transcription that ends reads its recording again and leaves the view open', async () => {
  const page = await open({ entries: [entry('a')], meetings: [recording('1')], isOpen: false });
  await page.page.selectMeeting('1');
  await page.page.openRecentlyDeleted();
  page.page.retryTranscriptionAskingFirst = async () => ({ meeting: recording('1') });
  await page.page.retryMeetingTranscription();
  assert.equal(page.page.isRecentlyDeletedOpen(), true);
  assert.deepEqual(isMarked(page, '1'), NOT_OPEN);
});

test('while the view is open the list marks no recording as the open one, also when it is drawn again', async () => {
  const page = await open({ entries: [entry('a')], meetings: [recording('1')], isOpen: false });
  await page.page.selectMeeting('1');
  await page.page.openRecentlyDeleted();
  await page.page.loadMeetingHistory();
  assert.deepEqual(isMarked(page, '1'), NOT_OPEN);
  page.page.closeRecentlyDeleted();
  await page.page.loadMeetingHistory();
  assert.deepEqual(isMarked(page, '1'), OPEN);
});

test('a refresh of History asks for Recently Deleted too, once the scan has ended', async () => {
  const order = [];
  const page = await open({ isOpen: false, electronAPI: { scanRecordings: async () => { order.push('scan'); return { added: 0 }; } } });
  page.main.answers.list = () => { order.push('list'); return page.main.reply; };
  await page.page.loadMeetingHistory({ scan: true });
  assert.deepEqual(order, ['scan', 'list']);
  await page.page.loadMeetingHistory();
  assert.deepEqual(order, ['scan', 'list'], 'the list alone does not ask');
});

test('a view that closes with the focus in it hands it to the search field', async () => {
  const page = await open({ entries: [entry('a')], meetings: [recording('1')] });
  page.button('Delete all').focus();
  await page.page.selectMeeting('1');
  assert.deepEqual([page.view() === null, page.document.activeElement.id], [true, 'meeting-search']);
});

/** What the row in History says, or null when it is not there. */
const historyRow = (page) => {
  const row = page.historyRow();
  return row && row.children.filter((item) => item.tagName === 'SPAN').flatMap((item) => item.children.map((line) => line.textContent));
};

test('the row in History stands directly after the search and says how many recordings are kept', async () => {
  const page = await open({ entries: [entry('a')], unreadable: [broken('b')], isOpen: false });
  assert.equal(historyRow(page), null, 'nothing is known yet');
  await page.page.refreshRecentlyDeleted();
  const row = page.historyRow();
  assert.deepEqual([row.tagName, row.type, page.sidebar.children.indexOf(row)], ['BUTTON', 'button', 1]);
  const [title, facts] = historyRow(page);
  assert.equal(title, 'Recently Deleted');
  assert.match(facts, /^2 recordings · \S/);
  assert.equal(row.querySelector('svg').getAttribute('aria-hidden'), 'true');
  assert.equal(page.byId('meeting-list').contains(row), false);
  const style = getStyle({ tag: 'button', id: '', classes: ['recently-deleted-link'], states: [] });
  assert.deepEqual([style.width, style.padding], ['100%', '8px 10px']);
});

test('the row follows the list: it says the new count, goes with the last recording and comes back', async () => {
  const page = await open({ entries: [entry('a'), entry('b')], isOpen: false });
  await page.page.refreshRecentlyDeleted();
  const row = page.historyRow();
  page.main.reply = list([entry('a')]);
  await page.page.refreshRecentlyDeleted();
  assert.match(historyRow(page)[1], /^1 recording · /);
  assert.ok(page.historyRow() === row, 'the same button, so that it keeps the focus');
  page.main.reply = list([]);
  await page.page.refreshRecentlyDeleted();
  assert.equal(historyRow(page), null);
  page.main.reply = list([], [broken('c')]);
  await page.page.refreshRecentlyDeleted();
  assert.match(historyRow(page)[1], /^1 recording · /);
  // A list that could not be read says nothing about what is in it.
  page.main.reply = { success: false, code: 'RECENTLY_DELETED_UNAVAILABLE', message: 'x' };
  await page.page.refreshRecentlyDeleted();
  assert.equal(historyRow(page), null);
});

test('the row opens the view and looks selected while it is open', async () => {
  const page = await open({ entries: [entry('a')], isOpen: false });
  await page.page.refreshRecentlyDeleted();
  const state = () => [page.page.isRecentlyDeletedOpen(), page.historyRow().classList.contains('selected'), page.historyRow().getAttribute('aria-current')];
  assert.deepEqual(state(), [false, false, null]);
  await page.press(page.historyRow());
  assert.deepEqual(state(), [true, true, 'true']);
  assert.equal(page.document.activeElement.textContent, 'Recently Deleted');
  page.page.closeRecentlyDeleted();
  assert.deepEqual(state(), [false, false, null]);
});

test('a row that goes while it has the focus hands it to the search field', async () => {
  const page = await open({ entries: [entry('a')], isOpen: false });
  await page.page.refreshRecentlyDeleted();
  page.historyRow().focus();
  await page.page.refreshRecentlyDeleted();
  assert.ok(page.document.activeElement === page.historyRow());
  page.main.reply = list([]);
  await page.page.refreshRecentlyDeleted();
  assert.equal(page.document.activeElement.id, 'meeting-search');
  page.main.reply = list([entry('a')]);
  await page.page.refreshRecentlyDeleted();
  assert.equal(page.document.activeElement.id, 'meeting-search', 'a row that comes back does not take it');
});

test('after the last recording was restored in the view, the row in History is gone too', async () => {
  const page = await open({ entries: [entry('a')] });
  assert.match(historyRow(page)[1], /^1 recording/);
  await page.press(page.button('Restore'));
  await settle();
  assert.equal(historyRow(page), null);
});

test('with an older main History has no row', async () => {
  const page = await open({ entries: [entry('a')], isOpen: false, electronAPI: { listRecentlyDeleted: undefined } });
  await page.page.loadMeetingHistory({ scan: true });
  assert.equal(historyRow(page), null);
});

/** Deletes the recordings from History and answers the question. Returns what the question said. */
async function remove(page, ids) {
  let asked;
  if (ids.length === 1) asked = page.page.deleteMeetingHandler(ids[0]);
  else {
    ids.forEach((id) => page.page.toggleMeetingChecked(id));
    asked = page.page.deleteCheckedMeetings();
  }
  for (let turn = 0; turn < 5 && !page.dialog(); turn += 1) await settle();
  const said = page.dialog().textContent;
  await page.answer('delete');
  await asked;
  await settle();
  return said;
}
const history = (options) => open({ meetings: ['1', '2', '3'].map(recording), isOpen: false, ...options });
const MOVES = /moves? to Recently Deleted and (is|are) kept for 30 days/;
const PERMANENT = /deleted from this computer permanently\. This cannot be undone\./;
const ids = (page) => page.byId('meeting-list').querySelectorAll('.meeting-item').map((item) => item.dataset.id);

test('a delete in History says where the recording goes, and then that it went there', async () => {
  const page = await history();
  const question = await remove(page, ['1']);
  assert.match(question, /Delete "Title 1"\?It moves to Recently Deleted and is kept for 30 days\./);
  assert.doesNotMatch(question, PERMANENT);
  assert.deepEqual(page.main.toasts.map(({ message, variant, time }) => [message, variant, time]),
    [['Moved “Title 1” to Recently Deleted.', 'info', undefined]], 'quiet, and for the usual four seconds');
  assert.deepEqual([ids(page), page.page.isRecentlyDeletedOpen()], [['2', '3'], false]);
  assert.match(historyRow(page)[1], /^1 recording · /);
  const several = await remove(page, ['2', '3']);
  assert.match(several, /Delete 2 recordings\?They move to Recently Deleted/);
  assert.deepEqual(page.said().at(-1), ['info', 'Moved 2 recordings to Recently Deleted.']);
  assert.match(historyRow(page)[1], /^3 recordings · /);
});

test('when some of several could not be deleted, the message counts those that moved and stands under the error', async () => {
  const page = await history();
  const move = page.page.electronAPI.deleteMeeting;
  page.page.electronAPI.deleteMeeting = async (id) => { if (id === '2') throw new Error('The file is in use.'); return move(id); };
  await remove(page, ['1', '2', '3']);
  assert.deepEqual(ids(page), ['2']);
  assert.match(historyRow(page)[1], /^2 recordings · /);
  const [error, moved, ...rest] = page.shown();
  assert.match(error, /Title 2.* could not be deleted/);
  assert.deepEqual([moved, rest], ['Moved 2 recordings to Recently Deleted.', []]);
});

test('a delete that failed says nothing of a move, and asks what Recently Deleted holds now', async () => {
  const page = await history();
  page.main.answers.move = async () => { throw new Error('The file is in use.'); };
  await remove(page, ['1']);
  assert.deepEqual([ids(page), page.main.listed, historyRow(page)], [['1', '2', '3'], 1, null]);
  assert.deepEqual(page.main.toasts.map(({ variant }) => variant), ['error']);
  assert.doesNotMatch(page.said().join(), /Moved/);
});

test('a delete that main did not call a move keeps the messages of a permanent one', async () => {
  const page = await history();
  page.main.answers.move = async () => ({ success: true, filesLeft: 1, filesKept: 0, filesShared: 0 });
  await remove(page, ['1']);
  assert.deepEqual(page.said(), [['info', 'Deleted. 1 file is in use and will be removed later.']]);
});

test('an older main, which has no Recently Deleted, is asked for a permanent delete', async () => {
  const page = await history({ electronAPI: { listRecentlyDeleted: undefined } });
  page.main.answers.move = async () => ({ success: true, filesLeft: 0, filesKept: 0, filesShared: 0 });
  for (const chosen of [['1'], ['2', '3']]) {
    const question = await remove(page, chosen);
    assert.match(question, PERMANENT);
    assert.doesNotMatch(question, MOVES);
  }
  assert.deepEqual([page.said(), historyRow(page)], [[], null]);
});

test('files that are left are still named when another recording could not be deleted', async () => {
  const page = await history({ electronAPI: { listRecentlyDeleted: undefined } });
  page.main.answers.move = async (id) => {
    if (id === '2') throw new Error('The file is in use.');
    return { success: true, filesLeft: 1, filesKept: 0, filesShared: 0 };
  };
  await remove(page, ['1', '2']);
  assert.equal(page.shown().length, 2);
  assert.equal(page.shown()[1], 'Deleted 1 recording. 1 file is in use and will be removed later.');
});
