'use strict';

/**
 * What askHistory hands on: the earlier turns it takes along, the retrieval and answer payloads,
 * the saved turn, the result and the events. Nothing else may reach the prompt or the window.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ANSWERED, EVIDENCE, MODEL_ID, RETRIEVED, cancel, createChatHarness } = require('./ask-history-harness');

const CITATION = Object.freeze({ ...EVIDENCE, tag: 'call', speaker: 'Alice', passageKey: 'm1:3' });
const ELSEWHERE = Object.freeze({ ...CITATION, meetingId: 'm2', tag: 'lecture', meetingDate: '2026-10-01', speaker: 'Bob', passageKey: 'm2:1' });
const user = (content) => ({ role: 'user', content });
const assistant = (content, extra = {}) => ({ role: 'assistant', content, status: 'answered', citations: [CITATION], ...extra });
const TURN = [user('When is launch?'), assistant('In December [E1].')];

/** Stores one thread with these messages and returns its id. */
function seedThread(h, messages, scope = { type: 'all' }) {
  fs.mkdirSync(h.store.getChatDir(), { recursive: true });
  fs.writeFileSync(h.store.getThreadsPath(), JSON.stringify({ schemaVersion: 1, threads: [{ id: 'thread-1', title: 'Seeded', scope, messages }] }));
  return 'thread-1';
}

async function askInThread(t, messages, ask = {}, options = {}) {
  const h = createChatHarness(t, options);
  const outcome = await h.ask({ threadId: seedThread(h, messages), question: 'What else?', ...ask });
  assert.equal(outcome.error, undefined);
  return { h, ...outcome };
}

const KEPT = [
  ['no filter', { type: 'all' }, TURN, true],
  ['no filter, and an answer without citations', { type: 'all' }, [TURN[0], assistant('In December.', { citations: [] })], true],
  ['the cited recording', { type: 'selected_meetings', meetingIds: ['m1'] }, TURN, true],
  ['another recording', { type: 'selected_meetings', meetingIds: ['m2'] }, TURN, false],
  ['no recording at all', { type: 'selected_meetings', meetingIds: [] }, TURN, false],
  ['one of two cited recordings', { type: 'selected_meetings', meetingIds: ['m1'] }, [TURN[0], assistant('Both.', { citations: [CITATION, ELSEWHERE] })], false],
  ['both cited recordings', { type: 'selected_meetings', meetingIds: ['m1', 'm2'] }, [TURN[0], assistant('Both.', { citations: [CITATION, ELSEWHERE] })], true],
  ['the cited tag', { type: 'all', tags: ['call'] }, TURN, true],
  ['another tag', { type: 'all', tags: ['lecture'] }, TURN, false],
  ['from the cited day', { type: 'all', dateFrom: '2026-11-18' }, TURN, true],
  ['from the day after', { type: 'all', dateFrom: '2026-11-19' }, TURN, false],
  ['up to the cited day', { type: 'all', dateTo: '2026-11-18' }, TURN, true],
  ['up to the day before', { type: 'all', dateTo: '2026-11-17' }, TURN, false],
  ['a range around the cited day', { type: 'all', dateFrom: '2026-11-01', dateTo: '2026-11-30' }, TURN, true],
  ['a date, and a citation without one', { type: 'all', dateFrom: '2026-01-01' }, [TURN[0], assistant('When?', { citations: [{ ...CITATION, meetingDate: '' }] })], false],
  ['only a last date, and a citation without one', { type: 'all', dateTo: '2026-12-31' }, [TURN[0], assistant('When?', { citations: [{ ...CITATION, meetingDate: '' }] })], false],
  ['a tag, and an answer without citations', { type: 'all', tags: ['call'] }, [TURN[0], assistant('In December.', { citations: [] })], false],
  ['a tag, and an answer that did not verify', { type: 'all', tags: ['call'] }, [TURN[0], assistant('Hm.', { status: 'verification_failed' })], false],
  ['a tag, and an answer without its question', { type: 'all', tags: ['call'] }, [assistant('Lost.'), assistant('Lost too.')], false],
  ['a tag, and a question without its answer', { type: 'all', tags: ['call'] }, [user('Lost?'), user('Lost too?')], false],
];
for (const [name, scope, messages, kept] of KEPT) {
  test(`an earlier turn ${kept ? 'is taken along' : 'is left out'}: ${name}`, async (t) => {
    const { h } = await askInThread(t, messages, { scope });
    const request = h.requestFor('retrieve');
    assert.equal('threadContext' in request, kept);
    assert.equal('history' in request, kept);
    assert.equal(h.requestFor('answer').history.length, kept ? 2 : 0);
  });
}

