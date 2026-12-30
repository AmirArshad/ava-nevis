'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, outline, plain, settle } = require('./renderer-page-helpers');

const QUESTION = { role: 'user', content: 'What was decided?' };
const ALL = { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
const FILTERED = { ...ALL, type: 'selected_meetings', meetingIds: ['7'], tags: ['lecture'] };

/** Renders one chat. `calls` holds what the page called, `text(class)` the text of matching elements. */
function chat({ messages = [], scope = ALL, meetings = [{ id: '7', title: 'Standup' }], state = {}, globals = {}, missing } = {}) {
  const calls = [];
  const loaded = loadRendererPage({ globals, missing });
  const { page, byId } = loaded;
  loaded.set({
    meetings,
    '__state': { draftKey: 'thread:t1', activeThread: { id: 't1', scope, messages }, eligibility: { eligible: true }, sending: false, ...state },
  });
  loaded.run('Object.assign(chatState, __state)');
  const spy = (name, result) => { page[name] = (...args) => { calls.push([name, ...args.filter((arg) => !arg?.tagName).map(plain)]); return result; }; };
  loaded.set({ triggerAudioImportFromUi: (_, options) => calls.push(['triggerAudioImportFromUi', plain(options)]) });
  for (const name of ['sendCurrentChatQuestion', 'toggleChatScopePopover', 'sendChatQuestionText', 'openMeetingAtTimestamp', 'showAppToast',
    'activateTab', 'autoResizeChatInput', 'renderChatOnboardingAndComposer', 'syncChatProgressBanner']) spy(name);
  spy('applyChatScope', Promise.resolve(true));
  page.renderChatStream();
  const messagesEl = byId('chat-messages');
  const all = (className) => messagesEl.querySelectorAll(`.${className}`);
  return { ...loaded, calls, messagesEl, all, text: (className) => all(className).map((element) => element.textContent) };
}

test('an empty chat without recordings offers import, record and General chat', () => {
  const { byId, calls, document, set } = chat({ meetings: [], state: { activeThread: null } });
  const grid = byId('chat-starter-prompts');
  assert.equal(byId('chat-empty-state').hidden, false);
  assert.equal(grid.classList.contains('chat-empty-actions'), true);
  assert.deepEqual(grid.children.map((button) => [button.dataset.emptyAction, button.textContent, button.disabled]),
    [['import', 'Import audio or video', false], ['record', 'Record audio', false], ['general', 'Use General chat', true]]);
  calls.length = 0;
  grid.children.forEach((button) => button.click());
  assert.deepEqual(calls, [
    ['triggerAudioImportFromUi', { openHistory: true }], ['activateTab', 'record'],
    ['applyChatScope', { type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] }],
  ]);
  assert.equal(document.activeElement.id, 'record-btn');
  calls.length = 0;
  set({ triggerAudioImportFromUi: undefined });
  let clicked = 0;
  byId('import-audio-button').addEventListener('click', () => { clicked += 1; });
  grid.children[0].click();
  assert.deepEqual([calls, clicked], [[['activateTab', 'history']], 1]);
});

test('General chat stays available only while a model can answer and no scope change is running', () => {
  const disabled = (state) => chat({ meetings: [], state: { activeThread: { id: 't1', messages: [] }, ...state } })
    .byId('chat-starter-prompts').children[2].disabled;
  assert.equal(disabled({}), false);
  assert.equal(disabled({ scopeUpdatePending: true }), true);
  assert.equal(disabled({ eligibility: { eligible: false } }), true);
  assert.equal(disabled({ draftKey: 'thread:other' }), true);
});

