'use strict';

/** The view of Recently Deleted in History: what it shows, what its buttons send to main, and where the focus goes. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');
const { listRendererScripts } = require('./renderer-source-helpers');
const { getStyle } = require('./style-cascade-helpers');

/** The scripts of the page with these two in their places, also while the page does not load them yet. */
function listScripts() {
  const scripts = listRendererScripts().filter((file) => !/^recently-deleted(-helpers)?\.js$/.test(file));
  scripts.splice(scripts.indexOf('attention-helpers.js') + 1, 0, 'recently-deleted-helpers.js');
  scripts.splice(scripts.indexOf('history-attention.js') + 1, 0, 'recently-deleted.js');
  return scripts;
}

const entry = (token, fields = {}) => ({
  token, recordingId: `id-${token}`, title: `Title ${token}`, recordedAtIso: '2026-12-14T09:30:00', durationSeconds: 126,
  deletedAtIso: '2026-12-20T10:00:00Z', daysLeft: 12, due: false, sizeBytes: 620, fileCount: 3, hasTranscript: true, hasSummary: false, ...fields,
});
const broken = (token) => ({ token, reason: 'damaged', sizeBytes: null });
const list = (entries, unreadable = []) => ({ success: true, retentionDays: 30, totalBytes: 900, entries, unreadable });
const recording = (id) => ({ id, title: `Title ${id}`, date: '2026-12-14T09:30:00', audioPath: `C:\\r\\${id}.opus`, transcriptionStatus: 'completed' });

/** A promise that the test ends itself. */
function defer() {
  const deferred = {};
  deferred.promise = new Promise((resolve, reject) => Object.assign(deferred, { resolve, reject }));
  return deferred;
}

/** History with the view open. `main` answers from `main.reply` and does what was asked, unless a test says otherwise. */
async function open({ entries = [], unreadable = [], reply = list(entries, unreadable), meetings = [], isOpen = true } = {}) {
  const main = { reply, meetings, calls: [], toasts: [], listed: 0, historyReads: 0, answers: {} };
  const answer = (name, usual) => async (...args) => {
    main.calls.push([name, ...plain(args)]);
    const given = main.answers[name];
    return given ? given(...args) : usual(...args);
  };
  const take = (tokens) => { main.reply = { ...main.reply, entries: main.reply.entries.filter(({ token }) => !tokens.includes(token)) }; };
  const loaded = loadRendererPage({
    scripts: listScripts(),
    electronAPI: {
      listMeetings: async () => { main.historyReads += 1; return main.meetings; },
      listRecentlyDeleted: async () => {
        main.listed += 1;
        if (main.answers.list) return main.answers.list();
        if (main.reply instanceof Error) throw main.reply;
        return main.reply;
      },
      restoreRecentlyDeleted: answer('restore', ({ token }) => {
        const { title } = main.reply.entries.find((item) => item.token === token);
        take([token]);
        return { success: true, token, meetingId: `id-${token}`, idChanged: false, filesRenamed: false, title };
      }),
      deleteRecentlyDeleted: answer('delete', ({ token }) => { take([token]); return { success: true, token, filesLeft: 0 }; }),
      deleteAllRecentlyDeleted: answer('deleteAll', ({ tokens }) => {
        take(tokens);
        return { success: true, deleted: tokens, missing: [], failed: [], filesLeft: 0 };
      }),
    },
  });
  const { page, byId, document } = loaded;
  page.showAppToast = (message, variant, _time, more) => {
    const toast = { message, variant, details: more?.details || '', open: true };
    main.toasts.push(toast);
    return () => { toast.open = false; };
  };
  byId('history-tab').classList.add('active');
  await page.loadMeetingHistory();
  main.historyReads = 0;
  const pane = document.querySelector('.history-content');
  const all = (selector) => pane.querySelectorAll(selector);
  const buttons = (label) => all('button').filter((item) => item.textContent === label && !item.hidden);
  const dialog = () => document.body.querySelector('.question-dialog');
  const opened = {
    ...loaded, main, pane, all, dialog,
    view: () => pane.querySelector('.recently-deleted'),
    titles: () => all('.recently-deleted-title').map((item) => item.textContent),
    facts: () => all('.recently-deleted-facts').map((item) => item.textContent),
    note: () => pane.querySelector('.recently-deleted-note'),
    button: (label, place = 0) => buttons(label)[place],
    named: (name) => all('button').find((item) => item.getAttribute('aria-label') === name),
    focus: () => { const { activeElement } = document; return activeElement.getAttribute('aria-label') || activeElement.textContent; },
    press: async (button) => { button.focus(); button.click(); await settle(); },
    answer: async (id) => { dialog().querySelectorAll('button').find((item) => item.dataset.answer === id).click(); await settle(); await settle(); },
    said: () => main.toasts.map(({ variant, message }) => [variant, message]),
  };
  if (isOpen) { void page.openRecentlyDeleted(); await settle(); }
  return opened;
}