const EARLIER_TURNS = [
  ['no earlier turn', [], undefined, undefined],
  ['one answered turn', TURN, { lastCitedMeetingIds: ['m1'], lastQuestion: 'When is launch?' }, {
    lastQuestion: 'When is launch?', lastCitedMeetingIds: ['m1'], lastCitedPassageKeys: ['m1:3'], speakers: ['Alice'], lastAssistantSummary: 'In December.',
  }],
  ['the last of two answered turns', [...TURN, user('Who said so?'), assistant('He did.', { citations: [ELSEWHERE] })],
    { lastCitedMeetingIds: ['m2'], lastQuestion: 'Who said so?' }, {
      lastQuestion: 'Who said so?', lastCitedMeetingIds: ['m2'], lastCitedPassageKeys: ['m2:1'], speakers: ['Bob'], lastAssistantSummary: 'He did.',
    }],
  ['an answered turn before one that did not verify', [...TURN, user('Really?'), assistant('Hm.', { status: 'verification_failed', citations: [ELSEWHERE] })],
    { lastCitedMeetingIds: ['m1'], lastQuestion: 'When is launch?' }, {
      lastQuestion: 'When is launch?', lastCitedMeetingIds: ['m1'], lastCitedPassageKeys: ['m1:3'], speakers: ['Alice'], lastAssistantSummary: 'In December.',
    }],
  ['citations from the turn before the last answer', [
    ...TURN, user('Hm?'), assistant('Hm.', { status: 'verification_failed', citations: [ELSEWHERE] }), user('And why?'), assistant('No idea.', { citations: [] }),
  ], { lastCitedMeetingIds: ['m1'], lastQuestion: 'And why?' }, {
    lastQuestion: 'And why?', lastCitedMeetingIds: ['m1'], lastCitedPassageKeys: ['m1:3'], speakers: ['Alice'], lastAssistantSummary: 'No idea.',
  }],
  ['citations from two turns before the last answer', [
    ...TURN, user('Hm?'), assistant('Hm.', { citations: [] }), user('And why?'), assistant('No idea.', { citations: [] }),
  ], { lastCitedMeetingIds: ['m1'], lastQuestion: 'And why?' }, {
    lastQuestion: 'And why?', lastCitedMeetingIds: ['m1'], lastCitedPassageKeys: ['m1:3'], speakers: ['Alice'], lastAssistantSummary: 'No idea.',
  }],
  ['the nearest of two earlier turns with citations', [
    ...TURN, user('Who?'), assistant('He did.', { citations: [ELSEWHERE] }), user('And why?'), assistant('No idea.', { citations: [] }),
  ], { lastCitedMeetingIds: ['m2'], lastQuestion: 'And why?' }, {
    lastQuestion: 'And why?', lastCitedMeetingIds: ['m2'], lastCitedPassageKeys: ['m2:1'], speakers: ['Bob'], lastAssistantSummary: 'No idea.',
  }],
  ['only turns that did not verify', [
    user('First?'), assistant('Hm.', { status: 'verification_failed' }), user('Second?'), assistant('Hm.', { status: 'no_matching_excerpts' }),
  ], { lastCitedMeetingIds: [], lastQuestion: 'Second?' }, undefined],
  ['an empty question before a turn that did not verify', [user('Why?'), user(''), assistant('Hm.', { status: 'verification_failed' })],
    { lastCitedMeetingIds: [], lastQuestion: 'Why?' }, undefined],
  ['an answer without citations', [user('Why?'), assistant('No idea.', { citations: [] })], { lastCitedMeetingIds: [], lastQuestion: 'Why?' }, {
    lastQuestion: 'Why?', lastAssistantSummary: 'No idea.',
  }],
  ['an answer that is only a citation mark', [user('Why?'), assistant('[E1]', { citations: [{ ...CITATION, passageKey: ' ', speaker: '' }] })],
    { lastCitedMeetingIds: ['m1'], lastQuestion: 'Why?' }, undefined],
  ['only a passage key to go by', [user('Why?'), assistant('[E1]', { citations: [{ ...CITATION, speaker: 'unknown' }] })],
    { lastCitedMeetingIds: ['m1'], lastQuestion: 'Why?' }, { lastQuestion: 'Why?', lastCitedMeetingIds: ['m1'], lastCitedPassageKeys: ['m1:3'] }],
  ['only a speaker to go by', [user('Why?'), assistant('[E1]', { citations: [{ ...CITATION, passageKey: '' }] })],
    { lastCitedMeetingIds: ['m1'], lastQuestion: 'Why?' }, { lastQuestion: 'Why?', lastCitedMeetingIds: ['m1'], speakers: ['Alice'] }],
  ['the same recording cited twice, and generic speakers', [user('Why?'), assistant('So.', { citations: [CITATION, CITATION, { ...CITATION, speaker: 'Speaker 2' }] })],
    { lastCitedMeetingIds: ['m1'], lastQuestion: 'Why?' }, {
      lastQuestion: 'Why?', lastCitedMeetingIds: ['m1'], lastCitedPassageKeys: ['m1:3'], speakers: ['Alice'], lastAssistantSummary: 'So.',
    }],
  ['a question about someone who was not cited', [user('What did Carol say?'), assistant('So.')], { lastCitedMeetingIds: ['m1'], lastQuestion: 'What did Carol say?' }, {
    lastQuestion: 'What did Carol say?', lastCitedMeetingIds: ['m1'], lastCitedPassageKeys: ['m1:3'], lastAssistantSummary: 'So.',
  }],
  ['a question about someone else whose answer names the cited speaker', [user('What did Carol say?'), assistant('Ask alice.')],
    { lastCitedMeetingIds: ['m1'], lastQuestion: 'What did Carol say?' }, {
      lastQuestion: 'What did Carol say?', lastCitedMeetingIds: ['m1'], lastCitedPassageKeys: ['m1:3'], speakers: ['Alice'], lastAssistantSummary: 'Ask alice.',
    }],
  ['an answer whose question is lost', [assistant('So.')], { lastCitedMeetingIds: ['m1'], lastQuestion: '' }, {
    lastCitedMeetingIds: ['m1'], lastCitedPassageKeys: ['m1:3'], speakers: ['Alice'], lastAssistantSummary: 'So.',
  }],
  ['an empty question before the answer', [user('Why?'), user(''), assistant('So.', { citations: [] })], { lastCitedMeetingIds: [], lastQuestion: 'Why?' }, {
    lastQuestion: 'Why?', lastAssistantSummary: 'So.',
  }],
  ['grounded turns before a General chat', [...TURN, user('Haiku?'), assistant('Snow.', { chatMode: 'general', citations: [] })], undefined, undefined],
];
for (const [name, messages, threadContext, priorTurnContext] of EARLIER_TURNS) {
  test(`what the retrieval learns from earlier turns: ${name}`, async (t) => {
    const request = (await askInThread(t, messages)).h.requestFor('retrieve');
    assert.deepEqual(request.threadContext, threadContext);
    assert.deepEqual(request.priorTurnContext, priorTurnContext);
  });
}