test('an empty chat with recordings offers starter questions and sends the clicked one', () => {
  const { byId, calls, run } = chat();
  const grid = byId('chat-starter-prompts');
  assert.equal(grid.classList.contains('chat-empty-actions'), false);
  assert.equal(grid.children.length, 3);
  assert.deepEqual(grid.children.map((button) => button.disabled), [false, false, false]);
  calls.length = 0;
  byId('chat-input').value = 'half a question';
  grid.children[1].click();
  assert.equal(byId('chat-input').value, 'half a question', 'typed text stays');
  assert.deepEqual(calls, [['sendChatQuestionText', grid.children[1].textContent]]);
  calls.length = 0;
  run('chatState.eligibility = { eligible: false }');
  grid.children[1].click();
  assert.deepEqual(calls, [], 'a model that is gone by now sends nothing');
  run('chatState.eligibility = { eligible: true }; chatState.sending = true');
  byId('chat-input').value = 'my draft';
  grid.children[1].click();
  assert.deepEqual([calls, byId('chat-input').value], [[], 'my draft'], 'a running answer in another chat keeps running');
  assert.equal(chat({ state: { sending: true, sendingKey: 'thread:other' } }).byId('chat-starter-prompts').children[0].disabled, true);
  const titled = chat({ scope: { ...FILTERED, tags: [] } });
  titled.calls.length = 0;
  const first = titled.byId('chat-starter-prompts').children[0];
  assert.equal(first.textContent, 'Summarize the main points from "\u2068Standup\u2069".');
  first.click();
  assert.deepEqual(titled.calls, [['sendChatQuestionText', 'Summarize the main points from "Standup".']], 'the model gets the title only');
  const general = chat({ meetings: [], scope: { ...ALL, type: 'none' } }).byId('chat-starter-prompts');
  assert.deepEqual([general.children.length, general.children[0].disabled], [3, false]);
  assert.equal(chat({ state: { draftKey: 'thread:other' } }).byId('chat-starter-prompts').children[0].disabled, true);
  assert.equal(chat({ state: { eligibility: { eligible: false } } }).byId('chat-starter-prompts').children[0].disabled, true);
});

test('messages replace the empty state and scroll to the end after the next frame', () => {
  const frames = [];
  const { byId, messagesEl, calls, page } = chat({ messages: [QUESTION, { role: 'assistant', content: 'Ship it.' }], globals: { requestAnimationFrame: (run) => frames.push(run) } });
  assert.equal(byId('chat-empty-state').hidden, true);
  assert.equal(byId('chat-starter-prompts').children.length, 0);
  assert.deepEqual(messagesEl.children.map((turn) => [turn.className, turn.tagName]), [['chat-turn-user', 'DIV'], ['chat-turn-assistant', 'ARTICLE']]);
  assert.equal(calls.at(-1)[0], 'syncChatProgressBanner');
  byId('chat-stream-scroll').scrollHeight = 900;
  assert.equal(frames.length, 1);
  frames[0]();
  assert.equal(byId('chat-stream-scroll').scrollTop, 900);
  page.renderChatStream();
  assert.equal(messagesEl.children.length, 2, 'a new render replaces the old one');
  const empty = [];
  chat({ globals: { requestAnimationFrame: (run) => empty.push(run) } });
  assert.equal(empty.length, 0);
  assert.deepEqual(chat({ missing: ['chat-messages'] }).calls, [], 'a page without the message list renders nothing');
});

test('a notice shows its text and its actions ask the preceding question again', async () => {
  const notice = { role: 'assistant', status: 'no_matching_excerpts', searchedMeetingCount: 3, scopeFiltered: true };
  const { all, text, calls } = chat({ messages: [QUESTION, notice], scope: FILTERED, state: { popoverOpen: true } });
  assert.equal(all('chat-status-callout')[0].className, 'chat-status-callout is-no_matching_excerpts');
  assert.deepEqual(text('chat-callout-title'), ['No matching passages found in the selected recordings.']);
  assert.deepEqual(text('chat-callout-explanation'), []);
  assert.deepEqual(text('chat-callout-detail'), ['Searched 3 recordings']);
  const buttons = all('chat-callout-action-btn');
  assert.deepEqual(buttons.map((button) => [button.textContent, button.disabled]),
    [['Search all recordings', false], ['Reset filters', false], ['Ask without recordings', false]]);
  assert.equal(all('chat-copy-answer-btn').length, 0, 'a notice has no answer to copy');
  calls.length = 0;
  buttons[0].click();
  await settle();
  assert.deepEqual(calls, [['applyChatScope', ALL], ['toggleChatScopePopover', false],
    ['sendChatQuestionText', QUESTION.content, { overrideScope: ALL }]]);

  const failed = chat({ messages: [QUESTION, { role: 'assistant', status: 'verification_failed' }] });
  assert.equal(chat({ messages: [QUESTION, { role: 'assistant', status: 'insufficient_evidence', evidenceCount: 2, content: 'Too little.' }] })
    .text('chat-callout-explanation')[0], 'Too little.');
  failed.calls.length = 0;
  failed.all('chat-callout-action-btn')[0].click();
  await settle();
  assert.deepEqual(failed.calls, [['sendChatQuestionText', QUESTION.content, { overrideScope: null }]], 'Retry keeps the scope');
});

