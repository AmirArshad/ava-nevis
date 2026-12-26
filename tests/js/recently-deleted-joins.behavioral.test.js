'use strict';

/** Recently Deleted and the rest of the app: History, its delete question, Chat, Settings and Needs attention. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { broken, entry, list, open, recording } = require('./recently-deleted-page-fixture');
const { settle } = require('./renderer-page-helpers');
const { readRendererFile } = require('./renderer-source-helpers');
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

test('Name speakers for the recording that is already open closes the view in front of its names', async () => {
  const page = await open({ entries: [entry('a')], meetings: [recording('1')], isOpen: false });
  await page.page.selectMeeting('1');
  await page.page.openRecentlyDeleted();
  await page.page.openHistorySpeakerNames('1');
  assert.deepEqual([page.view() === null, page.run('currentMeetingId'), isMarked(page, '1')], [true, '1', OPEN]);
});

test('a transcription that ends reads its recording again and leaves the view open', async () => {
  const failed = { ...recording('1'), transcriptionStatus: 'failed' };
  const page = await open({ entries: [entry('a')], meetings: [failed], isOpen: false });
  await page.page.selectMeeting('1');
  await page.page.openRecentlyDeleted();
  page.page.getMeetingRetry = () => ({ available: true, engine: 'parakeet', runLabel: '' });
  let runs = 0;
  page.page.retryTranscriptionAskingFirst = async () => { runs += 1; return { meeting: recording('1') }; };
  await page.page.retryMeetingTranscription();
  assert.equal(runs, 1);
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

test('a recording that moved is not said to have files that will be removed', async () => {
  const page = await history();
  page.main.answers.move = async () => ({ success: true, movedToRecentlyDeleted: true, filesLeft: 1, filesKept: 0, filesShared: 0 });
  await remove(page, ['1']);
  assert.deepEqual(page.said(), [['info', 'Moved “Title 1” to Recently Deleted.']]);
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

/**
 * The fake page has no HTML parser, so the pills in the text of an answer are made here as
 * markdown-render-helpers.js makes them: with the recording in `data-meeting-id` and a name that says "Open".
 */
const INLINE_PILLS = `
window.markdownRenderHelpers = { ...window.markdownRenderHelpers, renderGroundedMarkdown(container, _text, citations, { onCitationClick }) {
  container.replaceChildren(...citations.map((citation) => {
    const pill = document.createElement('button');
    pill.className = 'chat-citation-pill';
    pill.dataset.meetingId = String(citation.meetingId);
    pill.textContent = citation.meetingTitle + ' · 00:05';
    pill.title = 'Open ' + citation.meetingTitle + ' at 00:05';
    pill.setAttribute('aria-label', pill.title);
    pill.addEventListener('click', () => onCitationClick(citation, pill));
    return pill;
  }));
} };`;

/** A chat whose answer cites the recordings, once in its text and once under Sources. */
async function chat(cited, options = {}) {
  const page = await open({
    isOpen: false, readScript: (name) => readRendererFile(name) + (name === 'markdown-render-helpers.js' ? INLINE_PILLS : ''), ...options,
  });
  const citations = cited.map((id) => ({ evidenceId: `E${id}`, meetingId: id, meetingTitle: `Talk ${id}`, startSec: 5 }));
  page.run('chatState').activeThread = {
    id: 't1', scope: { type: 'all', meetingIds: [], tags: [] },
    messages: [{ role: 'user', content: 'What?' }, { role: 'assistant', status: 'answered', content: 'Yes.', citations }],
  };
  page.page.renderChatStream();
  await page.page.refreshRecentlyDeleted();
  const pills = () => page.byId('chat-messages').querySelectorAll('.chat-citation-pill');
  const tabs = [];
  const { activateTab } = page.page;
  page.page.activateTab = (tab) => { tabs.push(tab); return activateTab(tab); };
  return Object.assign(page, { pills, tabs, texts: () => pills().map((pill) => pill.textContent) });
}
const GONE = 'This recording is no longer in History.';
const RESTORE_IT = 'This recording is in Recently Deleted. Restore it to open it.';

test('a citation of a deleted recording says so in its pill and in its name, in the answer and under Sources', async () => {
  const page = await chat(['1', '2'], { entries: [entry('a', { recordingId: '1' })], meetings: [recording('2')] });
  const deleted = 'Talk 1 · 00:05 · In Recently Deleted';
  assert.deepEqual(page.texts(), [deleted, 'Talk 2 · 00:05', deleted, 'Talk 2 · 00:05']);
  assert.deepEqual(page.pills().map((pill) => [pill.getAttribute('aria-label'), pill.title || '']),
    [[deleted, deleted], ['Open Talk 2 at 00:05', 'Open Talk 2 at 00:05'], [null, ''], [null, '']], 'under Sources the text is the name');
  page.page.renderChatStream();
  assert.deepEqual(page.texts(), [deleted, 'Talk 2 · 00:05', deleted, 'Talk 2 · 00:05'], 'and when the chat is drawn again');
  const style = getStyle({ tag: 'button', id: '', classes: ['chat-citation-pill', 'is-in-recently-deleted'], states: [] });
  assert.deepEqual([style.display, style['white-space']], ['inline-block', 'normal'], 'the text of the pill wraps as one');
});