const INFERENCE = Object.freeze({ contextTokens: 16384, family: 'gemma', promptFormat: 'gemma', disableThinking: false });
const DEFAULT_INFERENCE = { contextTokens: 32768, family: 'qwen', promptFormat: 'chatml', disableThinking: true };
const FOUND = { ...RETRIEVED, searchedMeetingCount: 3, detectedDateFilter: '2026-11', retrievalMode: 'targeted' };
/** What the language of the next answer can follow. `chat-answer-language.test.js` has the rest. */
const CHAT_LANGUAGE = { samples: ['When is launch?', 'In December [E1].'] };
const HISTORY = [{ role: 'user', content: 'When is launch?' }, { role: 'assistant', content: 'In December [E1].', citations: [{ meetingTitle: 'Launch Sync' }] }];

/** The Hugging Face variables every Python child of a question gets, and nothing else of the host. */
function checkOfflineEnv(env, extra = {}) {
  const { HF_TOKEN_PATH, HF_HUB_OFFLINE, TRANSFORMERS_OFFLINE, ...rest } = env;
  assert.equal(HF_TOKEN_PATH, os.devNull);
  assert.equal(HF_HUB_OFFLINE, '1');
  assert.equal(TRANSFORMERS_OFFLINE, '1');
  assert.deepEqual(Object.fromEntries(Object.entries(rest).filter(([name]) => !/^HF_|^HUGG/.test(name))), extra);
  assert.deepEqual(Object.entries(rest).filter(([name, value]) => /TOKEN/.test(name) && value), []);
}

test('the retrieval gets the question, the scope and the earlier turns, and no more', async (t) => {
  const scope = { type: 'all', tags: ['call'], dateFrom: '2026-11-01' };
  const { h } = await askInThread(t, TURN, { question: '  What\n else? ', scope }, { inference: INFERENCE });
  assert.deepEqual(h.requestFor('retrieve'), {
    op: 'retrieve',
    recordingsDir: path.join(h.tmpDir, 'recordings'),
    indexPath: path.join(h.tmpDir, 'search', 'index.sqlite'),
    question: 'What else?',
    scope: { ...scope, meetingIds: [], dateTo: null },
    contextTokens: 16384,
    history: HISTORY,
    threadContext: { lastCitedMeetingIds: ['m1'], lastQuestion: 'When is launch?' },
    priorTurnContext: {
      lastQuestion: 'When is launch?', lastCitedMeetingIds: ['m1'], lastCitedPassageKeys: ['m1:3'], speakers: ['Alice'], lastAssistantSummary: 'In December.',
    },
    chatLanguage: CHAT_LANGUAGE,
    sync: false,
  });
  assert.deepEqual(h.spawns.map(({ label, args, trackedAs }) => [label, args, trackedAs]), [['two-phase', ['-m', 'history_qa.qa_runner', '--two-phase'], 'tracked']]);
  checkOfflineEnv(h.spawns[0].env);
});

