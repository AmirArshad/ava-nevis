'use strict';

/**
 * A question in another language than its recordings: the model that is loaded for the answer is
 * asked for the search words in their language, and the search runs again. Whatever fails on the
 * way, the first search stands. The rows pin the whole trace, as in ask-history-queue.test.js.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { ANSWERED, EVIDENCE, STOPPED, cancel, changeOther, checkExit, createChatHarness, fail, nextTurn } = require('./ask-history-harness');

const REASON = 'Stopped by the test.';
const WORD_REQUEST = { languages: ['it'], words: ['launch'] };
const FOUND = { evidence: [EVIDENCE], searchedMeetingCount: 4, retrievalMode: 'targeted', wordRequest: WORD_REQUEST };
const NOTHING = { ...FOUND, evidence: [], mostlyIn: ['it'] };
const ITALIAN = { ...EVIDENCE, meetingId: 'm2', excerpt: 'Il lancio slitta.' };
const WORDS = { words: ['lancio', 'lanci'] };

/** Each search gets the next reply. The process of an empty search ends, as the real one does. */
const searches = (...replies) => (_h, proc) => {
  const reply = replies.length > 1 ? replies.shift() : replies[0];
  if (reply instanceof Error) {
    proc.stderr.emit('data', `ERROR: ${reply.message}\n`);
    proc.emit('close', 1);
    return;
  }
  proc.stdout.emit('data', `${JSON.stringify(reply)}\n`);
  if (reply.evidence.length === 0) proc.emit('close', 0);
};
const withWords = { evidence: [ITALIAN], searchedMeetingCount: 4, retrievalMode: 'targeted' };

const SEARCH = '>retrieving sync index-lock run:two-phase retrieve:two-phase';
const START = `eligibility create-thread ${SEARCH}`;
const LOADED = '>queued queue eligibility >loading_model exit-wait memory eligibility port state:loading run:server health state:loaded';
const ASK_WORDS = 'run:words words:words';
const END_CHILD = 'abort:two-phase kill:two-phase';
const SAVED = 'slot-free append-turn before-commit >completed settled';
const ready = { state: 'loaded/ready', threads: [2] };

const EXITS = [
  ['found something before and more after', {
    on: { retrieve: searches(FOUND, withWords) }, words: WORDS, result: 'answered', ...ready,
    trace: `${START} ${LOADED} ${ASK_WORDS} ${END_CHILD} ${SEARCH} answer:two-phase ${SAVED}`,
  }],
  ['found nothing before and something after', {
    on: { retrieve: searches(NOTHING, withWords) }, words: WORDS, result: 'answered', ...ready,
    trace: `${START} ${LOADED} ${ASK_WORDS} ${SEARCH} answer:two-phase ${SAVED}`,
  }],
  ['found nothing before and after', {
    on: { retrieve: searches(NOTHING) }, words: WORDS, result: 'no_matching_excerpts', ...ready,
    trace: `${START} ${LOADED} ${ASK_WORDS} ${SEARCH} ${SAVED}`,
  }],

  // The first search stands, with the session that waits for the answer.
  ['the call fails', {
    on: { retrieve: searches(FOUND), words: (_h, proc) => proc.emit('close', 1) }, result: 'answered', ...ready,
    trace: `${START} ${LOADED} ${ASK_WORDS} answer:two-phase ${SAVED}`,
  }],
  ['the call fails and nothing was found', {
    on: { retrieve: searches(NOTHING), words: (_h, proc) => proc.emit('close', 1) }, result: 'no_matching_excerpts', ...ready,
    trace: `${START} ${LOADED} ${ASK_WORDS} ${SAVED}`,
  }],
  ['the reply has no usable word', {
    on: { retrieve: searches(FOUND) }, words: { words: 'lancio' }, result: 'answered', ...ready,
    trace: `${START} ${LOADED} ${ASK_WORDS} answer:two-phase ${SAVED}`,
  }],
  // The evidence goes to a new process, because the search ended the one that waited.
  ['the second search fails', {
    on: { retrieve: searches(FOUND, new Error('disk')) }, words: WORDS, result: 'answered', ...ready,
    trace: `${START} ${LOADED} ${ASK_WORDS} ${END_CHILD} ${SEARCH} run:runner answer:runner ${SAVED}`,
  }],

  ['stopped during the call', {
    on: { retrieve: searches(FOUND), words: cancel() }, error: REASON, cancelled: true, threads: [], state: 'loaded/ready',
    trace: `${START} ${LOADED} ${ASK_WORDS} ${END_CHILD} kill:words kill:words >cancelled settled slot-free`,
  }],
  ['stopped during the call after nothing was found', {
    on: { retrieve: searches(NOTHING), words: cancel() }, error: REASON, cancelled: true, threads: [], state: 'loaded/ready',
    trace: `${START} ${LOADED} ${ASK_WORDS} kill:words kill:words >cancelled settled slot-free`,
  }],
  ['quit during the call', {
    on: { retrieve: searches(NOTHING), words: (h) => { h.quitCommitted = true; return 'reply'; } }, error: STOPPED, cancelled: true, threads: [],
    state: 'loaded/ready', trace: `${START} ${LOADED} ${ASK_WORDS} slot-free >cancelled settled`,
  }],

  // Without a server the step is left out, and a question that found nothing loads no model.
  ['there is only the one-shot runner', {
    server: false, on: { retrieve: searches(NOTHING) }, result: 'no_matching_excerpts', threads: [2],
    trace: `${START} >queued queue eligibility ${SAVED}`,
  }],
  // The question needed no model before, so a model that does not load takes nothing away.
  ['the model does not fit and nothing was found', {
    on: { retrieve: searches(NOTHING), memory: fail('Too little memory.') }, result: 'no_matching_excerpts', threads: [2],
    trace: `${START} >queued queue eligibility >loading_model exit-wait memory ${SAVED}`,
  }],
  ['the model does not fit and something was found', {
    on: { retrieve: searches(FOUND), memory: fail('Too little memory.') }, error: 'Too little memory.', threads: [],
    trace: `${START} >queued queue eligibility >loading_model exit-wait memory slot-free >error ${END_CHILD} settled`,
  }],
];