test('a notice action stops when the chat cannot send, the scope change fails or the user left', async () => {
  const messages = [QUESTION, { role: 'assistant', status: 'no_matching_excerpts' }];
  for (const change of ['chatState.sending = true', 'chatState.scopeUpdatePending = true', 'chatState.eligibility = { eligible: false }', "chatState.draftKey = 'thread:x'"]) {
    const { all, calls, run } = chat({ messages, scope: FILTERED });
    calls.length = 0;
    run(change);
    all('chat-callout-action-btn')[0].click();
    await settle();
    assert.deepEqual(calls, [], change);
  }
  const refused = chat({ messages, scope: FILTERED });
  refused.page.applyChatScope = async () => false;
  refused.calls.length = 0;
  refused.all('chat-callout-action-btn')[0].click();
  await settle();
  assert.deepEqual(refused.calls, []);
  const left = chat({ messages, scope: FILTERED });
  left.page.applyChatScope = async () => { left.run('chatState.navigation = 99'); return true; };
  left.calls.length = 0;
  left.all('chat-callout-action-btn')[0].click();
  await settle();
  assert.deepEqual(left.calls, []);
  for (const state of [{ sending: true }, { scopeUpdatePending: true }, { eligibility: { eligible: false } }, { draftKey: 'thread:x' }]) {
    assert.equal(chat({ messages, scope: FILTERED, state }).all('chat-callout-action-btn')[0].disabled, true, JSON.stringify(state));
  }
});

test('a notice uses the nearest earlier question and has no actions without one', () => {
  const notice = { role: 'assistant', status: 'verification_failed' };
  assert.equal(chat({ messages: [notice] }).all('chat-callout-actions').length, 0);
  const { all, calls } = chat({ messages: [QUESTION, { role: 'user', content: 'And who?' }, { role: 'user', content: '' }, notice] });
  calls.length = 0;
  all('chat-callout-action-btn')[0].click();
  assert.equal(calls[0][1], 'And who?');
});

test('an answer that is limited to a period says so and is asked again over everything', async () => {
  const answered = { role: 'assistant', content: 'Ship it.', status: 'answered', detectedDateFilter: '2026-12-01 – 2026-12-05' };
  const nothing = { role: 'assistant', status: 'no_matching_excerpts', searchedMeetingCount: 3, detectedDateFilter: '2026-12-01 – 2026-12-05' };
  for (const [message, scope, label] of [
    [answered, ALL, 'Search everything'], [nothing, ALL, 'Search everything'], [nothing, FILTERED, 'Search without this period'],
  ]) {
    const { all, text, calls } = chat({ messages: [QUESTION, message], scope });
    assert.match(text('chat-period-row')[0], /^Searched 1 to 5 December 2026 only\./);
    const [button] = all('chat-period-btn');
    assert.deepEqual([button.textContent, button.tagName, button.disabled], [label, 'BUTTON', false]);
    assert.equal(button.getAttribute('aria-describedby'), all('chat-period-row')[0].children[0].id);
    calls.length = 0;
    button.click();
    await settle();
    assert.deepEqual(calls, [['sendChatQuestionText', QUESTION.content, { overrideScope: null, ignorePeriod: true }]], 'the scope stays');
  }
  const messages = [QUESTION, answered];
  assert.equal(chat({ messages, scope: { ...ALL, type: 'none' } }).all('chat-period-btn').length, 0);
  assert.equal(chat({ messages: [answered] }).all('chat-period-btn').length, 0, 'the question is gone');
  assert.equal(chat({ messages: [QUESTION, { role: 'assistant', content: 'Ship it.' }] }).all('chat-period-row').length, 0);
  for (const state of [{ sending: true, sendingKey: 'thread:other' }, { scopeUpdatePending: true }, { eligibility: { eligible: false } }]) {
    const blocked = chat({ messages, state });
    assert.equal(blocked.all('chat-period-btn')[0].disabled, true, JSON.stringify(state));
  }
  const running = chat({ messages });
  running.run('chatState.sending = true');
  running.calls.length = 0;
  running.all('chat-period-btn')[0].click();
  await settle();
  assert.deepEqual(running.calls, [], 'an answer in another chat keeps running');
  running.run('chatState.sending = false');
  running.page.renderChatStream();
  assert.equal(running.all('chat-period-btn')[0].disabled, false, 'the button works when that answer is done');
});