for (const server of [true, false]) {
  test(`a question over everything says so to the search and the prompt, and is stored so: ${server ? 'server' : 'one-shot'}`, async (t) => {
    const h = createChatHarness(t, { server, retrieval: { ...RETRIEVED, retrievalMode: 'targeted' } });
    const { result } = await h.ask({ ignorePeriod: true, scope: { type: 'all', dateFrom: '2026-11-01' } });
    assert.equal(h.requestFor('retrieve').ignorePeriod, true);
    assert.equal(h.requestFor('retrieve').scope.dateFrom, '2026-11-01', 'the filter the user set stays');
    assert.equal(h.requestFor('answer').ignorePeriod, true);
    assert.equal(result.assistantMessage.ignorePeriod, true);
    assert.equal((await h.readThreads())[0].messages[1].ignorePeriod, true);
  });
}

test('only a plain true leaves the period out, and never in General chat', async (t) => {
  const h = createChatHarness(t, { retrieval: { evidence: [], searchedMeetingCount: 1 } });
  await h.ask({ ignorePeriod: 'yes' });
  assert.equal('ignorePeriod' in h.requestFor('retrieve'), false);
  const general = createChatHarness(t);
  const { result } = await general.ask({ ignorePeriod: true, scope: { type: 'none' } });
  assert.equal('ignorePeriod' in general.requestFor('answer'), false);
  assert.equal('ignorePeriod' in result.assistantMessage, false);
});

test('a question over everything that finds nothing is stored so for Retry', async (t) => {
  const h = createChatHarness(t, { retrieval: { evidence: [], searchedMeetingCount: 1 } });
  const { result } = await h.ask({ ignorePeriod: true });
  assert.deepEqual([result.assistantMessage.status, result.assistantMessage.ignorePeriod], ['no_matching_excerpts', true]);
});

test('the separate retrieval call gets the folders as arguments', async (t) => {
  const h = createChatHarness(t, { stdinWritable: false, retrieval: { evidence: [] } });
  await h.ask();
  assert.deepEqual(h.spawns[1].args, [
    '-m', 'history_qa.retrieval', '--recordings-dir', path.join(h.tmpDir, 'recordings'), '--index-path', path.join(h.tmpDir, 'search', 'index.sqlite'), '--stdin-json',
  ]);
  assert.deepEqual(h.requestFor('retrieve'), {
    question: 'When is launch?', scope: { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] }, contextTokens: 32768, sync: false,
  });
});

