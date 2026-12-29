'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const ALL = { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
const NONE = { ...ALL, type: 'none' };
const SPIES = ['onSummaryModelUnloaded', 'renderChatModelPill', 'refreshAiAddonSettings', 'renderSummaryModelLibrary', 'syncChatProgressBanner', 'renderChatStream',
  'startNewChatThread', 'closeChatMobileSidebar', 'openChatMobileSidebar', 'renderChatThreadSidebar', 'showAppToast', 'openSettingsAtSummaryAddon', 'activateTab', 'dismissSummarySetupPrompts',
  'openHistoryMeetingInChat', 'autoResizeChatInput', 'renderChatOnboardingAndComposer', 'sendCurrentChatQuestion', 'stopChatAnswer', 'toggleChatScopePopover', 'renderScopePopover', 'applyChatScope'];

/** A page after setupChatWorkspace(). `order` lists every listener and clean-up, `calls` what a handler called. */
function open({ missing, electronAPI = {}, matchMedia } = {}) {
  const order = [];
  const calls = [];
  const events = {};
  const api = Object.fromEntries(['onHistoryQaModelState', 'onHistoryQaProgress'].map((name) => [name, (handler) => {
    events[name] = handler;
    order.push(name);
    return `stop ${name}`;
  }]));
  const loaded = loadRendererPage({
    missing, electronAPI: { ...api, ...electronAPI },
    onListen: ({ target, type, options }) => order.push(`${target} ${type}${options ? ` ${JSON.stringify(options)}` : ''}`),
  });
  const { page, byId, run } = loaded;
  order.length = 0;
  if (matchMedia !== undefined) page.matchMedia = matchMedia;
  page.registerCleanup = (cleanup) => { order.push(`clean up: ${cleanup}`); };
  const { openHistoryMeetingInChat } = page;
  for (const name of SPIES) page[name] = (...args) => { calls.push([name, ...args.map((arg) => (arg?.id ? `#${arg.id}` : plain(arg)))]); };
  page.chatSendVisible = () => true;
  page.summaryLibrary = () => ({ defaultModelId: 'd' });
  page.summaryModelName = (id) => `model ${id}`;
  page.setupChatWorkspace();
  const chat = run('chatState');
  /** Fires one event and returns what it called, and the event when it was kept from the page. */
  const fire = (id, type = 'click', init) => {
    calls.length = 0;
    const event = (typeof id === 'string' ? byId(id) : id).fire(type, init);
    return [...calls, ...(event.defaultPrevented ? ['prevented'] : []), ...(event.stopped ? ['stopped'] : [])];
  };
  return { ...loaded, order, calls, events, chat, fire, openHistoryMeetingInChat };
}

const LISTENERS = [
  'onHistoryQaModelState', 'clean up: stop onHistoryQaModelState', 'onHistoryQaProgress', 'clean up: stop onHistoryQaProgress',
  '#chat-stream-scroll scroll {"passive":true}',
  '#chat-new-thread-btn click', '#chat-sidebar-toggle click', '#chat-sidebar-open-btn click', '#chat-sidebar-scrim click', 'document keydown',
  'media (max-width: 900px) change', '#chat-thread-search input', '#chat-unload-model-btn click', '#chat-open-ai-settings-btn click', '#chat-search-history-btn click',
  '#chat-onboarding-dismiss-btn click', '#ask-meeting-in-chat-btn click', '#chat-input input', '#chat-input keydown', '#chat-send-btn click', '#chat-send-btn keydown', '#chat-scope-btn click',
  '#chat-scope-all-btn click', '#chat-scope-selected-btn click', '#chat-scope-none-btn click', '#chat-scope-meeting-filter input',
  '#chat-scope-date-from input', '#chat-scope-date-from change', '#chat-scope-date-to input', '#chat-scope-date-to change', '#chat-scope-tags-toggle-btn click',
  '#chat-scope-clear-btn click', '#chat-scope-apply-btn click', 'document keydown', 'document pointerdown', 'window resize', 'window scroll true',
];