test('the view opens on its heading, in the place of the open recording, and closes again', async () => {
  const page = await open({ entries: [entry('a')], meetings: [recording('1')], isOpen: false });
  page.set({ currentMeetingId: '1' });
  page.page.renderMeetingList();
  const row = () => page.byId('meeting-list').querySelector('.meeting-item');
  assert.deepEqual([page.view(), page.page.isRecentlyDeletedOpen(), row().classList.contains('selected')], [null, false, true]);
  let paused = 0;
  page.byId('audio-player').pause = () => { paused += 1; };

  const listed = page.page.openRecentlyDeleted();
  const heading = page.document.activeElement;
  assert.deepEqual([heading.tagName, heading.textContent, heading.tabIndex], ['H2', 'Recently Deleted', -1]);
  assert.equal(page.view().getAttribute('aria-labelledby'), heading.id);
  assert.deepEqual([page.titles(), page.note().textContent], [[], 'Loading…']);
  await listed;
  assert.deepEqual([page.titles(), page.page.isRecentlyDeletedOpen(), paused], [['Title a'], true, 1]);
  assert.equal(page.document.activeElement, heading, 'the list does not take the focus');
  assert.deepEqual([row().classList.contains('selected'), row().querySelector('.meeting-info').getAttribute('aria-current')], [false, null]);

  page.page.closeRecentlyDeleted();
  assert.deepEqual([page.view(), page.pane.className, row().classList.contains('selected')], [null, '', true]);
  page.page.closeRecentlyDeleted();
});

test('it opens from another tab, once', async () => {
  const page = await open({ isOpen: false });
  page.byId('history-tab').classList.remove('active');
  const tabs = [];
  page.page.activateTab = (tab) => { tabs.push(tab); page.byId('history-tab').classList.add('active'); };
  await page.page.openRecentlyDeleted();
  await page.page.openRecentlyDeleted();
  assert.deepEqual([tabs, page.all('.recently-deleted').length, page.main.listed], [['history'], 1, 2]);
});

test('Back to History closes it and gives the focus back to where it came from', async () => {
  const page = await open({ entries: [entry('a')], isOpen: false });
  const opener = page.document.createElement('button');
  page.byId('history-tab').append(opener);
  opener.focus();
  await page.page.openRecentlyDeleted();
  await page.press(page.button('Back to History'));
  assert.deepEqual([page.view(), page.document.activeElement === opener], [null, true]);
  page.byId('meeting-transcript').focus();
  await page.page.openRecentlyDeleted();
  await page.press(page.button('Back to History'));
  assert.equal(page.document.activeElement.id, 'meeting-search');
});

test('an entry shows its title and facts, and its buttons say what they are for', async () => {
  const page = await open({ entries: [entry('b', { daysLeft: 1 }), entry('a', { due: true, daysLeft: 0 })] });
  assert.deepEqual(page.titles(), ['Title b', 'Title a']);
  assert.match(page.facts()[0], /^14 Dec 2026 · 2:06 · .+ · 1 day left$/);
  assert.match(page.facts()[1], / · Due to be deleted$/);
  assert.deepEqual(page.all('.recently-deleted-row')[0].querySelectorAll('button').map((item) => [item.textContent, item.getAttribute('aria-label')]),
    [['Restore', 'Restore Title b'], ['Delete now', 'Delete Title b now']]);
  // Tab goes from top to bottom through every action and skips the titles.
  assert.deepEqual(page.all('button').map((item) => item.getAttribute('aria-label') || item.textContent), [
    'Back to History', 'Delete all', 'Restore Title b', 'Delete Title b now', 'Restore Title a', 'Delete Title a now',
  ]);
  assert.ok(page.all('.recently-deleted-title').every((item) => item.tabIndex === -1));
  page.all('.recently-deleted-row')[0].click();
  assert.deepEqual([page.main.calls, page.dialog()], [[], null], 'the row itself is no button');
});

