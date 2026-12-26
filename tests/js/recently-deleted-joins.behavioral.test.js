'use strict';

/** Recently Deleted and the rest of the app: History, its delete question, Chat, Settings and Needs attention. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { entry, open, recording } = require('./recently-deleted-page-fixture');
const { settle } = require('./renderer-page-helpers');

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