test('Retry of a question over everything stays over everything', async () => {
  const { all, calls } = chat({ messages: [QUESTION, { role: 'assistant', status: 'verification_failed', ignorePeriod: true }] });
  calls.length = 0;
  all('chat-callout-action-btn')[0].click();
  await settle();
  assert.deepEqual(calls, [['sendChatQuestionText', QUESTION.content, { overrideScope: null, ignorePeriod: true }]]);
});

test('the sources drawer lists each citation with its time, tag, speaker and excerpt', () => {
  const citations = [
    { meetingId: '7', meetingTitle: 'Standup', startSec: 65, tag: 'lecture', speaker: 'Ana', meetingDate: '2026-03-04T10:00:00Z', excerpt: 'We ship.', endSec: 70 },
    { meetingId: '8', startSec: 5, tag: 'custom' },
    { meetingId: '9', meetingTitle: 'Retro', kind: 'summary' },
    { meetingId: '10' },
  ];
  const { all, text, calls, run } = chat({ messages: [QUESTION, { role: 'assistant', content: 'Yes.', citations }] });
  assert.equal(all('chat-sources-drawer')[0].children[0].textContent, 'Sources (4)');
  const pills = all('chat-citation-pill');
  assert.deepEqual(pills.map((pill) => pill.textContent), ['Standup · 01:05', 'Recording · 00:05', 'Retro · Summary', 'Recording']);
  assert.deepEqual(pills.map((pill) => pill.querySelectorAll('.chat-citation-time').map((time) => time.textContent)),
    [['01:05'], ['00:05'], [], []]);
  const chips = all('chat-source-tag-chip');
  assert.deepEqual(chips.map((chip) => [chip.dataset.tag, chip.textContent]), [['lecture', 'Lecture / Study'], [undefined, 'custom']]);
  const head = all('chat-source-item-head')[0];
  // The day comes first, as on the page of a recording.
  assert.match(head.textContent, /Ana · 4 Mar 2026, \d\d:00$/);
  assert.deepEqual(text('chat-source-excerpt'), ['We ship.', '', '', '']);
  calls.length = 0;
  pills[0].click();
  assert.deepEqual(calls, [['openMeetingAtTimestamp', '7', 65, 'transcript', { endSec: 70 }]]);
});

test('a notice shows the sources that were inspected, an answer does not', () => {
  const inspectedSources = [{ meetingId: '7', startSec: 1 }];
  const insufficient = { role: 'assistant', status: 'insufficient_evidence', inspectedSources };
  assert.equal(chat({ messages: [QUESTION, insufficient] }).all('chat-sources-drawer')[0].children[0].textContent, 'Sources checked (1)');
  assert.equal(chat({ messages: [QUESTION, { role: 'assistant', content: 'x', inspectedSources }] }).all('chat-sources-drawer').length, 0);
});

