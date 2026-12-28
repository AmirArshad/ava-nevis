'use strict';

// Chat on the real page scripts: which chat is shown, where the page stands, what has the keyboard.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');
const { readRendererFile } = require('./renderer-source-helpers');

const ALL = { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
const thread = (id, extra = {}) => ({ id, title: `Chat ${id}`, scope: ALL, modelId: null, updatedAt: '2026-12-27T10:00:00Z', messages: [], ...extra });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

/** Opens Chat with the chats a and b. `calls` lists the changes main was asked for. */
function openChat({ electronAPI = {}, meetings = [{ id: '7', title: 'Standup' }], globals = {}, threads = [thread('a'), thread('b')] } = {}) {
  const calls = [];
  const toasts = [];
  const record = (name, answer) => async (...args) => { calls.push([name, ...plain(args)]); return answer(...args); };
  const listeners = {};
  const loaded = loadRendererPage({
    globals: { requestAnimationFrame: (run) => { run(); return 0; }, ...globals },
    electronAPI: {
      listChatThreads: async () => ({ threads }),
      getChatThread: async (id) => ({ thread: threads.find((item) => item.id === id) || null }),
      getHistoryQaEligibility: async () => ({ eligible: true }),
      getHistoryQaModelState: async () => ({ status: 'unloaded' }),
      getAiAddonStatus: async () => ({}),
      askHistory: record('ask', () => new Promise(() => {})),
      deleteChatThread: record('delete', () => ({ deleted: true })),
      renameChatThread: record('rename', () => ({})),
      updateChatThreadScope: record('scope', (id, scope) => ({ thread: { ...threads.find((item) => item.id === id), scope } })),
      onHistoryQaProgress: (listener) => { listeners.progress = listener; return () => {}; },
      ...electronAPI,
    },
  });
  const { page, run, set, byId, document } = loaded;
  page.showAppToast = (message, tone) => { toasts.push([tone, message]); };
  page.isChatModelEligible = () => true;
  set({ meetings });
  run("chatState.eligibility = { eligible: true }");
  page.setupChatWorkspace();
  const contain = (outer, ...inner) => inner.forEach((id) => byId(outer).append(byId(id)));
  contain('chat-composer-dock', 'chat-input', 'chat-send-btn', 'chat-scope-btn');
  contain('chat-sidebar', 'chat-sidebar-toggle', 'chat-thread-search', 'chat-thread-list');
  const scroll = byId('chat-stream-scroll');
  Object.assign(scroll, { clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });
  return { ...loaded, calls, toasts, listeners, scroll, input: byId('chat-input'), list: byId('chat-thread-list'), document };
}

const talk = (id) => thread(id, {
  messages: [
    { id: `${id}1`, role: 'user', content: 'What was decided?' },
    { id: `${id}2`, role: 'assistant', status: 'answered', content: 'Ship it.', citations: [{ evidenceId: 'E1', meetingId: '7', meetingTitle: 'Standup', excerpt: 'Ship it.' }] },
  ],
});

test('new text moves the page only when the person is at the end of the conversation', async () => {
  const { page, scroll, listeners, run } = openChat({ threads: [talk('a'), talk('b')] });
  await page.selectChatThread('a');
  assert.equal(scroll.scrollTop, 2000, 'an opened chat starts at its end');
  void page.sendChatQuestionText('And then?');
  const piece = (text) => listeners.progress({ threadId: 'a', phase: 'streaming', draftMarkdown: text });

  // At the end the page follows.
  Object.assign(scroll, { scrollHeight: 2400 });
  piece('One');
  piece('One two');
  assert.equal(scroll.scrollTop, 2400);

  // Scrolled up to read, it stays, for a new piece and for a full draw.
  scroll.scrollTop = 300;
  scroll.fire('scroll');
  scroll.scrollHeight = 2600;
  piece('One two three');
  assert.equal(scroll.scrollTop, 300);
  page.renderChatStream();
  assert.equal(scroll.scrollTop, 300);

  // A hidden page has no height and must not count as the end.
  Object.assign(scroll, { clientHeight: 0, scrollHeight: 0, scrollTop: 0 });
  scroll.fire('scroll');
  assert.equal(run('chatState.followsEnd'), false);
  Object.assign(scroll, { clientHeight: 500, scrollHeight: 2600, scrollTop: 300 });

  // Back at the end it follows again, and another chat opens at its end.
  scroll.scrollTop = 2090;
  scroll.fire('scroll');
  piece('One two three four');
  assert.equal(scroll.scrollTop, 2600);
  scroll.scrollTop = 0;
  scroll.fire('scroll');
  await page.selectChatThread('b');
  assert.equal(scroll.scrollTop, 2600);
});

test('a question that is sent moves the page to the end', async () => {
  const { page, scroll } = openChat({ threads: [talk('a')] });
  await page.selectChatThread('a');
  scroll.scrollTop = 0;
  scroll.fire('scroll');
  void page.sendChatQuestionText('And then?');
  assert.equal(scroll.scrollTop, 2000);
});

test('opened sources stay open when the conversation is drawn again', async () => {
  const { page, byId } = openChat({ threads: [talk('a')] });
  await page.selectChatThread('a');
  const drawer = () => byId('chat-messages').querySelector('.chat-sources-drawer');
  assert.equal(drawer().open, false);
  drawer().open = true;
  page.renderChatStream();
  assert.equal(drawer().open, true);
});

test('when the chats cannot be read, the page says so and the list does not say that there are none', async () => {
  let broken = true;
  const { page, list, toasts } = openChat({ threads: [], electronAPI: { listChatThreads: async () => { if (broken) throw new Error('no answer'); return { threads: [] }; } } });
  const text = 'Your chats could not be loaded. Open Chat again to try once more.';
  page.activateTab('chat');
  await settle();
  await settle();
  assert.deepEqual(toasts, [['error', text]]);
  assert.equal(list.textContent, text);
  await page.startNewChatThread();
  assert.equal(list.textContent, text, 'also after the list is drawn again');
  broken = false;
  page.activateTab('chat');
  await settle();
  await settle();
  assert.equal(list.textContent, 'No conversations yet');
});

test('opening another chat closes the scope window, so its choice cannot reach that chat', async () => {
  for (const leave of ['selectChatThread', 'startNewChatThread']) {
    const { page, run, byId } = openChat();
    await page.selectChatThread('a');
    page.toggleChatScopePopover(true);
    assert.equal(byId('chat-scope-popover').hidden, false);
    await page[leave](leave === 'selectChatThread' ? 'b' : undefined);
    assert.equal(run('chatState.popoverOpen'), false, leave);
    assert.equal(byId('chat-scope-popover').hidden, true, leave);
  }
});

test('a model change that ends after the chat changed does not bring the old chat back', async () => {
  const stored = deferred();
  const models = ['m1', 'm2'].map((modelId) => ({ modelId, modelName: modelId, installed: true, setupComplete: true, status: 'ready' }));
  const { page, run, byId, document } = openChat({ electronAPI: { updateChatThreadModel: ({ threadId }) => (threadId === 'a' ? stored.promise : { thread: thread('b', { modelId: 'm1' }) }) } });
  page.Option = function Option(text, value) { return Object.assign(document.createElement('option'), { textContent: text, value }); };
  const select = byId('chat-model-select');
  select.add = (option) => select.append(option);
  page.__status = { summaryLibrary: { defaultModelId: 'm1', models } };
  run('aiAddonStatusSnapshot = __status');
  await page.selectChatThread('a');
  select.value = 'm2';
  const change = select.onchange();
  await page.selectChatThread('b');
  stored.resolve({ thread: thread('a', { modelId: 'm2' }) });
  await change;
  assert.equal(run('chatState.activeThread.id'), 'b');
  assert.equal(page.chatThreadDetailPending(), false, 'Send stays free');

  // Without a change of chat the answer is used.
  await select.onchange();
  assert.equal(run('chatState.activeThread.modelId'), 'm1');
});

test('the end of an answer takes the keyboard only when no other field has it', async () => {
  for (const [field, expected] of [['chat-thread-search', 'chat-thread-search'], ['chat-send-btn', 'chat-input'], [null, 'chat-input']]) {
    const answer = deferred();
    const { page, byId, document } = openChat({ electronAPI: { askHistory: () => answer.promise } });
    await page.selectChatThread('a');
    const sending = page.sendChatQuestionText('What now?');
    if (field) byId(field).focus(); else document.activeElement = document.body;
    answer.resolve({ thread: talk('a') });
    await sending;
    assert.equal(document.activeElement.id, expected);
  }
});

/** Everything that the page gives a screen reader to say about answers, in order. */
function hearAnswers({ run }) {
  const heard = [];
  const live = run('chatAnnouncer');
  const replaceChildren = live.replaceChildren;
  live.replaceChildren = (...nodes) => { replaceChildren(...nodes); if (live.textContent) heard.push(live.textContent); };
  return heard;
}

test('a finished answer is read out once, and its pieces, a redraw and another chat are not', async () => {
  assert.match(readRendererFile('index.html'), /id="chat-messages" role="log" aria-live="off"/, 'a redraw of the conversation says nothing');
  const answer = deferred();
  const chatPage = openChat({ threads: [talk('a'), talk('b')], electronAPI: { askHistory: () => answer.promise } });
  const { page, listeners } = chatPage;
  const heard = hearAnswers(chatPage);
  assert.equal(chatPage.run('chatAnnouncer').getAttribute('role'), 'status');
  await page.selectChatThread('a');
  const sending = page.sendChatQuestionText('What now?');
  listeners.progress({ phase: 'generating', threadId: 'a', draftMarkdown: 'We' });
  listeners.progress({ phase: 'generating', threadId: 'a', draftMarkdown: 'We **ship** on' });
  assert.deepEqual(heard, []);
  const messages = [...talk('a').messages, { id: 'a3', role: 'user', content: 'What now?' },
    { id: 'a4', role: 'assistant', status: 'answered', content: 'We ship on Monday.', leftOutLines: 1 }];
  answer.resolve({ thread: thread('a', { messages }) });
  await sending;
  assert.equal(heard.length, 1);
  assert.match(heard[0], /^We ship on Monday\.\s+Part of this answer was left out/);
  page.renderChatStream();
  await page.initChatTab();
  await page.selectChatThread('b');
  await page.selectChatThread('a');
  await page.startNewChatThread();
  assert.equal(heard.length, 1);
  assert.equal(chatPage.run('chatAnnouncer').textContent, '', 'the text of the chat that was left is gone');
});

test('the same answer to a second question is read out again', async () => {
  const chatPage = openChat({ electronAPI: { askHistory: async () => ({ thread: talk('a') }) } });
  const heard = hearAnswers(chatPage);
  await chatPage.page.selectChatThread('a');
  await chatPage.page.sendChatQuestionText('What was decided?');
  await chatPage.page.sendChatQuestionText('What was decided?');
  assert.deepEqual(heard, ['Ship it.', 'Ship it.']);
});

test('a question without an answer is read out as such, and an answer in a chat that is not shown is not', async () => {
  const ask = async ({ message, during = async () => {} }) => {
    const answer = deferred();
    const chatPage = openChat({ electronAPI: { askHistory: () => answer.promise } });
    const heard = hearAnswers(chatPage);
    await chatPage.page.selectChatThread('a');
    const sending = chatPage.page.sendChatQuestionText('What now?');
    await during(chatPage);
    if (message instanceof Error) answer.reject(message);
    else answer.resolve({ thread: thread('a', { messages: [{ role: 'user', content: 'What now?' }, message] }) });
    await sending;
    return { heard, toasts: chatPage.toasts };
  };
  const nothing = await ask({ message: { role: 'assistant', status: 'verification_failed', content: 'raw text' } });
  assert.equal(nothing.heard.length, 1);
  assert.match(nothing.heard[0], /^Couldn’t verify sources for this answer\..*Try again\.$/s);
  const answered = { role: 'assistant', status: 'answered', content: 'Ship it.' };
  assert.deepEqual((await ask({ message: answered, during: ({ page }) => page.selectChatThread('b') })).heard, []);
  assert.deepEqual((await ask({ message: answered, during: async ({ scroll }) => { scroll.clientHeight = 0; } })).heard, []);
  // The short message says these, with its own live region, so the answer region stays silent.
  assert.deepEqual(await ask({ message: new Error('Response generation was stopped.') }), { heard: [], toasts: [['info', 'Response generation stopped.']] });
  const failed = await ask({ message: new Error('boom') });
  assert.deepEqual([failed.heard, failed.toasts], [[], [['error', 'Chat could not answer. Ask again.']]]);
});

test('a chat list that closes hands the keyboard to the button that opens it', async () => {
  const { page, byId, document } = openChat({ globals: { innerWidth: 1200 } });
  byId('chat-sidebar-toggle').focus();
  byId('chat-sidebar-toggle').click();
  assert.equal(document.activeElement.id, 'chat-sidebar-open-btn');
  byId('chat-sidebar-open-btn').click();
  assert.equal(document.activeElement.id, 'chat-sidebar-toggle');
  // The narrow page shows the list as a drawer, which closes when a chat was chosen.
  page.openChatMobileSidebar(byId('chat-sidebar-open-btn'));
  byId('chat-thread-search').focus();
  page.closeChatMobileSidebar();
  assert.equal(document.activeElement.id, 'chat-sidebar-open-btn');
  byId('chat-input').focus();
  page.closeChatMobileSidebar();
  assert.equal(document.activeElement.id, 'chat-input');
});

test('a chat is deleted only after a yes', async () => {
  for (const answer of [false, true]) {
    const { page, calls } = openChat({ globals: { confirm: () => answer } });
    await page.selectChatThread('a');
    await page.deleteChatThreadWithConfirm('b', 'Chat b');
    assert.deepEqual(calls, answer ? [['delete', 'b']] : []);
  }
});

test('a list that is drawn during a rename keeps the field, and the end of the rename draws it', async () => {
  const { page, run, list, calls } = openChat();
  await page.refreshChatThreadList();
  const renameButton = (index) => list.querySelectorAll('.chat-thread-action-btn').filter((button) => button.title === 'Rename chat')[index];
  renameButton(0).click();
  const field = list.querySelector('.chat-thread-rename-input');
  field.value = 'Half typ';
  await page.refreshChatThreadList();
  await page.selectChatThread('b');
  assert.equal(list.querySelector('.chat-thread-rename-input') === field, true);
  assert.deepEqual(calls, []);
  field.value = 'Half typed, now done';
  field.parentElement.fire('submit');
  await settle();
  await settle();
  assert.deepEqual(calls, [['rename', 'a', 'Half typed, now done']]);
  assert.equal(list.querySelector('.chat-thread-rename-input'), null);

  // Another rename may start while the first name is still being stored.
  run("chatState.editingThreadId = 'a'");
  page.renderChatThreadSidebar();
  run("chatState.editingThreadId = 'b'");
  page.renderChatThreadSidebar();
  assert.equal(list.querySelector('.chat-thread-rename-input').value, 'Chat b');
});

test('a question keeps its lines, also after a failure', async () => {
  const asked = [];
  const { page, input } = openChat({ electronAPI: { askHistory: async ({ question }) => { asked.push(question); throw new Error('no answer'); } } });
  await page.selectChatThread('a');
  const text = 'Why does this fail?\n  const a = 1;\n\n- one';
  input.value = `\n${text}\n`;
  await page.sendCurrentChatQuestion();
  assert.deepEqual(asked, [text]);
  assert.equal(input.value, text);
  input.value = ' \n ';
  await page.sendCurrentChatQuestion();
  assert.equal(asked.length, 1, 'only blank lines are no question');
});

test('the scope window and the chat list say what is chosen, and Apply gives the keyboard back', async () => {
  for (const [scope, chosen] of [[ALL, 'all'], [{ ...ALL, type: 'selected_meetings', meetingIds: ['7'] }, 'selected'], [{ ...ALL, type: 'none' }, 'none']]) {
    const { page, byId, document, list } = openChat({ threads: [thread('a', { scope }), thread('b')], meetings: [{ id: '7', title: 'جلسه 2' }] });
    await page.refreshChatThreadList();
    await page.selectChatThread('a');
    assert.deepEqual(list.querySelectorAll('.chat-thread-select-btn').map((button) => button.getAttribute('aria-current')), ['true', null]);
    byId('chat-scope-btn').click();
    const pressed = () => ['all', 'selected', 'none'].filter((name) => byId(`chat-scope-${name}-btn`).getAttribute('aria-pressed') === 'true');
    assert.deepEqual(pressed(), [chosen]);
    assert.equal(document.activeElement.id, `chat-scope-${chosen}-btn`);
    if (chosen === 'selected') assert.equal(byId('chat-scope-meetings-list').querySelector('.chat-scope-meeting-title').getAttribute('dir'), 'auto');
    byId('chat-scope-none-btn').click();
    assert.deepEqual(pressed(), ['none']);
    // Hiding the window takes the focus from its button.
    document.activeElement = document.body;
    byId('chat-scope-apply-btn').click();
    await settle();
    await settle();
    assert.equal(document.activeElement.id, 'chat-scope-btn');
  }
});

/** Chat about four recordings, of which only 7 is there. `reply` is what Recently Deleted holds. */
async function openChatWithDeleted({ reply = null } = {}) {
  let list = async () => [{ id: '7', title: 'Standup' }, { id: '8', title: 'Lunch' }];
  const scope = { ...ALL, type: 'selected_meetings', meetingIds: ['gone', '7', 'lost', 'kept'] };
  const view = openChat({ meetings: [], threads: [thread('a', { scope })], electronAPI: { listMeetings: () => list() } });
  const { page, byId, run, set, document } = view;
  byId('chat-scope-popover').append(byId('chat-scope-meeting-filter'), byId('chat-scope-meetings-list'));
  document.querySelector = (selector) => (selector.startsWith('#chat-scope-popover ')
    ? byId('chat-scope-popover').querySelector(selector.split(' ').at(-1)) : document.body.querySelector(selector));
  page.renderMeetingList = () => {};
  page.renderActivityList = () => {};
  if (reply) { set({ __reply: reply }); run('recentlyDeleted.reply = __reply'); }
  await page.refreshChatThreadList();
  await page.selectChatThread('a');
  return {
    ...view,
    load: async (next) => { list = next; await page.loadMeetingHistory(); },
    label: () => byId('chat-scope-btn-label').textContent,
    rows: () => byId('chat-scope-meetings-list').children.map((row) => row.textContent),
    removes: () => byId('chat-scope-meetings-list').querySelectorAll('.chat-scope-remove-btn'),
    ids: () => plain(run('chatState.scopeDraft.meetingIds')),
  };
}

test('a chat calls recordings deleted only after the list was read, and a restored one counts again', async () => {
  const { load, label, rows, list, byId, calls } = await openChatWithDeleted();
  assert.equal(label(), '4 recordings', 'the list was never read');
  byId('chat-scope-btn').click();
  assert.deepEqual(rows(), ['No matching recordings']);
  await load(async () => { throw new Error('locked'); });
  assert.equal(label(), '4 recordings');
  await load(async () => [{ id: '7', title: 'Standup' }]);
  assert.equal(label(), '1 recording · 3 deleted');
  assert.match(list.textContent, /1 recording · 3 deleted/);
  assert.deepEqual(rows(), ['Deleted recording 1Remove', 'Deleted recording 2Remove', 'Deleted recording 3Remove', 'Standup']);
  await load(async () => { throw new Error('locked'); });
  assert.deepEqual([label(), rows().length], ['4 recordings', 1], 'the old list proves nothing');
  await load(async () => [{ id: '7', title: 'Standup' }, { id: 'lost', title: 'Found again' }]);
  assert.equal(label(), '2 recordings · 2 deleted');
  assert.deepEqual(rows(), ['Deleted recording 1Remove', 'Deleted recording 3Remove', 'Standup', 'Found again']);
  assert.deepEqual(byId('chat-scope-meetings-list').querySelectorAll('input').map((box) => box.checked), [true, true]);
  assert.deepEqual(calls, [], 'nothing was stored');
});

test('Remove takes one deleted recording out, Apply stores it, and the last one never means all recordings', async () => {
  const reply = { success: true, unreadable: [], entries: [{ token: 't', recordingId: 'lost', title: 'Budget' }] };
  const view = await openChatWithDeleted({ reply });
  const { load, rows, removes, ids, byId, document, calls } = view;
  await load(async () => [{ id: '7', title: 'Standup' }]);
  byId('chat-scope-btn').click();
  assert.deepEqual(rows(), ['Deleted recording 1Remove', 'BudgetDeletedRemove', 'Deleted recording 2Remove', 'Standup']);
  assert.deepEqual(removes().map((button) => button.getAttribute('aria-label')),
    ['Remove deleted recording 1 from chat', 'Remove "Budget" from chat', 'Remove deleted recording 2 from chat']);

  const filter = byId('chat-scope-meeting-filter');
  filter.value = 'nothing like it';
  filter.fire('input');
  assert.equal(rows().length, 4, 'deleted ones stay in reach during a search');
  assert.equal(rows().at(-1), 'No matching recordings');

  removes()[1].click();
  assert.deepEqual(ids(), ['gone', '7', 'kept']);
  assert.equal(document.activeElement === removes()[1], true);
  assert.equal(removes()[1].getAttribute('aria-label'), 'Remove deleted recording 2 from chat', 'the numbers stay');
  assert.equal(byId('chat-scope-popover').querySelector('.chat-scope-live').textContent, 'Removed from selection');
  removes()[1].click();
  assert.equal(document.activeElement === removes()[0], true);
  assert.deepEqual(calls, []);
  removes()[0].click();
  assert.equal(document.activeElement === filter, true);
  filter.value = '';
  filter.fire('input');
  const box = byId('chat-scope-meetings-list').querySelector('input');
  assert.equal(box.checked, true);
  box.checked = false;
  box.fire('change');
  byId('chat-scope-apply-btn').click();
  await settle();
  assert.deepEqual(calls, [['scope', 'a', { ...ALL, type: 'selected_meetings', meetingIds: [] }]]);
});

/** What main answers about the library: damaged, or in order. */
const library = (damaged) => ({ captures: [], missingAudio: [], keptInDoubt: null, leftOut: [], damagedList: damaged ? { current: { copied: true, recordingsKept: 1 }, copies: [] } : null });

test('while the list is damaged a chosen recording that is not in it is only not available, and cannot be removed', async () => {
  const reply = { success: true, unreadable: [], entries: [{ token: 't', recordingId: 'lost', title: 'Budget' }] };
  let damaged = true;
  const { page, load, label, rows, removes, ids, list, byId, document, calls } = await openChatWithDeleted({ reply });
  page.electronAPI.getLibraryAttention = async () => library(damaged);
  await load(async () => [{ id: '7', title: 'Standup' }]);
  await page.refreshHistoryAttention();
  byId('chat-scope-btn').click();
  assert.equal(label(), '1 recording · 3 not available right now');
  assert.match(list.textContent, /1 recording · 3 not available right now/);
  assert.deepEqual(rows(), ['Recording 1Not available right now', 'BudgetNot available right now', 'Recording 2Not available right now', 'Standup']);
  assert.equal(removes().length, 0);

  // In order again: what is gone is deleted, as before.
  damaged = false;
  await page.refreshHistoryAttention();
  assert.equal(label(), '1 recording · 3 deleted');
  assert.deepEqual(rows(), ['Deleted recording 1Remove', 'BudgetDeletedRemove', 'Deleted recording 2Remove', 'Standup']);

  // Damaged while the keyboard is on Remove: the focus stays in the window.
  removes()[0].focus();
  damaged = true;
  await page.refreshHistoryAttention();
  assert.equal(document.activeElement === byId('chat-scope-meeting-filter'), true);
  assert.deepEqual([ids(), calls], [['gone', '7', 'lost', 'kept'], []], 'nothing was taken out or stored');
});

test('until main has said once whether the list is damaged, nothing is called deleted, and a failed check says nothing new', async () => {
  const { page, load, label } = await openChatWithDeleted();
  let answer;
  page.electronAPI.getLibraryAttention = () => new Promise((resolve, reject) => { answer = { resolve, reject }; });
  let asked = page.refreshHistoryAttention();
  await load(async () => [{ id: '7', title: 'Standup' }]);
  assert.equal(label(), '4 recordings');
  answer.resolve(library(true));
  await asked;
  assert.equal(label(), '1 recording · 3 not available right now');

  asked = page.refreshHistoryAttention();
  answer.reject(new Error('busy'));
  await asked;
  assert.equal(label(), '1 recording · 3 not available right now', 'what was known before still counts');
  await load(async () => { throw new Error('locked'); });
  assert.equal(label(), '4 recordings');

  // Without any answer the list itself is all that is known.
  const other = await openChatWithDeleted();
  other.page.electronAPI.getLibraryAttention = async () => { throw new Error('busy'); };
  await other.page.refreshHistoryAttention();
  await other.load(async () => [{ id: '7', title: 'Standup' }]);
  assert.equal(other.label(), '1 recording · 3 deleted');
});

/* The new chat: its text, its recordings and its model */

const NONE = { ...ALL, type: 'none' };
const ONE = { ...ALL, type: 'selected_meetings', meetingIds: ['7'] };

/** Chat whose questions wait in `asks` until the test answers them, and whose list holds what was made. */
function openWaitingChat(extra = {}) {
  const asks = [];
  const threads = [thread('a'), thread('b')];
  const view = openChat({
    threads,
    ...extra,
    electronAPI: {
      askHistory: (request) => { const answer = deferred(); asks.push({ ...plain(request), ...answer }); return answer.promise; },
      createChatThread: async ({ title, scope }) => { const made = thread(`made${threads.length}`, { title, scope: plain(scope), messageCount: 0 }); threads.push(made); return { thread: made }; },
      ...extra.electronAPI,
    },
  });
  const { page, byId, input } = view;
  page.initChatTab = async () => {};
  page.activateTab = () => {};
  return {
    ...view, asks, threads,
    newChat: async () => { byId('chat-new-thread-btn').click(); await settle(); },
    send: async (text = input.value) => { input.value = text; byId('chat-send-btn').click(); await settle(); },
    fail: async () => { asks.at(-1).reject(new Error('The model quit.')); await settle(); },
    answer: async () => { const made = thread(`made${threads.length}`, { scope: asks.at(-1).scope }); threads.push(made); asks.at(-1).resolve({ thread: made }); await settle(); },
    type: (text) => { input.value = text; },
  };
}

test('New chat goes back to a question that failed, also when it is pressed twice', async () => {
  for (const [scope, next] of [[NONE, 'And when?'], [ONE, '']]) {
    const chat = openWaitingChat();
    await chat.page.applyChatScope(scope);
    chat.run("chatState.pendingModelId = 'second-model'");
    await chat.send('Who decided?');
    chat.type(next);
    await chat.newChat();
    await chat.page.selectChatThread('b');
    await chat.newChat();
    await chat.newChat();
    await chat.page.selectChatThread('b');
    await chat.fail();
    assert.equal(chat.input.value, '', 'the open chat is left alone');
    await chat.newChat();
    assert.equal(chat.input.value, ['Who decided?', next].filter(Boolean).join('\n'));
    await chat.send();
    assert.deepEqual(chat.asks.map((ask) => ask.scope), [scope, scope]);
    assert.deepEqual(chat.asks.map((ask) => ask.threadModelId), ['second-model', 'second-model']);
  }
});

test('New chat keeps text that was not sent, and an empty one starts with all recordings', async () => {
  const chat = openWaitingChat();
  await chat.page.applyChatScope(ONE);
  chat.type('Half a question');
  await chat.newChat();
  assert.deepEqual([chat.input.value, plain(chat.run('chatState.pendingScope'))], ['Half a question', ONE]);
  await chat.page.selectChatThread('a');
  await chat.newChat();
  assert.deepEqual([chat.input.value, plain(chat.run('chatState.pendingScope'))], ['Half a question', ONE]);
  chat.type('  ');
  await chat.newChat();
  assert.deepEqual(plain(chat.run('chatState.pendingScope')), ALL);
});

test('after an answer that came while another chat was open, New chat starts fresh', async () => {
  const chat = openWaitingChat();
  await chat.page.applyChatScope(NONE);
  chat.run("chatState.pendingModelId = 'second-model'");
  await chat.send('Hello?');
  await chat.page.selectChatThread('b');
  await chat.answer();
  await chat.newChat();
  assert.equal(chat.run('chatState.pendingModelId'), null);
  await chat.send('What was decided?');
  assert.deepEqual([chat.asks[1].scope, chat.asks[1].threadModelId, chat.asks[1].threadId], [ALL, undefined, null]);
});

test('"Ask in Chat" searches its recording and leaves a waiting question of the new chat as it was', async () => {
  const chat = openWaitingChat();
  await chat.page.applyChatScope(NONE);
  await chat.send('Hello?');
  await chat.page.openHistoryMeetingInChat('7');
  chat.type('About this one');
  await chat.fail();
  assert.equal(chat.input.value, 'About this one');
  await chat.send();
  assert.deepEqual([chat.asks[1].scope, chat.asks[1].threadId], [ONE, 'made2']);
  await chat.fail();
  await chat.newChat();
  assert.equal(chat.input.value, 'Hello?');
  await chat.send();
  assert.deepEqual(chat.asks[2].scope, NONE);
});

test('in any order of steps no text gets out of reach and no second try searches more', async () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    let state = seed;
    const pick = (count) => { state = (state * 48271) % 2147483647; return state % count; };
    const chat = openWaitingChat();
    const written = new Set();
    const firstScope = new Map();
    const trail = [];
    let waiting = false;
    for (let step = 0; step < 14; step += 1) {
      const name = ['new', 'open', 'history', 'type', 'send', 'send', 'fail', 'fail', 'answer', 'scope'][pick(10)];
      trail.push(name);
      if (name === 'new') await chat.newChat();
      if (name === 'open') await chat.page.selectChatThread(['a', 'b'][pick(2)]);
      if (name === 'history') await chat.page.openHistoryMeetingInChat('7');
      if (name === 'type') { const text = `text${step}`; written.add(text); chat.type(`${chat.input.value} ${text}`.trim()); }
      if (name === 'scope' && !chat.input.value && !waiting) await chat.page.applyChatScope([NONE, ONE][pick(2)]);
      if (name === 'send' && !waiting && chat.input.value) {
        await chat.send();
        waiting = true;
        for (const text of chat.asks.at(-1).question.match(/text\d+/g)) {
          const scope = JSON.stringify(chat.asks.at(-1).scope);
          if (!firstScope.has(text)) firstScope.set(text, scope);
          assert.equal(scope, firstScope.get(text), `seed ${seed}: ${trail}`);
        }
      }
      if (name === 'fail' && waiting) { await chat.fail(); waiting = false; }
      if (name === 'answer' && waiting) {
        chat.asks.at(-1).question.match(/text\d+/g).forEach((text) => written.delete(text));
        const { threadId } = chat.asks.at(-1);
        if (threadId) { chat.asks.at(-1).resolve({ thread: chat.threads.find(({ id }) => id === threadId) }); await settle(); } else await chat.answer();
        waiting = false;
      }
    }
    if (waiting) await chat.fail();
    // Everything that a person can open: the new chat and each chat of the list.
    const found = [chat.input.value];
    await chat.newChat();
    found.push(chat.input.value);
    for (const { id } of chat.threads) { await chat.page.selectChatThread(id); found.push(chat.input.value); }
    for (const text of written) assert.ok(found.some((value) => value.split(/\s/).includes(text)), `seed ${seed}: ${text} after ${trail}`);
  }
});