test('a title is text, never HTML, in the row, the question and the message', async () => {
  const title = '<img src=x onerror=alert(1)>';
  const page = await open({ entries: [entry('a', { title })] });
  assert.deepEqual([page.titles(), page.view().querySelector('img')], [[title], null]);
  await page.press(page.button('Delete now'));
  assert.deepEqual([page.dialog().querySelector('h2').textContent, page.dialog().querySelector('img')], [`Delete "${title}" now?`, null]);
  await page.answer('delete');
  assert.deepEqual(page.said(), [['info', `“${title}” was deleted permanently.`]]);
});

test('without entries it says so, and offers nothing to delete', async () => {
  const page = await open();
  assert.equal(page.note().querySelector('h3').textContent, 'Nothing in Recently Deleted');
  assert.deepEqual([page.button('Delete all'), page.view().querySelector('.recently-deleted-intro').hidden], [undefined, true]);
});

test('a list of only unreadable entries is not empty, and has no actions', async () => {
  const page = await open({ unreadable: [broken('x')] });
  assert.equal(page.note(), null);
  assert.equal(page.view().querySelector('.recently-deleted-unreadable').textContent, '1 recording here cannot be read right now. It is kept.');
  assert.deepEqual(page.all('button').filter((item) => !item.hidden).map((item) => item.textContent), ['Back to History']);
  assert.match(page.view().querySelector('.recently-deleted-intro').textContent, /still use storage/);
});

test('a list that failed is neither empty nor a list, and can be asked for again', async () => {
  for (const reply of [{ success: false, code: 'RECENTLY_DELETED_UNAVAILABLE', message: 'raw' }, new Error('raw')]) {
    const page = await open({ reply });
    assert.equal(page.note().querySelector('h3').textContent, 'Recently Deleted could not be read');
    assert.doesNotMatch(page.view().textContent, /Nothing in Recently Deleted/);
    assert.equal(page.note().querySelector('.error-details-text').textContent, 'raw');
    assert.ok(page.note().querySelector('[role=alert]'));
    const before = page.note();
    await page.press(page.button('Retry'));
    assert.notEqual(page.note(), before, 'read out again');
    assert.equal(page.focus(), 'Retry');
    page.main.reply = list([entry('a')]);
    await page.press(page.button('Retry'));
    assert.deepEqual([page.titles(), page.focus()], [['Title a'], 'Recently Deleted']);
  }
});

test('an answer for an older list does not overwrite a newer one', async () => {
  const page = await open({ entries: [entry('a')] });
  const answers = [];
  page.main.answers.list = () => { const answer = defer(); answers.push(answer); return answer.promise; };
  void page.page.refreshRecentlyDeleted();
  void page.page.refreshRecentlyDeleted();
  answers[1].resolve(list([entry('new')]));
  await settle();
  answers[0].resolve(list([entry('old')]));
  await settle();
  assert.deepEqual(page.titles(), ['Title new']);
});

test('a list that was asked for before an action does not bring the entry back', async () => {
  const page = await open({ entries: [entry('a'), entry('b')] });
  const old = defer();
  const fresh = defer();
  const answers = [old, fresh];
  page.main.answers.list = () => answers.shift().promise;
  void page.page.refreshRecentlyDeleted();
  await page.press(page.named('Restore Title a'));
  assert.deepEqual(page.titles(), ['Title b'], 'gone at once');
  old.resolve(list([entry('a'), entry('b')]));
  await settle();
  assert.deepEqual(page.titles(), ['Title b']);
  fresh.resolve(list([entry('b'), entry('c')]));
  await settle();
  assert.deepEqual(page.titles(), ['Title b', 'Title c']);
});

test('Restore asks nothing, sends its token, reads History again and tells it', async () => {
  const page = await open({ entries: [entry('a'), entry('b')], meetings: [{ ...recording('1'), tag: 'call' }] });
  page.set({ activeHistoryTagFilter: 'call' });
  await page.press(page.named('Restore Title b'));
  assert.deepEqual(page.main.calls, [['restore', { token: 'b' }]]);
  assert.deepEqual([page.dialog(), page.main.historyReads, page.main.listed], [null, 1, 2]);
  assert.deepEqual(page.said(), [['success', '“Title b” was restored to History.']]);
  assert.deepEqual([page.page.isRecentlyDeletedOpen(), page.run('activeHistoryTagFilter'), page.titles()], [true, 'call', ['Title a']]);
});

