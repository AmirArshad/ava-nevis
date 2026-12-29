'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource, readRendererFile } = require('./renderer-source-helpers');
const { loadRendererPage } = require('./renderer-page-helpers');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** The Chat code from chatState up to setupChatWorkspace(). */
function chatSource(source) {
  const workspace = source.indexOf('async function refreshChatThreadList(');
  const end = source.indexOf('function setupChatWorkspace()', workspace);
  assert.ok(workspace >= 0 && end > workspace, 'Chat workspace markers');
  return readRendererFile('chat-view.js') + source.slice(workspace, end);
}

function fixture(api) {
  const toasts = [];
  const input = { value: '', style: {}, scrollHeight: 24, focus() {} };
  const context = vm.createContext({
    window: { electronAPI: api },
    document: { getElementById: (id) => id === 'chat-input' ? input : null },
    console, confirm: () => true, meetings: [],
    summaryLibrary: () => null,
    formatSummaryFailureView: require('../../src/renderer/summary-ui-helpers').formatSummaryFailureView,
    describeChatFailure: require('../../src/renderer/chat-helpers').describeChatFailure,
    MAX_QUESTION_CHARS: 2000,
    lastHistoryQaErrorEvent: null, toasts,
  });
  const source = readAppSource();
  vm.runInContext(chatSource(source) + `
    renderChatThreadSidebar = () => {};
    renderChatOnboardingAndComposer = () => {};
    renderChatStream = () => {};
    closeChatMobileSidebar = () => {};
    showAppToast = (...args) => { toasts.push(args); };
    showChatFailure = (error, fallback) => { toasts.push([fallback, 'error']); };
    globalThis.chat = { chatState, selectChatThread, startNewChatThread, refreshChatThreadList, sendCurrentChatQuestion, deleteChatThreadWithConfirm,
      stopChatAnswer: typeof stopChatAnswer === 'function' ? stopChatAnswer : null };
  `, context);
  return { ...context.chat, input, toasts, context };
}

test('late thread detail and list responses cannot replace a newer selection', async () => {
  const a = deferred();
  const list = deferred();
  const f = fixture({
    getChatThread: (id) => id === 'a' ? a.promise : Promise.resolve({ thread: { id } }),
    listChatThreads: () => list.promise,
  });
  const loadingA = f.selectChatThread('a');
  const loadingList = f.refreshChatThreadList({ selectThreadId: 'a' });
  await f.selectChatThread('b');
  a.resolve({ thread: { id: 'a' } });
  list.resolve({ threads: [{ id: 'a' }, { id: 'b' }] });
  await Promise.all([loadingA, loadingList]);
  assert.equal(f.chatState.activeThread.id, 'b');
});

test('failed send restores its originating new-chat draft without replacing another draft', async () => {
  const ask = deferred();
  const f = fixture({ askHistory: () => ask.promise, getChatThread: async (id) => ({ thread: { id } }) });
  f.input.value = 'original question';
  const sending = f.sendCurrentChatQuestion();
  f.input.value = 'additional text';
  await f.selectChatThread('b');
  f.input.value = 'other thread draft';
  ask.reject(new Error('failed'));
  await sending;
  assert.equal(f.input.value, 'other thread draft');
  await f.startNewChatThread();
  assert.equal(f.input.value, 'original question\nadditional text');
});

test('only the question that asks for everything leaves its period out', async () => {
  const asked = [];
  const f = fixture({
    askHistory: async (request) => { asked.push(request); return { thread: { id: 'a' } }; },
    listChatThreads: async () => ({ threads: [{ id: 'a' }] }),
    getChatThread: async (id) => ({ thread: { id } }),
  });
  await f.context.sendChatQuestionText('What was said in May?', { ignorePeriod: true });
  f.input.value = 'And in June?';
  await f.sendCurrentChatQuestion();
  assert.deepEqual(asked.map(({ question, ignorePeriod }) => [question, ignorePeriod]), [['What was said in May?', true], ['And in June?', undefined]]);
});

