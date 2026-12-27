'use strict';

// Chat on the real page scripts: which chat is shown, where the page stands, what has the keyboard.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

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