test('a restore with new file names says so', async () => {
  const page = await open({ entries: [entry('a')] });
  page.main.answers.restore = () => ({ success: true, token: 'a', meetingId: '7', idChanged: true, filesRenamed: true, title: 'Budget' });
  await page.press(page.button('Restore'));
  assert.deepEqual(page.said(), [['success', '“Budget” was restored to History. Its files were renamed because the original names were already in use.']]);
});

test('the focus goes to the title of the next entry, then of the one before, then to the empty heading', async () => {
  const page = await open({ entries: [entry('a'), entry('b'), entry('c')] });
  const remove = async (name) => { await page.press(page.named(name)); await page.answer('delete'); };
  await remove('Delete Title b now');
  assert.deepEqual([page.focus(), page.document.activeElement.tagName], ['Title c', 'H3']);
  await page.press(page.named('Restore Title c'));
  assert.deepEqual([page.focus(), page.document.activeElement.tagName], ['Title a', 'H3']);
  await remove('Delete Title a now');
  assert.equal(page.focus(), 'Nothing in Recently Deleted');
});

test('with only unreadable entries left the focus goes to their line', async () => {
  const page = await open({ entries: [entry('a')], unreadable: [broken('x')] });
  await page.press(page.button('Restore'));
  assert.equal(page.focus(), '1 recording here cannot be read right now. It is kept.');
});

test('a person who went on to something else keeps the focus there', async () => {
  const page = await open({ entries: [entry('a'), entry('b')] });
  const reply = defer();
  page.main.answers.restore = () => reply.promise;
  await page.press(page.named('Restore Title a'));
  page.byId('meeting-search').focus();
  reply.resolve({ success: true, token: 'a', meetingId: 'id-a', idChanged: false, filesRenamed: false, title: 'Title a' });
  await settle();
  assert.equal(page.document.activeElement.id, 'meeting-search');
});

test('Delete now asks first, starts on Cancel, and a no changes nothing', async () => {
  const page = await open({ entries: [entry('a')] });
  const button = page.button('Delete now');
  await page.press(button);
  assert.deepEqual(page.dialog().querySelectorAll('button').map((item) => [item.textContent, item.className]),
    [['Cancel', 'btn btn-secondary'], ['Delete now', 'btn btn-danger']]);
  assert.equal(page.document.activeElement.textContent, 'Cancel');
  page.document.fire('keydown', { key: 'Escape' });
  await settle();
  assert.deepEqual([page.dialog(), page.main.calls, page.document.activeElement === button], [null, [], true]);
});

test('a question answers for the entry it named, also when the list changed under it', async () => {
  const page = await open({ entries: [entry('a'), entry('b')] });
  await page.press(page.named('Delete Title a now'));
  page.main.reply = list([entry('new'), entry('b'), entry('a', { daysLeft: 11 })]);
  await page.page.refreshRecentlyDeleted();
  assert.equal(page.focus(), 'Cancel', 'the list leaves the question alone');
  await page.answer('delete');
  assert.deepEqual(page.main.calls, [['delete', { token: 'a' }]]);
  assert.equal(page.focus(), 'Title b', 'the place it had when it was asked');

  await page.press(page.named('Delete Title b now'));
  page.main.reply = list([entry('new'), entry('b', { daysLeft: 11 })]);
  await page.page.refreshRecentlyDeleted();
  await page.answer('cancel');
  assert.equal(page.document.activeElement, page.named('Delete Title b now'), 'the button that was drawn again');
});

test('"Delete all" takes exactly the entries that the question named', async () => {
  const page = await open({ entries: [entry('a'), entry('b')], unreadable: [broken('x')] });
  await page.press(page.button('Delete all'));
  assert.equal(page.dialog().querySelector('h2').textContent, 'Delete 2 recordings now?');
  assert.deepEqual(page.dialog().querySelectorAll('p').map((item) => item.textContent),
    ['This deletes 2 recordings permanently. This cannot be undone.', '1 recording that cannot be read stays.']);
  assert.equal(page.document.activeElement.textContent, 'Cancel');
  page.main.reply = list([entry('new'), entry('a'), entry('b')], [broken('x')]);
  await page.page.refreshRecentlyDeleted();
  await page.answer('delete');
  assert.deepEqual(page.main.calls, [['deleteAll', { tokens: ['a', 'b'] }]]);
  assert.deepEqual([page.titles(), page.said()], [['Title new'], [['info', 'Deleted 2 recordings permanently.']]]);
});