// The whole prompt payload. General chat skips the retrieval, so every value of it is a default.
const GENERAL = { chatMode: 'general', evidence: [], searchedMeetingCount: 0, detectedDateFilter: '', retrievalMode: '' };
const GROUNDED = { chatMode: 'grounded', evidence: FOUND.evidence, searchedMeetingCount: 3, detectedDateFilter: '2026-11', retrievalMode: 'targeted' };
const GENERAL_TURN = [user('Closures?'), assistant('A function.', { chatMode: 'general', citations: [CITATION] })];
for (const [name, { ask, messages = [], server, inference, expected }] of [
  ['General chat', { ask: { scope: { type: 'none' } }, server: true, expected: { ...GENERAL, history: [], contextTokens: 32768, inferenceDescriptor: DEFAULT_INFERENCE } }],
  ['General chat with an earlier turn', {
    ask: { scope: { type: 'none' } }, messages: [...TURN, ...GENERAL_TURN], server: true, inference: INFERENCE,
    expected: {
      ...GENERAL, history: [{ role: 'user', content: 'Closures?' }, { role: 'assistant', content: 'A function.' }], contextTokens: 16384, inferenceDescriptor: INFERENCE,
      chatLanguage: { samples: ['Closures?', 'A function.', ...CHAT_LANGUAGE.samples] },
    },
  }],
  ['General chat in a one-shot run', {
    ask: { scope: { type: 'none' } }, server: false, expected: { ...GENERAL, history: [], contextTokens: 32768, inferenceDescriptor: DEFAULT_INFERENCE },
  }],
  ['a grounded question', { messages: TURN, server: true, inference: INFERENCE, expected: { ...GROUNDED, history: HISTORY, chatLanguage: CHAT_LANGUAGE, contextTokens: 16384, inferenceDescriptor: INFERENCE } }],
  ['a grounded question in a one-shot run', {
    messages: TURN, server: false, expected: { ...GROUNDED, history: HISTORY, chatLanguage: CHAT_LANGUAGE, contextTokens: 32768, inferenceDescriptor: DEFAULT_INFERENCE },
  }],
]) {
  test(`the whole prompt payload: ${name}`, async (t) => {
    const { h } = await askInThread(t, messages, ask, { server, inference, retrieval: FOUND });
    const { op, ...request } = h.requestFor('answer');
    const twoPhase = server && expected.chatMode === 'grounded';
    assert.equal(op, twoPhase ? 'answer' : undefined);
    assert.deepEqual(request, {
      question: 'What else?',
      ...expected,
      executionMode: server ? 'server' : 'cli',
      stream: server,
      ...(server
        ? { serverUrl: 'http://127.0.0.1:45678', serverToken: h.serverEnv.LLAMA_API_KEY }
        : { runtimeDir: h.runtimeDir, modelPath: path.join(h.tmpDir, `artifact-${MODEL_ID}.gguf`) }),
    });
    assert.match(h.serverEnv?.LLAMA_API_KEY || 'f'.repeat(64), /^[0-9a-f]{64}$/);
    if (twoPhase) return;
    const runner = h.spawns.at(-1);
    assert.deepEqual([runner.args, runner.trackedAs], [['-m', 'history_qa.qa_runner', '--stdin-json'], server ? 'tracked' : 'summary']);
    checkOfflineEnv(runner.env, { RUNTIME_ENV: '1' });
  });
}

test('the prompt payload names the cache type only where it is measured', async (t) => {
  const onWindows = { platform: 'win32', inference: INFERENCE };
  const direct = await askInThread(t, [], {}, onWindows);
  assert.deepEqual(direct.h.requestFor('answer').inferenceDescriptor, { ...INFERENCE, kvCacheType: 'q8_0' });
  // A Store build is not verified, and its runtime folder has no `extract` in it.
  const store = await askInThread(t, [], {}, { ...onWindows, distributionMode: 'store', bundled: true });
  assert.deepEqual(store.h.requestFor('answer').inferenceDescriptor, INFERENCE);
  assert.equal(store.h.requestFor('answer').executionMode, 'server');
});

// What is saved and returned. A field the runner leaves out comes from the retrieval.
const VERIFIED = { status: 'verification_failed', failureReason: 'missing_citations', answerMarkdown: 'Hm.', citations: [CITATION], inspectedSources: [ELSEWHERE], detectedDateFilter: '2026', retrievalMode: 'overview', searchedMeetingCount: 9, evidenceCount: 8 };
for (const [name, { ask = {}, answer, saved }] of [
  ['every field from the runner', {
    answer: VERIFIED, ask: { scope: { type: 'all', tags: ['call'] } }, saved: { ...VERIFIED, chatMode: 'grounded', scope: { type: 'all', tags: ['call'] } },
  }],
  ['no field from the runner', {
    answer: {}, saved: {
      status: 'answered', failureReason: null, answerMarkdown: '', citations: [], inspectedSources: [], detectedDateFilter: '2026-11', retrievalMode: 'targeted',
      searchedMeetingCount: 3, evidenceCount: 1, chatMode: 'grounded', scope: null,
    },
  }],
  ['lists that are not lists', {
    answer: { ...ANSWERED, citations: 'E1', inspectedSources: 'E1' }, saved: {
      status: 'answered', failureReason: null, answerMarkdown: ANSWERED.answerMarkdown, citations: [], inspectedSources: [], detectedDateFilter: '2026-11',
      retrievalMode: 'targeted', searchedMeetingCount: 3, evidenceCount: 1, chatMode: 'grounded', scope: null,
    },
  }],
  ['General chat keeps nothing of a retrieval', {
    answer: { ...VERIFIED, status: 'answered', failureReason: '' }, ask: { scope: { type: 'none' } }, saved: {
      status: 'answered', failureReason: null, answerMarkdown: 'Hm.', citations: [], inspectedSources: [], detectedDateFilter: null, retrievalMode: null,
      searchedMeetingCount: 0, evidenceCount: 0, chatMode: 'general', scope: { type: 'none' },
    },
  }],
]) {
  test(`the saved turn and the result: ${name}`, async (t) => {
    let turn;
    const h = createChatHarness(t, { retrieval: FOUND, answer, on: { 'append-turn': (_h, value) => { turn = value; } } });
    const { result } = await h.ask(ask);
    assert.deepEqual(turn, { question: 'When is launch?', modelId: MODEL_ID, modelName: `Label ${MODEL_ID}`, ...saved });
    const [thread] = await h.readThreads();
    const { thread: returnedThread, userMessage, assistantMessage, ...fields } = result;
    assert.deepEqual([returnedThread, userMessage, assistantMessage], [thread, thread.messages[0], thread.messages[1]]);
    const { status, chatMode, failureReason, detectedDateFilter, retrievalMode, searchedMeetingCount, evidenceCount } = saved;
    assert.deepEqual(fields, { status, chatMode, failureReason, detectedDateFilter, retrievalMode, modelLoaded: true, searchedMeetingCount, evidenceCount });
  });
}