test('the words in the pills follow a delete, a restore and a permanent delete', async () => {
  const page = await chat(['1'], { meetings: [recording('1')] });
  const names = () => page.pills().map((pill) => pill.getAttribute('aria-label'));
  const before = [page.texts(), names()];
  assert.deepEqual(before, [['Talk 1 · 00:05', 'Talk 1 · 00:05'], ['Open Talk 1 at 00:05', null]]);
  await remove(page, ['1']);
  assert.ok(page.texts().every((text) => text.endsWith(' · In Recently Deleted')));
  await page.page.openRecentlyDeleted();
  page.main.meetings = [recording('1')];
  await page.press(page.button('Restore'));
  await settle();
  assert.deepEqual([page.texts(), names()], before);
});

test('a click on the citation of a deleted recording says how to open it and stays in Chat', async () => {
  const page = await chat(['1'], { entries: [entry('a', { recordingId: '1' })], meetings: [recording('2')] });
  for (const pill of page.pills()) await page.press(pill);
  assert.deepEqual([page.said(), page.tabs], [[['info', RESTORE_IT], ['info', RESTORE_IT]], []]);
});

test('a click asks again, because a recording can have been deleted or have left since', async () => {
  const page = await chat(['1'], { meetings: [recording('2')] });
  page.main.reply = list([entry('a', { recordingId: '1' })]);
  await page.press(page.pills()[0]);
  page.main.reply = list([]);
  await page.press(page.pills()[0]);
  assert.deepEqual([page.said(), page.tabs], [[['info', RESTORE_IT], ['warning', GONE]], []]);
});

test('a recording that is in History opens there, also when Recently Deleted holds one with the same ID', async () => {
  const page = await chat(['1'], { entries: [entry('a', { recordingId: '1' })], meetings: [recording('1')] });
  assert.deepEqual(page.texts(), ['Talk 1 · 00:05', 'Talk 1 · 00:05']);
  await page.press(page.pills()[0]);
  assert.deepEqual([page.said(), page.tabs, page.run('currentMeetingId')], [[], ['history'], '1']);
});

test('the words also come when History is read after Recently Deleted', async () => {
  let answer;
  const page = await chat(['1'], {
    entries: [entry('a', { recordingId: '1' })],
    electronAPI: { listMeetings: async () => { if (!answer) throw new Error('locked'); return answer; } },
  });
  assert.equal(page.texts()[0], 'Talk 1 · 00:05');
  answer = [recording('2')];
  await page.page.loadMeetingHistory();
  assert.equal(page.texts()[0], 'Talk 1 · 00:05 · In Recently Deleted');
});

test('while one of the two lists is not known, nothing is claimed about a citation', async () => {
  const failed = await chat(['1'], { reply: { success: false, code: 'RECENTLY_DELETED_UNAVAILABLE', message: 'x' }, meetings: [recording('2')] });
  await failed.press(failed.pills()[0]);
  const older = await chat(['1'], { electronAPI: { listRecentlyDeleted: undefined }, meetings: [recording('2')] });
  await older.press(older.pills()[0]);
  for (const page of [failed, older]) assert.deepEqual([page.texts()[0], page.said(), page.tabs], ['Talk 1 · 00:05', [['warning', GONE]], []]);

  const noHistory = await chat(['1'], {
    entries: [entry('a', { recordingId: '1' })], electronAPI: { listMeetings: async () => { throw new Error('locked'); } },
  });
  assert.equal(noHistory.texts()[0], 'Talk 1 · 00:05');
  await noHistory.press(noHistory.pills()[0]);
  assert.deepEqual(noHistory.said(), [['warning', GONE]]);
});

/** Storage in Settings with the rows Recordings and Chat history. Main counts 5000 bytes in all and not those of the deleted ones. */
async function storage(options = {}) {
  const page = await open({ isOpen: false, ...options, electronAPI: { getStorageUsage: async () => ({ totalBytes: 5000 }), ...options.electronAPI } });
  const listed = page.document.createElement('div');
  for (const id of ['recordings', 'chat']) {
    const row = page.document.createElement('div');
    row.className = 'info-row';
    row.append(page.document.querySelector(`[data-storage-category="${id}"]`));
    listed.append(row);
  }
  await page.page.refreshStorageUsage();
  const [bytes, sum] = [page.run('formatBytes'), page.run('formatStorageBytes')];
  return Object.assign(page, {
    listed, bytes, sum,
    link: () => listed.querySelector('.recently-deleted-storage-link'),
    used: () => listed.querySelector('.recently-deleted-storage')?.querySelector('.info-value').textContent,
    total: () => page.byId('storage-usage-total').textContent,
  });
}