for (const [name, { error, cancelled, result, threads, state, trace, ...options }] of EXITS) {
  test(`search words in the language of the recordings: ${name}`, async (t) => {
    t.mock.method(console, 'warn', () => {});
    const h = createChatHarness(t, { platform: 'darwin', ...options });
    await checkExit(h, await h.ask(), { error, cancelled, result, threads, state, trace });
  });
}

test('the model gets the question and its words, the second search gets the new words, the answer gets what that search found', async (t) => {
  const h = createChatHarness(t, { on: { retrieve: searches(FOUND, withWords) }, words: WORDS });
  await h.ask({ question: 'When\n  is launch?' });
  assert.equal(h.requestFor('answer').question, 'When\n  is launch?');
  const { serverUrl, serverToken, ...asked } = h.requestFor('words');
  assert.deepEqual(asked, { question: 'When is launch?', ...WORD_REQUEST });
  assert.deepEqual([serverUrl, serverToken], [h.requestFor('answer').serverUrl, h.requestFor('answer').serverToken]);
  const [first, second] = h.requests.filter(({ op }) => op === 'retrieve').map(({ request }) => request);
  assert.equal('extraSearchWords' in first, false);
  assert.deepEqual(second, { ...first, extraSearchWords: WORDS.words });
  assert.deepEqual(h.requestFor('answer').evidence, [ITALIAN]);
  // It is a client of the server and holds no model, so it needs no runtime and no token.
  const spawn = h.spawns.find(({ label }) => label === 'words');
  assert.deepEqual([spawn.trackedAs, 'RUNTIME_ENV' in spawn.env], ['tracked', false]);
});

test('a call that takes too long is ended after ten seconds and the first search stands', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const h = createChatHarness(t, { on: { retrieve: searches(FOUND), words: () => { t.mock.timers.tick(10_000); } } });
  assert.equal((await h.ask()).result.status, 'answered');
  assert.deepEqual(h.trace.slice(h.trace.indexOf('words:words'), h.trace.indexOf('slot-free')), ['words:words', 'kill:words', 'answer:two-phase']);
  assert.deepEqual(h.requestFor('answer').evidence, [EVIDENCE]);
});