for (const [name, retrieval, answerMarkdown, fields] of [
  ['nothing is indexed', { evidence: [] }, 'No indexed recordings match the selected filter yet.', [0, null, null]],
  ['nothing matches', { evidence: [], searchedMeetingCount: 2, retrievalMode: 'targeted' },
    'No matching excerpts were found in the selected recordings for that question.', [2, null, 'targeted']],
  ['nothing matches on a date', { evidence: 'none', searchedMeetingCount: 2, detectedDateFilter: 'May 2026' },
    'No matching excerpts were found for May 2026 in the selected recordings.', [2, 'May 2026', null]],
  ['fields that are not text', { evidence: [], searchedMeetingCount: 1, detectedDateFilter: 5, retrievalMode: 5 },
    'No matching excerpts were found in the selected recordings for that question.', [1, null, null]],
]) {
  test(`the answer without evidence: ${name}`, async (t) => {
    let turn;
    const h = createChatHarness(t, { retrieval, on: { 'append-turn': (_h, value) => { turn = value; } } });
    const { result } = await h.ask({ scope: { type: 'all' } });
    const [searchedMeetingCount, detectedDateFilter, retrievalMode] = fields;
    const shared = {
      status: 'no_matching_excerpts', failureReason: 'no_matching_excerpts', chatMode: 'grounded', detectedDateFilter, retrievalMode, searchedMeetingCount, evidenceCount: 0,
    };
    assert.deepEqual(turn, { question: 'When is launch?', answerMarkdown, citations: [], scope: { type: 'all' }, ...shared });
    const { thread, userMessage, assistantMessage, ...rest } = result;
    assert.deepEqual(rest, { ...shared, modelLoaded: false });
    assert.deepEqual(thread.messages, [userMessage, assistantMessage]);
  });
}

test('the events of a question, cold, warm behind other work, and in a one-shot run', async (t) => {
  const steps = (h) => h.progress().map(({ phase, message, percent }) => [phase, message, percent]);
  const h = createChatHarness(t);
  const { result } = await h.ask();
  assert.deepEqual(steps(h), [
    ['retrieving', 'Searching your transcripts…', 10],
    ['queued', 'Preparing local AI model…', 20],
    ['loading_model', 'Loading local model into memory…', 30],
    ['completed', 'Done.', 100],
  ]);
  assert.deepEqual([...new Set(h.progress().map((payload) => payload.threadId))], [result.thread.id]);
  h.events.length = 0;
  h.trace.length = 0;
  h.computeBusy = true;
  await h.ask({ threadId: result.thread.id });
  assert.deepEqual(steps(h).slice(1, 3), [
    ['queued', 'Queued behind active local AI work…', 20],
    ['loading_model', 'Using loaded local model…', 45],
  ]);
  assert.deepEqual(h.trace.slice(0, 2), ['get-thread', 'eligibility']);
  assert.equal(h.trace.includes('update-model'), false);
  assert.equal(h.trace.includes('memory'), false, 'a warm server is not checked for memory again');

  const oneShot = createChatHarness(t, { server: false });
  await oneShot.ask();
  assert.deepEqual(steps(oneShot).map(([phase]) => phase), ['retrieving', 'queued', 'completed']);
  assert.deepEqual(oneShot.events.filter((event) => event.channel === 'history-qa-model-state').map((event) => event.payload), [
    { status: 'loading', modelId: MODEL_ID, modelName: `Label ${MODEL_ID}`, backend: 'llama-cli', loadedAt: null, reason: 'cli_fallback_turn' },
    { status: 'unloaded', modelId: null, modelName: null, backend: null, loadedAt: null, reason: 'cli_turn_finished' },
  ]);
});