test('what "Delete all" could not delete stays, and is counted by itself', async () => {
  const page = await open({ entries: [entry('a'), entry('b'), entry('c')] });
  page.main.answers.deleteAll = () => {
    page.main.reply = list([entry('c')]);
    return { success: true, deleted: ['a'], missing: ['b'], failed: [{ token: 'c', code: 'DELETE_FAILED', message: 'raw' }], filesLeft: 0 };
  };
  await page.press(page.button('Delete all'));
  await page.answer('delete');
  assert.deepEqual(page.said(), [['error', 'Deleted 1 recording permanently. 1 recording could not be deleted and is kept in Recently Deleted.']]);
  assert.deepEqual([page.main.toasts[0].details, page.titles(), page.focus()], ['Title c: raw', ['Title c'], 'Delete all']);
});

test('after "Delete all" the focus goes to the empty heading, and entries that were gone need no words', async () => {
  const page = await open({ entries: [entry('a')] });
  page.main.answers.deleteAll = () => { page.main.reply = list([]); return { success: true, deleted: [], missing: ['a'], failed: [], filesLeft: 0 }; };
  await page.press(page.button('Delete all'));
  await page.answer('delete');
  assert.deepEqual([page.said(), page.focus()], [[], 'Nothing in Recently Deleted']);
});

test('files that are still in use are told instead', async () => {
  const page = await open({ entries: [entry('a')] });
  page.main.answers.delete = () => { page.main.reply = list([]); return { success: true, token: 'a', filesLeft: 1 }; };
  await page.press(page.button('Delete now'));
  await page.answer('delete');
  assert.deepEqual(page.said(), [['info', 'Deleted. 1 file is in use and will be removed later.']]);
});

test('while an action runs no other starts, the rows stay readable, and its button keeps the focus', async () => {
  const page = await open({ entries: [entry('a'), entry('b')] });
  const reply = defer();
  page.main.answers.restore = () => reply.promise;
  const button = page.named('Restore Title a');
  await page.press(button);
  const actions = () => page.all('.recently-deleted-action');
  assert.deepEqual([button.disabled, button.getAttribute('aria-disabled'), page.document.activeElement === button], [false, 'true', true]);
  assert.ok(actions().every((item) => item === button || item.disabled));
  assert.deepEqual(page.titles(), ['Title a', 'Title b']);
  // A list that arrives meanwhile brings no button that works.
  page.main.reply = list([entry('new'), entry('a'), entry('b')]);
  await page.page.refreshRecentlyDeleted();
  for (const item of [button, ...actions()]) item.click();
  await settle();
  assert.deepEqual([page.main.calls.length, page.dialog(), page.document.activeElement === button], [1, null, true]);
  assert.equal(page.named('Restore Title new').disabled, true);

  reply.resolve({ success: false, code: 'FILE_IN_USE', message: 'raw' });
  await settle();
  assert.ok(actions().every((item) => !item.disabled && item.getAttribute('aria-disabled') === null));
});

test('a double click on Delete now asks one question and deletes once', async () => {
  const page = await open({ entries: [entry('a')] });
  page.button('Delete now').click();
  page.button('Delete now').click();
  await settle();
  assert.equal(page.document.body.querySelectorAll('.question-dialog').length, 1);
  assert.equal(page.document.activeElement.textContent, 'Cancel');
  await page.answer('delete');
  assert.deepEqual(page.main.calls, [['delete', { token: 'a' }]]);
});

test('a refusal keeps the row and the focus, and says that the recording is still there', async () => {
  const page = await open({ entries: [entry('a'), entry('b')] });
  page.main.answers.restore = () => ({ success: false, code: 'STORAGE_FULL', message: 'ENOSPC raw' });
  await page.press(page.named('Restore Title a'));
  assert.deepEqual(page.said(), [['error',
    'The disk is full. “Title a” was not restored. It is still in Recently Deleted. Free some space, then try again.']]);
  assert.equal(page.main.toasts[0].details, 'ENOSPC raw');
  assert.deepEqual([page.titles(), page.focus()], [['Title a', 'Title b'], 'Restore Title a']);

  page.main.answers.delete = () => ({ success: false, code: 'NEW_CODE', message: 'raw' });
  await page.press(page.named('Delete Title a now'));
  await page.answer('delete');
  assert.deepEqual(page.said()[1], ['error', '“Title a” could not be deleted. It is still in Recently Deleted. Try again.']);
  assert.deepEqual([page.titles(), page.focus()], [['Title a', 'Title b'], 'Delete Title a now']);
  assert.deepEqual(page.main.toasts.map((toast) => toast.open), [false, true], 'the first message is no longer true');

  page.main.answers.deleteAll = () => ({ success: false, code: 'QUIT_IN_PROGRESS', message: 'raw' });
  await page.press(page.button('Delete all'));
  await page.answer('delete');
  assert.deepEqual(page.said()[2], ['error', 'AvaNevis is closing. The recordings were not deleted. They are still in Recently Deleted.']);
  assert.deepEqual([page.titles(), page.focus()], [['Title a', 'Title b'], 'Delete all']);
});