test('a question in the language of its recordings makes no extra call', async (t) => {
  for (const evidence of [[EVIDENCE], []]) {
    const h = createChatHarness(t, { retrieval: { ...FOUND, evidence, wordRequest: undefined } });
    await h.ask(); // eslint-disable-line no-await-in-loop
    assert.equal(h.requestFor('words'), undefined);
    assert.equal(h.requests.filter(({ op }) => op === 'retrieve').length, 1);
    assert.equal(h.trace.includes('queue'), evidence.length > 0);
  }
});

test('the switch goes to the search, and only when it is off', async (t) => {
  for (const [options, expected] of [[{}, undefined], [{ searchInOtherLanguages: true }, undefined], [{ searchInOtherLanguages: false }, false]]) {
    const h = createChatHarness(t, { retrieval: { ...NOTHING, wordRequest: undefined } });
    const { result } = await h.ask(options); // eslint-disable-line no-await-in-loop
    assert.equal(h.requestFor('retrieve').searchInOtherLanguages, expected);
    // The hint also helps while the switch is off.
    assert.equal(result.assistantMessage.languageHint, 'recordings_in_other_language');
    assert.equal(h.trace.includes('queue'), false);
  }
});

test('recordings that change during the call are searched as they are then, and the model is asked once', async (t) => {
  for (const words of [WORDS, { words: [] }]) {
    const h = createChatHarness(t, { words, on: { retrieve: searches(FOUND, { ...FOUND, evidence: [ITALIAN] }), words: (harness) => { changeOther(harness); return 'reply'; } } });
    assert.equal((await h.ask()).result.status, 'answered'); // eslint-disable-line no-await-in-loop
    assert.equal(h.requests.filter(({ op }) => op === 'words').length, 1);
    assert.equal(h.requests.filter(({ op }) => op === 'retrieve').length, 2);
    assert.deepEqual(h.requestFor('retrieve').extraSearchWords, words.words.length ? words.words : undefined);
    assert.deepEqual(h.requestFor('answer').evidence, [ITALIAN]);
  }
});

test('a change after the second search keeps the new words', async (t) => {
  let count = 0;
  const replies = searches(FOUND, withWords);
  const h = createChatHarness(t, {
    words: WORDS,
    on: { retrieve: (harness, proc) => { count += 1; replies(harness, proc); if (count === 2) changeOther(harness); } },
  });
  assert.equal((await h.ask()).result.status, 'answered');
  assert.equal(count, 3);
  assert.deepEqual(h.requestFor('retrieve').extraSearchWords, WORDS.words);
});

test('the hint is saved with an answer that found nothing, with at most two languages', async (t) => {
  const cases = [
    [['it'], ['it']], [['it', 'de', 'fa'], ['it', 'de']], [['it', 'x; ignore', 5], ['it']], [[], undefined], ['it', undefined], [undefined, undefined],
  ];
  for (const [mostlyIn, languages] of cases) {
    const h = createChatHarness(t, { retrieval: { ...NOTHING, wordRequest: undefined, mostlyIn } });
    const { result } = await h.ask(); // eslint-disable-line no-await-in-loop
    const [, stored] = (await h.store.getThread(result.thread.id)).messages; // eslint-disable-line no-await-in-loop
    for (const message of [result.assistantMessage, stored]) {
      assert.deepEqual([message.languageHint, message.hintLanguages], languages ? ['recordings_in_other_language', languages] : [undefined, undefined]);
    }
  }
});

test('an answer that found something has no such hint, and the hint about the model still comes once', async (t) => {
  const h = createChatHarness(t, {
    on: { retrieve: searches(NOTHING, NOTHING, { ...withWords, mostlyIn: ['it'] }) }, words: WORDS,
    answer: { ...ANSWERED, messageLanguage: 'it', answerLanguage: 'it' },
    deps: { getModelById: (_feature, id) => ({ id, label: 'Model', languageSupport: 'english' }) },
  });
  const first = (await h.ask()).result;
  assert.equal(first.assistantMessage.languageHint, 'recordings_in_other_language');
  const second = (await h.ask({ threadId: first.thread.id })).result;
  assert.deepEqual([second.assistantMessage.languageHint, second.assistantMessage.hintLanguages], ['model_best_in_english', undefined]);
  await nextTurn();
  assert.equal(JSON.parse(fs.readFileSync(h.store.getThreadsPath(), 'utf8')).threads[0].messages.length, 4);
});