const RUNNER_PROGRESS = { type: 'progress', feature: 'history-qa', phase: 'streaming', percent: 65, message: 'Writing…', draftMarkdown: 'In Dec' };
for (const server of [true, false]) {
  test(`the progress of the answer reaches the window with its thread: ${server ? 'server' : 'one-shot'}`, async (t) => {
    const h = createChatHarness(t, {
      server, on: { answer: (_h, proc) => { proc.stderr.emit('data', `${JSON.stringify(RUNNER_PROGRESS)}\n`); return 'reply'; } },
    });
    const { result } = await h.ask();
    assert.deepEqual(h.progress().find(({ phase }) => phase === 'streaming'), {
      threadId: result.thread.id, phase: 'streaming', message: 'Writing…', percent: 65, draftMarkdown: 'In Dec',
    });
  });
}

test('both checks verify the model files, and the last one gets the live memory and GPU', async (t) => {
  for (const [cudaMajor, statusKey] of [[13, 'summaryCudaStatus'], [12, 'cudaStatus']]) {
    const asked = [];
    const probes = [];
    const memory = { availableBytes: 5 };
    const probe = (_h, options) => { probes.push(options); };
    const h = createChatHarness(t, {
      cudaMajor,
      on: {
        eligibility: (_h, options) => { asked.push(options); },
        cuda13: probe,
        cuda12: probe,
        memory: (_h, options) => { asked.push(options); return memory; },
      },
    });
    await h.ask(); // eslint-disable-line no-await-in-loop
    const files = { verifySelectedSummaryOnly: true, reuseSpeakrsCliHashes: true, verifyChecksums: true, verifyChecksumsIfChanged: true };
    const { [statusKey]: gpu, ...live } = asked[3];
    assert.deepEqual([asked[0], asked[1], asked[2], live], [
      files, { ...files, summaryModelId: MODEL_ID }, { live: true }, { ...files, summaryModelId: MODEL_ID, deviceMemory: memory },
    ]);
    assert.equal(gpu.statusCode, 'ready');
    assert.equal(typeof probes[0].registerProcess, 'function');
    assert.equal(probes[0].cancelSignal instanceof AbortSignal, cudaMajor === 13);
  }
});

test('the runtime environment is built from the checked model and runtime', async (t) => {
  for (const server of [true, false]) {
    const built = [];
    const h = createChatHarness(t, { server, on: { 'build-env': (_h, options) => { built.push(options); } } });
    await h.ask({ scope: { type: 'none' } }); // eslint-disable-line no-await-in-loop
    assert.equal(built.length, server ? 2 : 1);
    for (const { userDataDir, artifact, runtimeArtifact, runtimeDir } of built) {
      assert.deepEqual([userDataDir, artifact.id, runtimeArtifact, runtimeDir], [h.tmpDir, `artifact-${MODEL_ID}`, h.runtimeArtifact, h.runtimeDir]);
    }
    const [loading] = h.events.filter((event) => event.channel === 'history-qa-model-state');
    assert.equal(loading.payload.modelId, MODEL_ID);
  }
});

test('an error that says it is a cancel is reported as one', async (t) => {
  for (const extra of [{ name: 'AbortError' }, { code: 'HISTORY_QA_CANCELLED' }]) {
    const h = createChatHarness(t, { on: { sync: () => { throw Object.assign(new Error('Gone'), extra); } } });
    await h.ask(); // eslint-disable-line no-await-in-loop
    assert.equal(h.progress().at(-1).phase, 'cancelled');
  }
});