test('sending in one chat never stops the answer of another, and Stop does', async () => {
  const ask = deferred();
  const asked = [];
  let cancels = 0;
  const f = fixture({
    askHistory: (request) => { asked.push(request); return ask.promise; },
    cancelHistoryQa: async () => { cancels += 1; throw new Error('gone'); },
    getChatThread: async (id) => ({ thread: { id } }),
  });
  await f.selectChatThread('a');
  f.input.value = 'question';
  const sending = f.sendCurrentChatQuestion();
  await f.selectChatThread('b');
  f.input.value = 'next question';
  await f.sendCurrentChatQuestion();
  assert.deepEqual([cancels, asked.length, f.input.value], [0, 1, 'next question']);
  await f.stopChatAnswer();
  assert.equal(cancels, 1);
  ask.reject(new Error('Response generation was stopped.'));
  await sending;
});

test('a question that does not fit the model suggests a narrower scope, not a shorter recording', async () => {
  const f = fixture({
    askHistory: async () => {
      f.context.lastHistoryQaErrorEvent = { errorCode: 'SUMMARY_CONTEXT_OVERFLOW', errorDetails: { promptTokens: 9000, contextTokens: 8192 } };
      throw new Error('Local Q&A prompt (9000 tokens) exceeds the model context (8192 tokens).');
    },
  });
  f.input.value = 'question';
  await f.sendCurrentChatQuestion();
  const [[message, tone, , options]] = f.toasts;
  assert.equal(tone, 'error');
  assert.equal(options.details, 'Prompt tokens: 9000 · Context size: 8192');
  assert.match(message, /Choose fewer recordings or a shorter date range, or start a new chat\.$/);
  assert.doesNotMatch(message, /shorter part|splitting/);
  assert.equal(f.input.value, 'question');
});

test('late successful send leaves a newer selection intact', async () => {
  const ask = deferred();
  const f = fixture({
    askHistory: () => ask.promise,
    getChatThread: async (id) => ({ thread: { id } }),
    listChatThreads: async () => ({ threads: [{ id: 'a' }, { id: 'b' }] }),
  });
  await f.selectChatThread('a');
  f.input.value = 'question';
  const sending = f.sendCurrentChatQuestion();
  await f.selectChatThread('b');
  ask.resolve({ thread: { id: 'a', messages: [] } });
  await sending;
  assert.equal(f.chatState.activeThread.id, 'b');
});

test('an answer shows in the chat that asked, also after another chat was open meanwhile', async () => {
  for (const isNew of [true, false]) {
    const ask = deferred();
    const answered = { id: 'a', messages: [{ role: 'user', content: 'question' }] };
    const f = fixture({
      askHistory: () => ask.promise,
      getChatThread: async (id) => ({ thread: id === 'a' ? answered : { id } }),
      listChatThreads: async () => ({ threads: [{ id: 'a' }, { id: 'b' }] }),
    });
    if (!isNew) await f.selectChatThread('a');
    f.input.value = 'question';
    const sending = f.sendCurrentChatQuestion();
    await f.selectChatThread('b');
    if (isNew) await f.startNewChatThread();
    else await f.selectChatThread('a');
    f.input.value = 'next question';
    ask.resolve({ thread: answered });
    await sending;
    assert.equal(f.chatState.activeThread, answered, `new chat: ${isNew}`);
    assert.equal(f.chatState.draftKey, 'thread:a');
    assert.equal(f.context.chatThreadDetailPending(), false, 'Send is free');
    assert.equal(f.input.value, 'next question');
  }
});

test('sending waits for the selected thread detail and uses its scope', async () => {
  const detail = deferred();
  const requests = [];
  const scope = { type: 'selected_meetings', meetingIds: ['m'] };
  const f = fixture({
    getChatThread: () => detail.promise,
    askHistory: async (request) => { requests.push(request); return {}; },
  });
  const loading = f.selectChatThread('a');
  f.input.value = 'question';
  await f.sendCurrentChatQuestion();
  assert.equal(requests.length, 0);
  assert.equal(f.input.value, 'question');
  detail.resolve({ thread: { id: 'a', scope } });
  await loading;
  await f.sendCurrentChatQuestion();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].threadId, 'a');
  assert.equal(requests[0].scope, scope);
});

