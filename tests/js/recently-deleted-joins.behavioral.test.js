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