test('an entry that is gone by itself is said to be gone, and hands the focus on', async () => {
  const page = await open({ entries: [entry('a'), entry('b')] });
  page.main.answers.restore = () => { page.main.reply = list([entry('b')]); return { success: false, code: 'ENTRY_NOT_FOUND', message: 'raw' }; };
  await page.press(page.named('Restore Title a'));
  assert.deepEqual(page.said(), [['error', '“Title a” is no longer in Recently Deleted. It may already have been restored or deleted.']]);
  assert.deepEqual([page.titles(), page.focus()], [['Title b'], 'Title b']);
});

test('after a call that broke off the list says what is known', async () => {
  const page = await open({ entries: [entry('a'), entry('b')] });
  page.main.answers.restore = () => { throw new Error('the process ended'); };
  await page.press(page.named('Restore Title a'));
  assert.deepEqual(page.said().at(-1), ['error', '“Title a” could not be restored. It is still in Recently Deleted. Try again.']);
  assert.equal(page.focus(), 'Restore Title a');
  page.main.answers.restore = () => { page.main.reply = list([entry('b')]); throw new Error('the process ended'); };
  await page.press(page.named('Restore Title a'));
  assert.deepEqual(page.said().at(-1), ['error', 'AvaNevis could not check whether “Title a” was restored. Look for it in History and in Recently Deleted.']);
  assert.deepEqual([page.titles(), page.focus(), page.main.historyReads], [['Title b'], 'Title b', 2]);
});

test('an action that ends after the view was closed is still told and leaves the page alone', async () => {
  const page = await open({ entries: [entry('a')] });
  const reply = defer();
  page.main.answers.restore = () => reply.promise;
  await page.press(page.button('Restore'));
  page.page.closeRecentlyDeleted();
  page.main.reply = list([]);
  reply.resolve({ success: true, token: 'a', meetingId: 'id-a', idChanged: false, filesRenamed: false, title: 'Title a' });
  await settle();
  assert.deepEqual([page.view(), page.said().length, page.main.listed], [null, 1, 2]);
  await page.page.openRecentlyDeleted();
  assert.equal(page.note().querySelector('h3').textContent, 'Nothing in Recently Deleted');
});

const element = (tag, classes, more = {}) => ({ tag, classes, states: [], ...more });

test('the details of the recording stay out of sight behind the view, whatever its scripts set', () => {
  const pane = element('main', ['history-content', 'shows-recently-deleted']);
  assert.equal(getStyle(element('div', ['meeting-details'], { parent: pane })).display, 'none !important');
  assert.equal(getStyle(element('div', ['empty-state'], { parent: pane })).display, 'none !important');
  assert.notEqual(getStyle(element('section', ['recently-deleted'], { parent: pane })).display, 'none !important');
  assert.equal(getStyle(element('div', ['meeting-details'], { parent: element('main', ['history-content']) })).display, 'flex');
});

test('a row wraps its long title, and moves both buttons below together', () => {
  const row = getStyle(element('li', ['recently-deleted-row']));
  assert.deepEqual([row['min-height'], row['flex-wrap']], ['58px', 'wrap']);
  const actions = getStyle(element('div', ['recently-deleted-actions']));
  assert.deepEqual([actions.display, actions.gap, actions['flex-wrap']], ['flex', '8px', undefined]);
  const title = getStyle(element('h3', ['recently-deleted-title']));
  assert.deepEqual([title['overflow-wrap'], title['font-size'], title['font-weight'], title['white-space']], ['anywhere', '13px', '600', undefined]);
  assert.equal(getStyle(element('h2', ['recently-deleted-heading']))['font-size'], '18px');
});