test('the line under an answer names the model and copies the answer', async () => {
  const written = [];
  const timers = [];
  const cleared = [];
  const answer = { role: 'assistant', content: 'Ship it.', modelName: 'Model One', chatMode: 'general' };
  const { all, text, calls, page } = chat({
    messages: [QUESTION, answer, { role: 'assistant', content: 'Two' }],
    globals: { setTimeout: (run, ms) => { timers.push({ run, ms }); return timers.length; }, clearTimeout: (id) => cleared.push(id) },
  });
  assert.deepEqual(text('chat-turn-meta-text'), ['Model One · General chat (no recordings)']);
  assert.equal(all('chat-turn-meta-row')[0].classList.contains('is-general-mode'), true);
  assert.equal(all('chat-turn-meta-row')[1].classList.contains('is-general-mode'), false);
  const [first, second] = all('chat-copy-answer-btn');
  page.navigator.clipboard = { writeText: async (value) => { written.push(value); } };
  timers.length = 0;
  first.click();
  await settle();
  assert.deepEqual(written, ['Ship it.']);
  assert.notEqual(outline(first.children[0]), outline(second.children[0]), 'the icon changes too');
  assert.deepEqual([first.textContent, first.className, second.textContent], ['Copied', 'chat-copy-answer-btn is-copied', 'Copy']);
  first.click();
  second.click();
  await settle();
  assert.deepEqual(cleared, [1], 'a second click restarts the timer of that answer only');
  assert.deepEqual(timers.map(({ ms }) => ms), [1500, 1500, 1500]);
  timers[1].run();
  assert.deepEqual([first.textContent, second.textContent], ['Copy', 'Copied']);
  first.click();
  await settle();
  assert.deepEqual(cleared, [1], 'a finished timer is forgotten');
  page.navigator.clipboard = undefined;
  calls.length = 0;
  second.click();
  await settle();
  assert.deepEqual(calls, [['showAppToast', 'Couldn’t copy the answer.', 'error']]);
});