test('the Chat tab adds each listener once, in this order', () => {
  const { page, order } = open();
  assert.deepEqual(order, LISTENERS);
  page.setupChatWorkspace();
  assert.equal(order.length, LISTENERS.length, 'a second set-up adds nothing');
  const ids = [...new Set(LISTENERS.map((entry) => entry.match(/^#([\w-]+)/)?.[1]).filter(Boolean))];
  const bare = open({ missing: ids, electronAPI: { onHistoryQaModelState: undefined, onHistoryQaProgress: undefined }, matchMedia: null });
  assert.deepEqual(bare.order, ['document keydown', 'document keydown', 'document pointerdown', 'window resize', 'window scroll true'], 'what the page lacks is skipped');
  assert.deepEqual(open({ missing: ids, matchMedia: () => ({}) }).order, [...LISTENERS.slice(0, 4), 'document keydown', 'document keydown', 'document pointerdown', 'window resize', 'window scroll true']);
});

test('a new model state refreshes the pill and the library, and says when memory is freed', () => {
  const { events, calls, chat } = open();
  const told = (from, state, sending = false) => {
    Object.assign(chat, { modelState: from && { status: from }, sending, progress: null });
    calls.length = 0;
    events.onHistoryQaModelState(state);
    return [...calls.map(([name]) => name), plain(chat.progress)];
  };
  const freed = ['onSummaryModelUnloaded', 'renderChatModelPill', 'refreshAiAddonSettings', null];
  for (const from of ['loaded', 'unloading', 'release_error']) assert.deepEqual(told(from, { status: 'unloaded' }), freed, from);
  for (const from of [null, 'loading', 'unloaded']) assert.deepEqual(told(from, { status: 'unloaded' }), ['renderChatModelPill', 'renderSummaryModelLibrary', null], String(from));
  assert.deepEqual(told('loaded', { status: 'unloading', modelName: 'Alpha' }), ['renderChatModelPill', 'renderSummaryModelLibrary', null]);
  const releasing = (name) => ['renderChatModelPill', 'renderSummaryModelLibrary', 'syncChatProgressBanner', { phase: 'releasing', message: `Unloading ${name}…` }];
  assert.deepEqual(told('loaded', { status: 'unloading', modelName: 'Alpha' }, true), releasing('Alpha'));
  assert.deepEqual(told('loaded', { status: 'unloading' }, true), releasing('model'));
  assert.deepEqual(told('loaded', { status: 'loaded' }, true), ['renderChatModelPill', 'renderSummaryModelLibrary', null]);
  assert.deepEqual(told('loaded', null), [null]);
  assert.equal(chat.modelState.status, 'loaded');
});

test('the progress of an answer changes the banner or the draft of its own chat', () => {
  const { page, events, calls, chat, run, byId, absent } = open();
  const tell = (progress, state = {}) => {
    Object.assign(chat, { sending: true, activeThread: { id: '1', modelId: 'm' }, pendingModelId: 'p', progress: null, streamingDraft: '', ...state });
    calls.length = 0;
    events.onHistoryQaProgress(progress);
    return [calls.map(([name]) => name), plain(chat.progress), chat.streamingDraft];
  };
  const banner = ['syncChatProgressBanner'];
  const step = { phase: 'thinking', message: 'Thinking…' };
  assert.deepEqual(tell(step), [banner, step, '']);
  assert.deepEqual(tell({ ...step, threadId: '1' }), [banner, { ...step, threadId: '1' }, '']);
  for (const [progress, state] of [[null], [step, { sending: false }], [{ ...step, threadId: '2' }]]) assert.deepEqual(tell(progress, state), [[], null, '']);
  assert.deepEqual(tell({ ...step, threadId: '2' }, { activeThread: null })[0], banner);
  assert.equal(tell({ phase: 'queued' })[1].message, 'Waiting for current work…');
  const loading = (state) => tell({ phase: 'loading_model', message: 'x' }, state)[1].message;
  assert.deepEqual([loading(), loading({ activeThread: null }), loading({ activeThread: null, pendingModelId: null })], ['Loading model m…', 'Loading model p…', 'Loading model d…']);

  const failure = () => plain(run('lastHistoryQaErrorEvent'));
  tell({ phase: 'error' });
  assert.equal(failure(), null);
  tell({ phase: 'error', errorCode: 'A' });
  assert.deepEqual(failure(), { errorCode: 'A', errorDetails: null });
  tell({ phase: 'error', errorCode: 'B', errorDetails: { n: 1 } });
  tell({ phase: 'done', errorCode: 'C' });
  assert.deepEqual(failure(), { errorCode: 'B', errorDetails: { n: 1 } });
  assert.deepEqual(tell({ phase: 'error', errorCode: 'D', threadId: '2' }), [[], null, '']);
  assert.equal(failure().errorCode, 'D', 'the failure is kept while another chat is open');

  const draft = { phase: 'answering', draftMarkdown: 'Hello' };
  const scroll = byId('chat-stream-scroll');
  scroll.scrollHeight = 70;
  assert.deepEqual(tell(draft), [['renderChatStream'], draft, 'Hello']);
  assert.deepEqual(tell(draft, { streamingDraft: 'He' }), [banner, draft, 'Hello']);
  assert.deepEqual([byId('chat-streaming-draft-body').textContent.trim(), scroll.scrollTop], ['Hello', 70]);
  absent.add('chat-stream-scroll');
  assert.deepEqual(tell(draft, { streamingDraft: 'He' })[0], banner);
  absent.add('chat-streaming-draft-body');
  assert.deepEqual(tell(draft, { streamingDraft: 'He' })[0], ['renderChatStream']);
  page.chatSendVisible = () => false;
  assert.deepEqual(tell(draft), [[], draft, 'Hello'], 'another chat is on screen');
  assert.deepEqual(tell(step)[0], []);
});

test('the sidebar is a drawer on a narrow window and a column on a wide one', () => {
  const { page, byId, fire, absent } = open();
  const tab = byId('chat-tab');
  const close = (options) => ['closeChatMobileSidebar', options];
  page.innerWidth = 901;
  assert.deepEqual([fire('chat-sidebar-toggle'), tab.className], [[], 'is-sidebar-collapsed']);
  assert.deepEqual(fire('chat-sidebar-toggle').concat(tab.className), ['is-sidebar-collapsed'], 'it does not open again');
  assert.deepEqual([fire('chat-sidebar-open-btn'), tab.className], [[], '']);
  page.innerWidth = 900;
  assert.deepEqual([fire('chat-sidebar-toggle'), tab.className], [[close({ restoreFocus: true })], '']);
  assert.deepEqual(fire('chat-sidebar-open-btn'), [['openChatMobileSidebar', '#chat-sidebar-open-btn']]);
  tab.className = 'is-sidebar-drawer-open';
  assert.deepEqual(fire('chat-sidebar-open-btn'), [close({ restoreFocus: true })]);
  assert.deepEqual(fire('chat-sidebar-scrim'), [close({ restoreFocus: true })]);
  absent.add('chat-tab');
  assert.deepEqual([fire('chat-sidebar-toggle'), fire('chat-sidebar-open-btn')], [[], []]);

  const media = [];
  const narrow = open({ matchMedia: (query) => ({ media: query, addEventListener: (type, handler) => media.push(handler) }) });
  narrow.calls.length = 0;
  media.at(-1)({ matches: true });
  assert.deepEqual(narrow.calls, []);
  media.at(-1)({ matches: false });
  assert.deepEqual(narrow.calls, [close({ restoreFocus: false, animate: false })]);
});

test('the open drawer keeps the focus and closes with Escape', () => {
  const { document, byId, fire, absent } = open();
  const tab = byId('chat-tab');
  const sidebar = byId('chat-sidebar');
  const [first, off, unseen, last] = [{}, { disabled: true }, { rects: [] }, {}].map(({ rects = [1], ...state }) => {
    const button = Object.assign(document.createElement('button'), state, { getClientRects: () => rects });
    sidebar.append(button);
    return button;
  });
  let dialog = null;
  document.querySelector = (selector) => (selector === '.modal-overlay:not(.hidden)' ? dialog : null);
  const press = (key, focused, init) => {
    document.activeElement = focused;
    const result = fire(document, 'keydown', { key, ...init });
    return [...result, [first, off, unseen, last].indexOf(document.activeElement)];
  };
  const escape = [['closeChatMobileSidebar', { restoreFocus: true }], 'prevented', 'stopped', 0];
  tab.className = 'active is-sidebar-drawer-open';
  assert.deepEqual(press('Escape', first), escape);
  assert.deepEqual(press('Tab', last), ['prevented', 0]);
  assert.deepEqual(press('Tab', document.body), ['prevented', 0]);
  assert.deepEqual(press('Tab', first), [0]);
  assert.deepEqual(press('Tab', first, { shiftKey: true }), ['prevented', 3]);
  assert.deepEqual(press('Tab', document.body, { shiftKey: true }), ['prevented', 3]);
  assert.deepEqual(press('Tab', last, { shiftKey: true }), [3]);
  assert.deepEqual(press('a', last), [3]);
  dialog = {};
  assert.deepEqual(press('Escape', first), [0]);
  dialog = null;
  for (const className of ['active', 'is-sidebar-drawer-open']) {
    tab.className = className;
    assert.deepEqual(press('Escape', first), [0], className);
  }
  tab.className = 'active is-sidebar-drawer-open';
  sidebar.replaceChildren();
  assert.deepEqual(press('Tab', last), [3]);
  absent.add('chat-sidebar');
  assert.deepEqual(press('Tab', last), [3]);
  absent.add('chat-tab');
  assert.deepEqual(press('Escape', last), [3]);
});

test('the buttons and fields of a chat do one thing each', async () => {
  let unload;
  const { document, byId, fire, chat, set, calls } = open({ electronAPI: { unloadHistoryQaModel: async () => unload() } });
  byId('chat-thread-search').value = 'plan';
  assert.deepEqual([fire('chat-thread-search', 'input'), chat.threadFilter], [[['renderChatThreadSidebar']], 'plan']);
  byId('chat-thread-search').value = '';
  fire('chat-thread-search', 'input');
  assert.equal(chat.threadFilter, '');
  assert.deepEqual(fire('chat-new-thread-btn'), [['startNewChatThread']]);
  assert.deepEqual(fire('chat-open-ai-settings-btn'), [['openSettingsAtSummaryAddon']]);
  assert.deepEqual(fire('chat-onboarding-dismiss-btn'), [['dismissSummarySetupPrompts']]);
  assert.deepEqual([fire('chat-search-history-btn'), document.activeElement.id], [[['activateTab', 'history']], 'meeting-search']);
  assert.deepEqual(fire('ask-meeting-in-chat-btn'), []);
  set({ currentMeetingId: '7' });
  assert.deepEqual(fire('ask-meeting-in-chat-btn'), [['openHistoryMeetingInChat', '7']]);
  assert.deepEqual(fire('chat-send-btn'), [['sendCurrentChatQuestion']]);
  assert.deepEqual(fire('chat-input', 'input'), [['autoResizeChatInput'], ['renderChatOnboardingAndComposer']]);
  assert.deepEqual(fire('chat-input', 'keydown', { key: 'Enter' }), [['sendCurrentChatQuestion'], 'prevented']);
  for (const init of [{ key: 'a' }, { key: 'Enter', shiftKey: true }, { key: 'Enter', isComposing: true }, { key: 'Enter', keyCode: 229 }]) assert.deepEqual(fire('chat-input', 'keydown', init), []);
  assert.deepEqual(fire('chat-input', 'keydown', { key: 'Enter', repeat: true }), ['prevented'], 'a held key does not send');
  assert.deepEqual(fire('chat-send-btn', 'keydown', { key: 'Enter' }), []);
  chat.sending = true;
  assert.deepEqual(fire('chat-input', 'keydown', { key: 'Enter' }), ['prevented'], 'Enter leaves a running answer alone');
  assert.deepEqual(fire('chat-send-btn', 'keydown', { key: 'Enter', repeat: true }), ['prevented'], 'the key that sent does not stop');
  assert.deepEqual(fire('chat-send-btn'), [['stopChatAnswer']]);
  chat.sending = false;

  const said = { deferred: /when the summary finishes/, busy: /Couldn’t unload/ };
  for (const [answer, expected] of [
    [{ unloaded: true }, [['showAppToast', 'Model unloaded.', 'success'], ['onSummaryModelUnloaded'], ['renderChatModelPill'], ['refreshAiAddonSettings']]],
    [{ unloaded: false, deferred: true, busy: true }, said.deferred],
    [{ unloaded: false, busy: true }, said.busy],
    [new Error('Busy.'), [['showAppToast', 'The model could not be unloaded. Try again, or restart AvaNevis.', 'error', undefined, { details: 'Busy.' }]]],
  ]) {
    unload = () => { if (answer instanceof Error) throw answer; return answer; };
    fire('chat-unload-model-btn');
    await settle();
    if (Array.isArray(expected)) { assert.deepEqual(calls, expected); continue; }
    assert.deepEqual(calls.map(([name, , tone]) => [name, tone]), [['showAppToast', 'info']]);
    assert.match(calls[0][1], expected);
  }
});

test('a failed "Ask in Chat" shows an error', async () => {
  const createChatThread = async () => { throw new Error('EPERM: C:\\x\\threads.json'); };
  for (const [name, api, prepare] of [
    ['the chat cannot be made', { createChatThread }],
    ['no chat comes back', { createChatThread: async () => ({}) }],
    ['the chat list cannot be read', {}, (page) => { page.initChatTab = async () => { throw new Error('EPERM'); }; }],
  ]) {
    const { page, calls, openHistoryMeetingInChat, set } = open({ electronAPI: api });
    set({ meetings: [{ id: '7', title: 'Standup' }] });
    page.initChatTab = async () => {};
    prepare?.(page);
    calls.length = 0;
    await openHistoryMeetingInChat('7');
    assert.deepEqual(calls.filter(([call]) => call === 'showAppToast'), [['showAppToast', 'Could not open this recording in Chat. Try again.', 'error']], name);
  }
});

test('the source picker changes its draft and hands over one scope', async () => {
  const { byId, fire, chat, calls, absent } = open();
  const draft = (value) => { chat.scopeDraft = value; };
  const render = [['renderScopePopover']];
  const picked = () => ({ type: 'selected_meetings', meetingIds: ['1'], dateFrom: 'x', dateTo: null, tags: ['lecture'] });
  assert.deepEqual(fire('chat-scope-btn'), [['toggleChatScopePopover']]);
  for (const [id, expected] of [['all', { ...picked(), type: 'all', meetingIds: [] }], ['selected', picked()], ['none', NONE]]) {
    draft(null);
    assert.deepEqual([fire(`chat-scope-${id}-btn`), chat.scopeDraft], [[], null], id);
    draft({ ...picked(), type: id === 'selected' ? 'all' : 'selected_meetings' });
    assert.deepEqual([fire(`chat-scope-${id}-btn`), plain(chat.scopeDraft)], [render, expected], id);
  }
  byId('chat-scope-meeting-filter').value = 'plan';
  assert.deepEqual([fire('chat-scope-meeting-filter', 'input'), chat.scopeFilter], [render, 'plan']);
  for (const [id, field] of [['chat-scope-date-from', 'dateFrom'], ['chat-scope-date-to', 'dateTo']]) {
    for (const type of ['input', 'change']) {
      draft(picked());
      byId(id).value = '2026-11-01';
      assert.deepEqual([fire(id, type), chat.scopeDraft[field]], [[], '2026-11-01']);
      byId(id).value = '';
      fire(id, type);
      assert.equal(chat.scopeDraft[field], null);
      draft(null);
      assert.doesNotThrow(() => fire(id, type));
    }
  }
  assert.deepEqual([fire('chat-scope-tags-toggle-btn'), chat.showAllScopeTags], [render, true]);
  assert.deepEqual([fire('chat-scope-clear-btn'), plain(chat.scopeDraft), chat.scopeFilter, chat.showAllScopeTags, byId('chat-scope-meeting-filter').value], [render, ALL, '', false, '']);
  fire('chat-scope-tags-toggle-btn');
  fire('chat-scope-tags-toggle-btn');
  assert.equal(chat.showAllScopeTags, false);
  absent.add('chat-scope-meeting-filter');
  assert.doesNotThrow(() => fire('chat-scope-clear-btn'));

  byId('chat-scope-date-from').value = '2026-11-02';
  byId('chat-scope-date-to').value = '2026-11-03';
  const dates = { dateFrom: '2026-11-02', dateTo: '2026-11-03' };
  for (const [value, expected] of [[picked(), { ...picked(), ...dates }], [{ type: 'all' }, { ...ALL, ...dates }], [null, { ...ALL, ...dates }], [{ ...picked(), type: 'none' }, NONE]]) {
    draft(value);
    assert.deepEqual(fire('chat-scope-apply-btn'), [['applyChatScope', expected]]);
    await settle();
    assert.equal(calls.length, 1);
  }
  byId('chat-scope-date-from').value = '';
  byId('chat-scope-date-to').value = '';
  draft(picked());
  assert.deepEqual(fire('chat-scope-apply-btn'), [['applyChatScope', { ...picked(), dateFrom: null }]]);
});

test('Reset filters keeps selected or none scope instead of widening to all recordings', async () => {
  const { byId, fire, chat } = open();
  const render = [['renderScopePopover']];
  const emptyDates = { dateFrom: null, dateTo: null, tags: [] };

  // After removing the last deleted recording, draft is selected_meetings with empty IDs.
  chat.scopeDraft = { type: 'selected_meetings', meetingIds: [], dateFrom: '2026-11-01', dateTo: '2026-11-02', tags: ['call'] };
  chat.scopeFilter = 'standup';
  chat.showAllScopeTags = true;
  byId('chat-scope-meeting-filter').value = 'standup';
  byId('chat-scope-date-from').value = '';
  byId('chat-scope-date-to').value = '';
  assert.deepEqual(
    [fire('chat-scope-clear-btn'), plain(chat.scopeDraft), chat.scopeFilter, chat.showAllScopeTags, byId('chat-scope-meeting-filter').value],
    [render, { type: 'selected_meetings', meetingIds: [], ...emptyDates }, '', false, ''],
  );
  assert.deepEqual(fire('chat-scope-apply-btn'), [['applyChatScope', { type: 'selected_meetings', meetingIds: [], ...emptyDates }]]);
  await settle();

  // With one remaining selected recording, Reset filters keeps that ID.
  chat.scopeDraft = { type: 'selected_meetings', meetingIds: ['m1'], dateFrom: '2026-11-01', dateTo: null, tags: ['lecture'] };
  assert.deepEqual(
    [fire('chat-scope-clear-btn'), plain(chat.scopeDraft)],
    [render, { type: 'selected_meetings', meetingIds: ['m1'], ...emptyDates }],
  );
  assert.deepEqual(fire('chat-scope-apply-btn'), [['applyChatScope', { type: 'selected_meetings', meetingIds: ['m1'], ...emptyDates }]]);
  await settle();

  // With scope type none, Reset filters preserves none.
  chat.scopeDraft = { type: 'none', meetingIds: ['m1'], dateFrom: '2026-11-01', dateTo: '2026-11-02', tags: ['call'] };
  assert.deepEqual(
    [fire('chat-scope-clear-btn'), plain(chat.scopeDraft)],
    [render, NONE],
  );
  assert.deepEqual(fire('chat-scope-apply-btn'), [['applyChatScope', NONE]]);
  await settle();

  // Deliberately switching to All still widens to all recordings with empty IDs.
  chat.scopeDraft = { type: 'selected_meetings', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
  assert.deepEqual([fire('chat-scope-all-btn'), plain(chat.scopeDraft)], [render, ALL]);
  assert.deepEqual(fire('chat-scope-apply-btn'), [['applyChatScope', ALL]]);
  await settle();
});

test('Escape or a press outside closes the source picker', () => {
  const { document, byId, fire, chat, absent } = open();
  byId('chat-tab').className = '';
  const inside = document.createElement('i');
  byId('chat-scope-popover').append(inside);
  const closed = [['toggleChatScopePopover', false]];
  assert.deepEqual([fire(document, 'keydown', { key: 'Escape' }), fire(document, 'pointerdown', { target: document.body })], [[], []]);
  chat.popoverOpen = true;
  assert.deepEqual([fire(document, 'keydown', { key: 'Escape' }), document.activeElement.id], [[...closed, 'prevented'], 'chat-scope-btn']);
  assert.deepEqual(fire(document, 'keydown', { key: 'a' }), []);
  assert.deepEqual(fire(document, 'keydown', { key: 'Escape', defaultPrevented: true }), ['prevented']);
  assert.deepEqual(fire(document, 'pointerdown', { target: inside }), []);
  assert.deepEqual(fire(document, 'pointerdown', { target: byId('chat-scope-btn') }), []);
  assert.deepEqual(fire(document, 'pointerdown', { target: document.body }), closed);
  absent.add('chat-scope-popover').add('chat-scope-btn');
  assert.deepEqual(fire(document, 'pointerdown', { target: inside }), closed);
});