test('deleting a selected thread while detail is loading invalidates it and removes its draft', async () => {
  const detail = deferred();
  const deletion = deferred();
  const f = fixture({
    getChatThread: () => detail.promise,
    deleteChatThread: () => deletion.promise,
    listChatThreads: async () => ({ threads: [] }),
  });
  const loading = f.selectChatThread('a');
  f.input.value = 'deleted draft';
  const deleting = f.deleteChatThreadWithConfirm('a', 'A');
  deletion.resolve();
  await deleting;
  detail.resolve({ thread: { id: 'a' } });
  await loading;
  assert.equal(f.chatState.activeThread, null);
  assert.equal(f.chatState.drafts.has('thread:a'), false);
  assert.ok(f.chatState.draftKey.startsWith('new:'));
});

test('a failed list refresh after a successful send does not restore the sent question', async () => {
  const ask = deferred();
  const list = deferred();
  const f = fixture({ askHistory: () => ask.promise, listChatThreads: () => list.promise });
  f.input.value = 'sent question';
  const sending = f.sendCurrentChatQuestion();
  ask.resolve({ thread: { id: 'a' } });
  await Promise.resolve();
  list.reject(new Error('list failed'));
  await sending;
  assert.equal(f.input.value, '');
  assert.equal(f.chatState.activeThread.id, 'a');
});

test('sendCurrentChatQuestion sends thread override even when default eligibility is false and avoids pre-send createThread', async () => {
  const requests = [];
  let createCalls = 0;
  const f = fixture({
    createChatThread: async () => { createCalls += 1; return { thread: { id: 'orphan' } }; },
    askHistory: async (req) => { requests.push(req); return { thread: { id: 'new-t', modelId: 'gemma-4-e4b', messages: [] } }; },
    listChatThreads: async () => ({ threads: [] }),
  });
  f.chatState.eligibility = { eligible: false, reason: 'Default unavailable' };
  f.chatState.pendingModelId = 'gemma-4-e4b';
  // Inject summaryLibrary in the VM context so usableSummaryModels sees gemma-4-e4b.
  const source = readAppSource();
  const libHelpers = source.slice(source.indexOf('function usableSummaryModels('), source.indexOf('function summaryModelHasFiles('));
  const ctx = vm.createContext({
    window: { electronAPI: {
      createChatThread: async () => { createCalls += 1; return { thread: { id: 'orphan' } }; },
      askHistory: async (req) => { requests.push(req); return { thread: { id: 'new-t', modelId: 'gemma-4-e4b', messages: [] } }; },
      listChatThreads: async () => ({ threads: [] }),
    } },
    document: { getElementById: (id) => id === 'chat-input' ? f.input : null },
    console, confirm: () => true, meetings: [], MAX_QUESTION_CHARS: 2000,
    summaryLibrary: () => ({
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      models: [
        { modelId: 'qwen3.5-9b-q4-k-m', installed: false, setupComplete: false, status: 'notConfigured' },
        { modelId: 'gemma-4-e4b', modelName: 'Gemma 4 E4B', installed: true, setupComplete: true, status: 'ready' },
      ],
    }),
  });
  vm.runInContext(libHelpers + '\n' + chatSource(source) + `
    renderChatThreadSidebar = () => {};
    renderChatOnboardingAndComposer = () => {};
    renderChatStream = () => {};
    closeChatMobileSidebar = () => {};
    showAppToast = () => {};
    globalThis.chat = { chatState, sendCurrentChatQuestion };
  `, ctx);
  ctx.chat.chatState.eligibility = { eligible: false, reason: 'Default unavailable' };
  ctx.chat.chatState.pendingModelId = 'gemma-4-e4b';
  f.input.value = 'Override question';
  await ctx.chat.sendCurrentChatQuestion();
  assert.equal(createCalls, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].threadModelId, 'gemma-4-e4b');
  assert.equal(requests[0].modelId, 'gemma-4-e4b');
});