test('a question being sent shows with the draft of its answer', () => {
  const sending = { sending: true, sendingKey: 'thread:t1', optimisticQuestion: 'New one?' };
  const draft = chat({ messages: [QUESTION], state: { ...sending, streamingDraft: 'Thinking' } });
  assert.deepEqual(draft.text('chat-user-bubble'), ['What was decided?', 'New one?']);
  assert.match(outline(draft.messagesEl.children[2]), /^<article\.chat-turn-assistant\.is-streaming><div#chat-streaming-draft-body\.chat-markdown>/);
  assert.equal(draft.messagesEl.children[2].textContent, 'Thinking');
  assert.equal(chat({ state: sending }).messagesEl.children.length, 1);
  const elsewhere = chat({ state: { ...sending, sendingKey: 'thread:t2', streamingDraft: 'x' } });
  assert.equal(elsewhere.messagesEl.children.length, 0);
  assert.equal(elsewhere.byId('chat-empty-state').hidden, false);
});

test('text of a person, a recording or the model follows its own direction', () => {
  const citation = { evidenceId: 'E1', meetingId: '7', meetingTitle: 'جلسه', startSec: 5, speaker: 'سارا', excerpt: 'قیمت ثابت است.' };
  const { all, run, byId, page } = chat({
    messages: [
      { role: 'user', content: 'قیمت چیست؟' }, { role: 'assistant', content: 'ثابت.', citations: [citation] },
      QUESTION, { role: 'assistant', status: 'insufficient_evidence', evidenceCount: 1, content: 'چیزی نیست.' },
    ],
  });
  const dir = (className) => all(className).map((element) => element.getAttribute('dir'));
  assert.deepEqual(dir('chat-user-bubble'), ['auto', 'auto']);
  assert.deepEqual(dir('chat-source-excerpt'), ['auto']);
  assert.deepEqual(dir('chat-citation-pill'), ['auto']);
  assert.deepEqual(dir('chat-source-speaker'), ['auto']);
  assert.deepEqual([...dir('chat-callout-title'), ...dir('chat-callout-explanation')], ['auto', 'auto']);
  run("chatState.threads = [{ id: 't1', title: 'قیمت' }]");
  page.renderChatThreadSidebar();
  assert.equal(byId('chat-thread-list').querySelectorAll('.chat-thread-item-title')[0].getAttribute('dir'), 'auto');
});

test('an answer shows its language hint after its sources, which is not an error', () => {
  const answer = (extra) => ({ role: 'assistant', status: 'complete', content: 'Yes.', modelName: 'Bonsai', ...extra });
  const shown = (extra) => chat({ messages: [QUESTION, answer(extra)] }).all('language-advice');
  assert.equal(shown({}).length, 0);
  assert.equal(shown({ languageHint: 'something_new' }).length, 0);
  const [hint] = shown({ languageHint: 'recordings_in_other_language', hintLanguages: ['it', 'fa'] });
  assert.match(hint.textContent, /Italian.*Persian/);
  assert.equal(hint.getAttribute('role'), null, 'a redraw does not read it out again');
  assert.equal(hint.classList.contains('error'), false);
  assert.match(shown({ languageHint: 'model_best_in_english' })[0].textContent, /works best in English/);
});

test('an answer with something left out says so right below it, and so does its copy', async () => {
  const NOTE = 'Part of this answer was left out because it was not found in your recordings.';
  const answer = (extra) => ({ role: 'assistant', status: 'answered', content: 'Yes.', citations: [{ meetingId: '7', startSec: 5 }], ...extra });
  for (const leftOutLines of [1, 7]) {
    const { all, page, messagesEl } = chat({ messages: [QUESTION, answer({ leftOutLines })] });
    const [note] = all('language-advice');
    assert.deepEqual([note.textContent, note.getAttribute('role'), all('chat-markdown')[0].textContent], [NOTE, null, 'Yes.']);
    const order = messagesEl.children[1].children.map((element) => element.className);
    assert.deepEqual(order.slice(0, 3), ['chat-markdown', note.className, 'chat-sources-drawer']);
    const written = [];
    page.navigator.clipboard = { writeText: async (value) => { written.push(value); } };
    all('chat-copy-answer-btn')[0].click();
    await settle(); // eslint-disable-line no-await-in-loop
    assert.deepEqual(written, [`Yes.\n\n${NOTE}`]);
  }
  // An old chat, and a refused answer with its own text and its Retry.
  for (const leftOutLines of [undefined, 0, -1, '2', true, 0.5, [5], 1e99]) {
    assert.equal(chat({ messages: [QUESTION, answer({ leftOutLines })] }).all('language-advice').length, 0, String(leftOutLines));
  }
  const refused = chat({ messages: [QUESTION, answer({ status: 'verification_failed', leftOutLines: 1 })] });
  assert.deepEqual([refused.all('language-advice').length, refused.all('chat-callout-action-btn')[0].textContent], [0, 'Retry']);
  // A shown answer has no Retry, with or without the note.
  assert.equal(chat({ messages: [QUESTION, answer({ leftOutLines: 1 })] }).all('chat-callout-action-btn').length, 0);
});

test('the answer takes the place of its draft, so a line that was left out does not stay on screen', async () => {
  const LEFT_OUT = 'Nobody said who signs.';
  let finish;
  const loaded = loadRendererPage({
    electronAPI: {
      askHistory: () => new Promise((resolve) => { finish = resolve; }),
      listChatThreads: async () => ({ threads: [{ id: 't1' }] }),
    },
  });
  const { page, byId, run, set } = loaded;
  set({ meetings: [], summaryLibrary: () => null });
  run("Object.assign(chatState, { draftKey: 'thread:t1', activeThread: { id: 't1', messages: [] }, eligibility: { eligible: true } })");
  const shown = () => byId('chat-messages').textContent;
  const asking = page.sendChatQuestionText(QUESTION.content);
  run(`chatState.streamingDraft = 'We ship. ${LEFT_OUT}'`);
  page.renderChatStream();
  assert.ok(shown().includes(LEFT_OUT), 'the draft is not checked yet');
  finish({ thread: { id: 't1', messages: [QUESTION, { role: 'assistant', status: 'answered', content: 'We ship.', leftOutLines: 1 }] } });
  await asking;
  assert.equal(shown().includes(LEFT_OUT), false);
  assert.match(shown(), /We ship\..*Part of this answer was left out/s);
  assert.equal(byId('chat-messages').querySelectorAll('.is-streaming').length, 0);
  assert.equal(run('chatState.streamingDraft'), '');
});