test('Settings shows what Recently Deleted uses directly after Recordings, and counts it once in the total', async () => {
  const page = await storage({ reply: { ...list([entry('a')]), totalBytes: 2048 } });
  assert.deepEqual([page.listed.children.length, page.listed.children[1].querySelector('button') === page.link()], [3, true]);
  assert.deepEqual([page.link().textContent, page.used(), page.total()], ['Recently Deleted', page.sum(2048), page.sum(7048)]);
  page.main.reply = { ...list([]), totalBytes: 0 };
  await page.page.refreshStorageUsage();
  assert.deepEqual([page.listed.children.length, page.used(), page.total()], [3, page.sum(0), page.sum(5000)], 'the row stays, also for nothing');
});

test('a list that cannot be read is not shown as nothing, and neither failure hides the other number', async () => {
  const page = await storage({ reply: { success: false, code: 'RECENTLY_DELETED_UNAVAILABLE', message: 'x' } });
  assert.deepEqual([page.used(), page.total()], ['Could not be read', page.sum(5000)]);
  const noUsage = await storage({ entries: [entry('a')], electronAPI: { getStorageUsage: async () => { throw new Error('locked'); } } });
  assert.equal(noUsage.used(), noUsage.sum(900));
  assert.match(noUsage.byId('storage-action-status').textContent, /Could not calculate storage usage/);
});

test('the view that was opened in Settings leads back there, to the same button', async () => {
  const page = await storage({ entries: [entry('a')] });
  const tabs = [];
  page.page.activateTab = (tab) => {
    tabs.push(tab);
    page.byId('history-tab').classList.toggle('active', tab === 'history');
  };
  page.byId('history-tab').classList.remove('active');
  await page.press(page.link());
  assert.deepEqual([page.page.isRecentlyDeletedOpen(), tabs], [true, ['history']]);
  await page.press(page.button('Back to Settings'));
  assert.deepEqual([page.view() === null, tabs, page.document.activeElement === page.link()], [true, ['history', 'settings'], true]);
  // Opened in History afterwards it leads back to History.
  page.page.activateTab('history');
  await page.press(page.historyRow());
  await page.press(page.button('Back to History'));
  assert.deepEqual([tabs.at(-1), page.document.activeElement.id], ['history', 'meeting-search']);
});

test('the way back to Settings can be seen at every width', () => {
  const display = (...classes) => getStyle({ tag: 'button', id: '', classes: ['btn', 'btn-small', 'recently-deleted-back', ...classes], states: [] }).display;
  assert.deepEqual([display('leads-to-settings'), display()], ['inline-flex', 'none']);
});

test('with an older main Settings has no row and the total of main', async () => {
  const page = await storage({ electronAPI: { listRecentlyDeleted: undefined } });
  assert.deepEqual([page.listed.children.length, page.link(), page.total()], [2, null, page.sum(5000)]);
});

/** The rows of Needs attention as [title, text], and how many of its buttons are in a row. */
const attention = (page) => page.byId('history-tab').querySelectorAll('.history-attention-row').map((row) => [
  row.querySelector('.history-attention-title')?.textContent, row.querySelector('.history-attention-text').textContent, row.querySelectorAll('button').length,
]);
const NOTHING = { captures: [], damagedList: null, missingAudio: [], keptInDoubt: null, leftOut: [] };
const nothingElse = { getLibraryAttention: async () => NOTHING };

test('recordings that cannot be read in Recently Deleted are the last row of Needs attention, with nothing to press', async () => {
  const page = await open({
    unreadable: [broken('a')], isOpen: false, electronAPI: { getLibraryAttention: async () => ({ ...NOTHING, leftOut: [{ reason: 'empty', count: 1, totalBytes: 0 }] }) },
  });
  await page.page.loadMeetingHistory({ scan: true });
  await settle();
  const rows = attention(page);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], ['Recently Deleted', '1 recording here cannot be read right now. It is kept.', 0]);
});

test('such a row opens the block alone, follows the list and goes with it', async () => {
  const page = await open({ unreadable: [broken('a'), broken('b')], isOpen: false, electronAPI: nothingElse });
  await page.page.loadMeetingHistory({ scan: true });
  await settle();
  assert.deepEqual(attention(page), [['Recently Deleted', '2 recordings here cannot be read right now. They are kept.', 0]]);
  page.main.reply = list([entry('a')]);
  await page.page.refreshRecentlyDeleted();
  assert.deepEqual([attention(page), page.byId('history-tab').querySelector('.history-attention') === null], [[], true]);
});

test('Needs attention does not open for a list that could not be read at all, or that main does not have', async () => {
  for (const options of [
    { reply: { success: false, code: 'RECENTLY_DELETED_UNAVAILABLE', message: 'x' }, electronAPI: nothingElse },
    { unreadable: [broken('a')], electronAPI: { ...nothingElse, listRecentlyDeleted: undefined } },
  ]) {
    const page = await open({ isOpen: false, ...options });
    await page.page.loadMeetingHistory({ scan: true });
    await settle();
    assert.equal(page.byId('history-tab').querySelector('.history-attention') === null, true);
  }
});