test('renderChatOnboardingAndComposer does not flash onboarding while resetting removed thread override', () => {
  const onboarding = { hidden: true };
  const sendBtn = { textContent: '', disabled: false, classList: { add() {}, remove() {} } };
  const source = readAppSource();
  const fnSource = source.slice(source.indexOf('function isChatModelEligible('), source.indexOf('function renderChatThreadSidebar('));
  const ctx = vm.createContext({
    document: { getElementById: (id) => (id === 'chat-onboarding-card' ? onboarding : id === 'chat-send-btn' ? sendBtn : null) },
    chatState: {
      activeThread: { id: 't1', title: 'Chat', modelId: 'removed-model' },
      pendingModelId: null,
      resettingRemovedModelThreadId: 't1',
      sending: false,
      eligibility: { eligible: true },
    },
    renderChatModelChoice: () => {},
    summaryLibrary: () => ({
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      models: [{ modelId: 'qwen3.5-9b-q4-k-m', installed: true, setupComplete: true, status: 'ready' }],
    }),
    usableSummaryModels: (lib) => lib.models.filter((m) => m.status === 'ready'),
    formatChatScopeLabel: () => 'All recordings',
    getCurrentChatScope: () => ({ type: 'all' }),
    getMeetingsMapById: () => new Map(),
    getTagMeta: () => null,
    chatThreadDetailPending: () => false,
  });
  vm.runInContext(fnSource, ctx);
  ctx.renderChatOnboardingAndComposer();
  assert.equal(onboarding.hidden, true);
  assert.equal(sendBtn.disabled, true);
});

test('extractChatAnswerCopyText preserves markdown paragraphs/code without Snippet chrome and DOM fallback keeps block breaks', () => {
  const { formatAssistantAnswerCopyText } = require('../../src/renderer/chat-helpers');
  const source = readAppSource();
  const start = source.indexOf('function extractChatAnswerCopyText(');
  const end = source.indexOf('function renderChatThreadSidebar(', start);
  const ctx = vm.createContext({
    formatAssistantAnswerCopyText,
    document: { createTextNode: (v) => ({ nodeType: 3, nodeValue: String(v) }) },
  });
  vm.runInContext(source.slice(start, end), ctx);

  // Prefers formatAssistantAnswerCopyText when msg.content is present (avoids detached clone.innerText collapse & Snippet chrome).
  const copied = ctx.extractChatAnswerCopyText(
    { cloneNode: () => { throw new Error('should not clone detached DOM when msg.content is available'); } },
    {
      content: 'Paragraph one [E1].\n\nParagraph two [E2].\n\n```js\nconst a = 1;\n```',
      citations: [
        { evidenceId: 'E1', meetingTitle: 'Standup', startSec: 12 },
        { evidenceId: 'E2', meetingTitle: 'Retro', startSec: null, kind: 'summary' },
      ],
    },
  );
  assert.equal(
    copied,
    'Paragraph one [Standup · 00:12].\n\nParagraph two [Retro · Summary].\n\n```js\nconst a = 1;\n```',
  );

  // DOM fallback strips .chat-code-header (including "Snippet") and inserts newlines between block nodes.
  let headerRemoved = false;
  const headerNode = { remove() { headerRemoved = true; } };
  const fakeClone = {
    nodeType: 1,
    tagName: 'DIV',
    querySelectorAll: (sel) => (sel.includes('.chat-code-header') ? [headerNode] : []),
    childNodes: [
      { nodeType: 1, tagName: 'P', childNodes: [{ nodeType: 3, nodeValue: 'First line.' }] },
      { nodeType: 1, tagName: 'P', childNodes: [{ nodeType: 3, nodeValue: 'Second line.' }] },
      { nodeType: 1, tagName: 'PRE', childNodes: [{ nodeType: 3, nodeValue: 'const x = 2;' }] },
    ],
  };
  const fallback = ctx.extractChatAnswerCopyText({ cloneNode: () => fakeClone }, { content: '' });
  assert.equal(headerRemoved, true);
  assert.equal(fallback, 'First line.\nSecond line.\nconst x = 2;');
});