test('a question over the limit stays in the field, by Enter and by the button', async () => {
  const chat = openWaitingChat();
  const limit = require('../../src/renderer/chat-helpers').MAX_QUESTION_CHARS;
  assert.equal(chat.input.maxLength, limit);
  const long = 'a'.repeat(limit - 1);
  await chat.send(long);
  chat.type('next');
  await chat.fail();
  const both = `${long}\nnext`;
  assert.equal(chat.input.value, both);
  await chat.send();
  chat.input.fire('keydown', { key: 'Enter' });
  await settle();
  assert.deepEqual([chat.asks.length, chat.input.value], [1, both]);
  const sentence = 'A question can have up to 2,000 characters, and this one has 2,004. Shorten it, then send it again.';
  assert.deepEqual(chat.toasts.slice(-2), [['error', sentence], ['error', sentence]]);
  // Spaces around it do not count, because they are not sent.
  await chat.send(`  ${'b'.repeat(limit)}\n`);
  assert.equal(chat.asks[1].question.length, limit);
});

test('the model of a chat cannot be changed while the chat still loads', async () => {
  const detail = deferred();
  const chat = openWaitingChat({
    globals: { Option: function Option(text, value) { return Object.assign(this, { text, value, remove() {} }); } },
    electronAPI: { getChatThread: () => detail.promise },
  });
  const model = (modelId) => ({ modelId, modelName: modelId, installed: true, setupComplete: true, status: 'ready' });
  chat.set({ aiAddonStatusSnapshot: { summaryLibrary: { defaultModelId: 'main', models: [model('main'), model('second')] } } });
  const picker = chat.byId('chat-model-select');
  picker.add = (option) => { picker.append(option); };
  chat.page.renderChatOnboardingAndComposer();
  assert.equal(picker.disabled, false);
  const loading = chat.page.selectChatThread('a');
  assert.equal(picker.disabled, true);
  picker.value = 'second';
  await picker.onchange();
  assert.equal(picker.value, '');
  detail.resolve({ thread: thread('a') });
  await loading;
  assert.equal(picker.disabled, false);
  await chat.newChat();
  await chat.send('What was decided?');
  assert.equal(chat.asks[0].threadModelId, undefined);
});