test('the new thread gets the scope and the model of the request', async (t) => {
  const created = [];
  const h = createChatHarness(t, { on: { 'create-thread': (_h, value) => { created.push(value); } } });
  const scope = { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
  await h.ask({ scope: { type: 'all' }, threadModelId: MODEL_ID });
  await h.ask({ threadModelId: '  ' });
  assert.deepEqual(created, [{ scope, modelId: MODEL_ID }, { scope: null, modelId: null }]);
});

test('a thread of a replaced model moves to the new one before the question runs', async (t) => {
  const h = createChatHarness(t, {
    retiredModels: { old: { id: 'old', replacedByModelId: MODEL_ID } },
    on: {
      'eligibility#1': (harness) => {
        const status = harness.readStatus('old');
        status.features.summary.cache = { valid: false, installed: false };
        return status;
      },
    },
  });
  const { id } = await h.store.createThread({ modelId: 'old' });
  const { result } = await h.ask({ threadId: id, modelId: 'old' });
  assert.deepEqual([result.thread.modelId, result.assistantMessage.modelId], [MODEL_ID, MODEL_ID]);
  assert.deepEqual(h.trace.slice(0, 5), ['get-thread', 'eligibility', 'eligibility', 'update-model', '>retrieving']);
});

test('a cancel names the thread of the question once it is known', async (t) => {
  const answers = [];
  const note = (h) => { answers.push(h.service.cancelActiveQuestion()); };
  const early = createChatHarness(t, { on: { eligibility: note } });
  await early.ask();
  const late = createChatHarness(t, { on: { answer: note } });
  await late.ask();
  assert.deepEqual(answers, [{ canceled: true, threadId: null }, { canceled: true, threadId: late.progress()[0].threadId }]);
});

const OVERFLOW = {
  type: 'progress', feature: 'history-qa', phase: 'error', message: 'Local Q&A failed.', errorCode: 'SUMMARY_CONTEXT_OVERFLOW',
  errorDetails: { promptTokens: 9000, contextTokens: 8192, prompt: 'private words' },
};
for (const server of [true, false]) {
  test(`a coded failure reaches the window once, with its code: ${server ? 'server' : 'one-shot'}`, async (t) => {
    const h = createChatHarness(t, {
      server,
      on: { answer: (_h, proc) => { proc.stderr.emit('data', `${JSON.stringify(OVERFLOW)}\nERROR: Local Q&A prompt is too large.\n`); proc.emit('close', 1); } },
    });
    const { result, error } = await h.ask();
    assert.equal(result, undefined);
    assert.equal(error.message, 'Local Q&A prompt is too large.');
    const failures = h.progress().filter(({ phase }) => phase === 'error');
    assert.equal(failures.length, 1);
    const { threadId: _threadId, ...failure } = failures[0];
    assert.deepEqual(failure, {
      phase: 'error', message: 'Local Q&A prompt is too large.', errorCode: 'SUMMARY_CONTEXT_OVERFLOW',
      errorDetails: { promptTokens: 9000, contextTokens: 8192 },
    });
  });
}

// Transcript text, paths and the server key stay out of the window, also when a question fails.
const SECRET_EXCERPT = 'The merger closes on Friday.';
const LEAKY = [
  ['the answer fails', { on: { answer: (h, proc) => { proc.stderr.emit('data', `Traceback\n  File "${h.tmpDir}/x.py"\nERROR: Cannot read ${h.tmpDir} with hf_abcdef.\n`); proc.emit('close', 1); } } }, 'Cannot read <userData> with [redacted-token].'],
  ['the answer is not JSON', { on: { answer: (_h, proc) => { proc.stdout.emit('data', 'nope\n'); proc.emit('close', 0); } } }, /^Failed to parse history_qa\.qa_runner output: /],
  ['the save fails', { on: { 'append-turn': () => { throw new Error('ENOSPC'); } } }, 'ENOSPC'],
  ['cancelled', { on: { answer: cancel() } }, 'Stopped by the test.'],
];
for (const server of [true, false]) {
  for (const [name, options, message] of LEAKY) {
    test(`no transcript text, path or server key leaves with an error: ${name}, ${server ? 'server' : 'one-shot'}`, async (t) => {
      const h = createChatHarness(t, { server, retrieval: { evidence: [{ ...EVIDENCE, text: SECRET_EXCERPT, excerpt: SECRET_EXCERPT }] }, ...options });
      const { error } = await h.ask({ question: 'What about the zebra?' });
      if (typeof message === 'string') assert.equal(error.message, message);
      else assert.match(error.message, message);
      assert.ok(JSON.stringify(h.requestFor('answer')).includes(SECRET_EXCERPT), 'the test must put the excerpt in play');
      assert.deepEqual(Object.keys(error).filter((key) => !['name', 'code'].includes(key)), []);
      const visible = JSON.stringify([h.events, error.message]);
      for (const secret of [SECRET_EXCERPT, 'zebra', h.tmpDir, h.serverEnv?.LLAMA_API_KEY].filter(Boolean)) {
        assert.equal(visible.includes(JSON.stringify(secret).slice(1, -1)), false, `${secret} was sent to the window`);
      }
    });
  }
}

test('an error event is redacted, and an error without a message still says something', async (t) => {
  for (const [message, shown] of [['Bad token=abc123 here', 'Bad token=[redacted-token] here'], ['', 'Local Q&A failed.']]) {
    const h = createChatHarness(t, { on: { sync: () => { throw new Error(message); } } });
    const { error } = await h.ask(); // eslint-disable-line no-await-in-loop
    assert.equal(error.message, message);
    assert.equal(h.progress().at(-1).message, shown);
  }
});

test('the saved answer keeps how many recordings the scope held, with and without a match', async (t) => {
  for (const evidence of [[EVIDENCE], []]) {
    const h = createChatHarness(t, { retrieval: { evidence, searchedMeetingCount: 2, scopeMeetingCount: 7 } });
    await h.ask({ question: 'What was said in the Orion sync?' });
    const [thread] = await h.store.listThreads();
    const [, answer] = (await h.store.getThread(thread.id)).messages;
    assert.deepEqual([answer.searchedMeetingCount, answer.scopeMeetingCount], [2, 7]);
  }
});