test('narrow Chat drawer closes scope popover on open, clears inert on tab switch and Ask in Chat, and clears opener ref on close', async () => {
  const source = readAppSource();
  const classSet = (initial = []) => {
    const s = new Set(initial);
    return {
      add: (c) => s.add(c),
      remove: (c) => s.delete(c),
      toggle: (c, force) => (force === undefined ? (s.has(c) ? s.delete(c) : s.add(c)) : (force ? s.add(c) : s.delete(c))),
      contains: (c) => s.has(c),
    };
  };
  const chatMain = { inert: false };
  const sidebarFirstBtn = { focused: 0, focus() { this.focused += 1; } };
  const chatSidebar = { querySelector: () => sidebarFirstBtn, contains: () => false };
  const scrim = { hidden: true };
  const scopePopover = { hidden: false };
  const scopeBtn = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const openerBtn = { isConnected: true, focused: 0, focus() { this.focused += 1; } };
  const chatInput = { focused: 0, focus() { this.focused += 1; } };
  const chatTab = {
    id: 'chat-tab',
    classList: classSet(['active']),
    querySelector: (sel) => (sel === '.chat-main' ? chatMain : null),
  };
  const byId = {
    'chat-tab': chatTab,
    'chat-sidebar': chatSidebar,
    'chat-sidebar-scrim': scrim,
    'chat-scope-popover': scopePopover,
    'chat-scope-btn': scopeBtn,
    'chat-sidebar-open-btn': openerBtn,
    'chat-input': chatInput,
  };
  const drawerStart = source.indexOf('function toggleChatScopePopover(');
  const drawerEnd = source.indexOf('async function sendChatQuestionText(', drawerStart);
  const openHistoryStart = source.indexOf('async function openHistoryMeetingInChat(');
  const openHistoryEnd = source.indexOf('async function initChatTab(', openHistoryStart);

  const ctx = vm.createContext({
    document: {
      activeElement: openerBtn,
      getElementById: (id) => byId[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: {
      electronAPI: {
        createChatThread: async ({ title, scope }) => ({ thread: { id: 't-new', title, scope, messageCount: 0 } }),
      },
    },
    meetings: [{ id: 'm1', title: 'Standup' }],
    chatState: { popoverOpen: true, navigation: 0, threads: [], activeThread: null },
    closeActiveTagPopover: () => {},
    noteReading: () => {},
    placeRecordingView: () => {},
    getCurrentChatScope: () => ({ type: 'all' }),
    renderScopePopover: () => {},
    initChatTab: async () => {},
    switchChatDraft: () => {},
    refreshChatThreadList: async () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    console,
  });
  vm.runInContext(
    source.slice(drawerStart, drawerEnd)
    + '\n' + extractTopLevelFunctionSource(source, 'activateTab')
    + '\n' + source.slice(openHistoryStart, openHistoryEnd)
    + '\nglobalThis.drawerTest = { openChatMobileSidebar, closeChatMobileSidebar, activateTab, openHistoryMeetingInChat, getOpener: () => chatMobileDrawerOpener };',
    ctx,
  );

  // Opening drawer closes open scope popover and marks .chat-main inert.
  ctx.drawerTest.openChatMobileSidebar(openerBtn);
  assert.equal(scopePopover.hidden, true);
  assert.equal(chatMain.inert, true);
  assert.equal(chatTab.classList.contains('is-sidebar-drawer-open'), true);
  assert.equal(scrim.hidden, false);

  // Switching away to History tab clears inert and closes drawer + clears opener ref.
  ctx.drawerTest.activateTab('history');
  assert.equal(chatMain.inert, false);
  assert.equal(chatTab.classList.contains('is-sidebar-drawer-open'), false);
  assert.equal(scrim.hidden, true);
  assert.equal(ctx.drawerTest.getOpener(), null);

  // Even if drawer is somehow open when Ask in Chat creates a new thread, drawer closes and input receives focus.
  ctx.drawerTest.openChatMobileSidebar(openerBtn);
  assert.equal(chatMain.inert, true);
  await ctx.drawerTest.openHistoryMeetingInChat('m1');
  assert.equal(chatMain.inert, false);
  assert.equal(chatTab.classList.contains('is-sidebar-drawer-open'), false);
  assert.equal(chatInput.focused, 1);
  assert.equal(ctx.drawerTest.getOpener(), null);

  // On hardware that cannot run Chat, Ask in Chat shows the Chat tab but never adds an unusable chat.
  const created = [];
  ctx.window.electronAPI.createChatThread = async (request) => { created.push(request); return { thread: { id: 't-more' } }; };
  ctx.chatState.eligibility = { eligible: false };
  ctx.getSummaryHardwareContext = () => ({});
  ctx.isSummaryHardwareEligible = () => false;
  await ctx.drawerTest.openHistoryMeetingInChat('m1');
  assert.equal(created.length, 0);
  // Supported hardware without a model still gets the chat, with the setup card above it.
  ctx.isSummaryHardwareEligible = () => true;
  await ctx.drawerTest.openHistoryMeetingInChat('m1');
  assert.equal(created.length, 1);
});

test('sendCurrentChatQuestion and sendChatQuestionText refuse to send and never jump to Settings when no model is installed', async () => {
  const askCalls = [];
  let openedSettings = 0;
  let activatedTabs = [];
  const input = { value: 'What did we decide?', disabled: false, style: {}, scrollHeight: 24, focus() {} };
  const source = readAppSource();
  const libHelpers = source.slice(source.indexOf('function usableSummaryModels('), source.indexOf('function summaryModelHasFiles('));

  // Case 1: summaryLibrary reports 0 usable models.
  const ctx = vm.createContext({
    window: {
      electronAPI: {
        askHistory: async (req) => { askCalls.push(req); return {}; },
      },
    },
    document: { getElementById: (id) => (id === 'chat-input' ? input : null) },
    console,
    confirm: () => true,
    meetings: [],
    openSettingsAtSummaryAddon: () => { openedSettings += 1; },
    activateTab: (tab) => { activatedTabs.push(tab); },
    summaryLibrary: () => ({
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      models: [
        { modelId: 'qwen3.5-9b-q4-k-m', installed: false, setupComplete: false, status: 'notConfigured' },
      ],
    }),
  });
  vm.runInContext(libHelpers + '\n' + chatSource(source) + `
    renderChatThreadSidebar = () => {};
    renderChatOnboardingAndComposer = () => {};
    renderChatStream = () => {};
    closeChatMobileSidebar = () => {};
    showAppToast = () => {};
    globalThis.chat = { chatState, sendCurrentChatQuestion, sendChatQuestionText };
  `, ctx);

  await ctx.chat.sendCurrentChatQuestion();
  assert.equal(askCalls.length, 0);
  assert.equal(openedSettings, 0);
  assert.deepEqual(activatedTabs, []);
  assert.equal(input.value, 'What did we decide?');

  await ctx.chat.sendChatQuestionText('Direct question', { restoreInputOnError: false });
  assert.equal(askCalls.length, 0);
  assert.equal(openedSettings, 0);
  assert.deepEqual(activatedTabs, []);

  // Case 2: summaryLibrary is null and eligibility is explicitly false.
  const ctx2 = vm.createContext({
    window: {
      electronAPI: {
        askHistory: async (req) => { askCalls.push(req); return {}; },
      },
    },
    document: { getElementById: (id) => (id === 'chat-input' ? input : null) },
    console,
    confirm: () => true,
    meetings: [],
    openSettingsAtSummaryAddon: () => { openedSettings += 1; },
    activateTab: (tab) => { activatedTabs.push(tab); },
    summaryLibrary: () => null,
  });
  vm.runInContext(chatSource(source) + `
    renderChatThreadSidebar = () => {};
    renderChatOnboardingAndComposer = () => {};
    renderChatStream = () => {};
    closeChatMobileSidebar = () => {};
    showAppToast = () => {};
    globalThis.chat = { chatState, sendCurrentChatQuestion, sendChatQuestionText };
  `, ctx2);
  ctx2.chat.chatState.eligibility = { eligible: false, reason: 'No local model installed.' };

  await ctx2.chat.sendCurrentChatQuestion();
  await ctx2.chat.sendChatQuestionText('Another direct question', { restoreInputOnError: false });
  assert.equal(askCalls.length, 0);
  assert.equal(openedSettings, 0);
  assert.deepEqual(activatedTabs, []);
});

test('toasts drop the prefix Electron adds to errors from main', () => {
  const { page, byId } = loadRendererPage();
  page.showAppToast("Error invoking remote method 'ask-history': Error: The local model quit.", 'error');
  assert.equal(byId('app-toast').textContent, 'The local model quit.');
  page.showAppToast("Could not refresh chats: Error invoking remote method 'list-chat-threads': TypeError: Busy.", 'error');
  assert.equal(byId('app-toast').textContent, 'Could not refresh chats: Busy.');
});
