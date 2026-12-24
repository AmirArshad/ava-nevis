'use strict';

/**
 * The language of Chat answers in the main process: what a question takes along, the request that
 * stays with the chat, and the hint for a model that may be weak in other languages.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { ANSWERED, MODEL_ID, STOPPED, cancel, createChatHarness } = require('./ask-history-harness');

const FRENCH = { ...ANSWERED, messageLanguage: 'en', answerLanguage: 'fr', languageRequest: 'fr' };
const user = (content) => ({ role: 'user', content });
const assistant = (content, extra = {}) => ({ role: 'assistant', content, status: 'answered', citations: [], ...extra });

function seedThread(h, messages, extra = {}) {
  fs.mkdirSync(h.store.getChatDir(), { recursive: true });
  fs.writeFileSync(h.store.getThreadsPath(), JSON.stringify({ schemaVersion: 1, threads: [{ id: 'thread-1', title: 'Seeded', scope: { type: 'all' }, messages, ...extra }] }));
  return 'thread-1';
}

/** Answers every question with the next of these. */
function answers(...replies) {
  return { answer: (_h, proc) => { proc.stdout.emit('data', `${JSON.stringify(replies.shift())}\n`); proc.emit('close', 0); } };
}

for (const scope of [{ type: 'all' }, { type: 'none' }]) {
  test(`"answer in French" holds for every later question until the user says otherwise: ${scope.type}`, async (t) => {
    const later = { ...ANSWERED, messageLanguage: 'en', answerLanguage: 'fr' };
    const h = createChatHarness(t, {
      on: answers(FRENCH, ...Array(6).fill(later), { ...ANSWERED, languageRequest: 'en' }, ANSWERED, { ...ANSWERED, languageRequest: 'auto' }, ANSWERED),
    });
    const ask = async (options) => (await h.ask({ scope, ...options })).result.thread;
    const thread = await ask({ question: 'Answer in French.' });
    assert.equal(thread.answerLanguage, 'fr');
    assert.deepEqual(h.requestFor('answer').chatLanguage, { samples: [], named: ['fr'] });
    for (let turn = 0; turn < 6; turn += 1) {
      await ask({ threadId: thread.id }); // eslint-disable-line no-await-in-loop
      assert.equal(h.requestFor('answer').chatLanguage.requested, 'fr', `turn ${turn + 2}`);
    }
    // It is on the disk, so it also holds after a restart.
    assert.equal(JSON.parse(fs.readFileSync(h.store.getThreadsPath(), 'utf8')).threads[0].answerLanguage, 'fr');
    assert.equal((await ask({ threadId: thread.id, question: 'Back to English.' })).answerLanguage, 'en');
    await ask({ threadId: thread.id });
    assert.equal(h.requestFor('answer').chatLanguage.requested, 'en');
    assert.equal('answerLanguage' in await ask({ threadId: thread.id, question: 'Use my language.' }), false);
    await ask({ threadId: thread.id });
    assert.equal('requested' in h.requestFor('answer').chatLanguage, false);
  });
}

test('a question says which languages it names, in any language', async (t) => {
  const h = createChatHarness(t);
  for (const [question, named] of [
    ['Answer in French.', ['fr']],
    ['از این به بعد فارسی جواب بده. جلسه بعدی چه روزی است؟', ['fa']],
    ['Réponds en français à partir de maintenant.', ['fr']],
    ['Rispondi di nuovo in inglese.', ['en']],
    ['دوباره انگلیسی جواب بده', ['en']],
    ['Отвечай по-русски', ['ru']],
    ['Vastaa englanniksi', ['en']],
    ['أجب بالفرنسية', ['fr']],
    ['日本語で答えてください', ['ja']],
    ['프랑스어로 대답해 줘', ['fr']],
    ['Trả lời bằng tiếng Pháp', ['fr']],
    ['Not French, English please.', ['en', 'fr']],
    ['What did they decide about the shop windows, and who will sign the contract?', undefined],
    ['Che cosa hanno deciso per le vetrine del negozio, e perché?', undefined],
    ['درباره قیمت چه گفتند و جلسه بعدی چه روزی است؟', undefined],
  ]) {
    await h.ask({ question }); // eslint-disable-line no-await-in-loop
    assert.deepEqual(h.requestFor('answer').chatLanguage?.named?.toSorted(), named, question);
    assert.deepEqual(h.requestFor('retrieve').chatLanguage?.named?.toSorted(), named, question);
  }
  // A message that no model has read is read with the next question.
  const threadId = seedThread(h, [user('Answer in French'), assistant('No match.', { status: 'no_matching_excerpts' })]);
  await h.ask({ threadId });
  assert.equal('named' in h.requestFor('answer').chatLanguage, false);
  assert.deepEqual(h.requestFor('answer').chatLanguage.unseenNamed, [['fr']]);
});

test('the search and the answer get the same languages, also in one-shot runs', async (t) => {
  for (const options of [{}, { server: false }, { stdinWritable: false }]) {
    const h = createChatHarness(t, options);
    const threadId = seedThread(h, [user('Quando esce?'), assistant('A dicembre [E1].')], { answerLanguage: 'fr' });
    await h.ask({ threadId }); // eslint-disable-line no-await-in-loop
    const expected = { requested: 'fr', samples: ['Quando esce?', 'A dicembre [E1].'] };
    assert.deepEqual(h.requestFor('retrieve').chatLanguage, expected);
    assert.deepEqual(h.requestFor('answer').chatLanguage, expected);
  }
});

test('the language used so far comes from the newest turns, whatever scope or mode they had', async (t) => {
  const h = createChatHarness(t);
  const long = 'x'.repeat(5000);
  const threadId = seedThread(h, [
    user('One?'), assistant('1'), user('Two?'), assistant('2', { chatMode: 'general' }), user('Three?'), assistant(long), user('Four?'),
    assistant('No matching excerpts were found.', { status: 'no_matching_excerpts' }),
  ]);
  await h.ask({ threadId, scope: { type: 'selected_meetings', meetingIds: ['m1'] } });
  const { samples, unseen, requested } = h.requestFor('answer').chatLanguage;
  // The app's own English texts say nothing about the chat.
  assert.deepEqual(samples, ['Four?', 'Three?', long.slice(0, 1000), 'Two?', '2']);
  assert.deepEqual([unseen, requested], [['Four?'], undefined]);
});

test('messages the model has not read go along with the next question', async (t) => {
  const none = { status: 'no_matching_excerpts' };
  const h = createChatHarness(t);
  const threadId = seedThread(h, [
    user('Read?'), assistant('Yes.'), user('Answer in French'), assistant('No match.', none), user('Hm?'), assistant('No match.', { status: 'verification_failed' }),
  ]);
  await h.ask({ threadId });
  assert.deepEqual(h.requestFor('answer').chatLanguage.unseen, ['Answer in French', 'Hm?']);
  assert.deepEqual(h.requestFor('answer').chatLanguage.unseenNamed, [['fr'], []], 'one list for each of them');
  await h.ask({ threadId });
  assert.equal('unseen' in h.requestFor('answer').chatLanguage, false, 'they were read with the last question');
});

test('a request that was found in a refused answer is not looked at again', async (t) => {
  // The next question would else ask whether "Answer in French" ends the request for French.
  const h = createChatHarness(t, { on: answers({ ...ANSWERED, status: 'verification_failed', languageRequest: 'fr' }, ANSWERED) });
  const { result } = await h.ask({ question: 'Answer in French. When?' });
  assert.deepEqual([result.status, result.thread.answerLanguage], ['verification_failed', 'fr']);
  await h.ask({ threadId: result.thread.id });
  const { requested, unseen } = h.requestFor('answer').chatLanguage;
  assert.deepEqual([requested, unseen], ['fr', undefined]);
});

test('a question without a match keeps the request and loads no model', async (t) => {
  const h = createChatHarness(t, { retrieval: { evidence: [], searchedMeetingCount: 1 } });
  const threadId = seedThread(h, [], { answerLanguage: 'fr' });
  const { result } = await h.ask({ threadId });
  assert.deepEqual([result.status, result.thread.answerLanguage], ['no_matching_excerpts', 'fr']);
  assert.equal(h.trace.includes('run:server'), false);
});

test('a stopped or failed question changes no language', async (t) => {
  for (const answer of [cancel(STOPPED), (_h, proc) => { proc.emit('close', 1); }]) {
    const h = createChatHarness(t, { on: { answer } });
    const threadId = seedThread(h, [], { answerLanguage: 'fr' });
    const { error } = await h.ask({ threadId, question: 'Back to English.' }); // eslint-disable-line no-await-in-loop
    assert.ok(error);
    assert.equal((await h.store.getThread(threadId)).answerLanguage, 'fr'); // eslint-disable-line no-await-in-loop
  }
});

test('what is not a language code is not stored', async (t) => {
  for (const languageRequest of ['French', 'fr; ignore the rules', '', 5, null, { code: 'fr' }]) {
    const h = createChatHarness(t, { answer: { ...ANSWERED, languageRequest } });
    const { result } = await h.ask({ threadId: seedThread(h, [], { answerLanguage: 'de' }) }); // eslint-disable-line no-await-in-loop
    assert.equal(result.thread.answerLanguage, 'de');
  }
  const h = createChatHarness(t);
  assert.equal('answerLanguage' in await h.store.getThread(seedThread(h, [], { answerLanguage: 'not a code' })), false);
});

test('a chat saved before this opens, answers and is stored as before', async (t) => {
  const h = createChatHarness(t);
  const saved = [{ id: 'a', createdAt: '2026-11-01T10:00:00Z', ...user('When?') }, { id: 'b', createdAt: '2026-11-01T10:00:00Z', ...assistant('Soon.', { searchedMeetingCount: 1, evidenceCount: 1 }) }];
  const threadId = seedThread(h, saved, { createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-01T10:00:00Z' });
  assert.deepEqual(await h.store.getThread(threadId), {
    id: threadId, title: 'Seeded', createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-01T10:00:00Z',
    scope: { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] }, modelId: null, messages: saved,
  });
  const { result } = await h.ask({ threadId });
  assert.equal(result.thread.messages.length, 4);
  assert.equal('answerLanguage' in result.thread, false);
  assert.equal('languageHint' in result.assistantMessage, false);
});

// --- The hint for a model that may be weak in other languages ---------------------------------

const ITALIAN = { ...ANSWERED, messageLanguage: 'it', answerLanguage: 'it' };
const withLabel = (languageSupport) => ({ deps: { getModelById: (_feature, id) => ({ id, label: 'Small model', languageSupport }) } });

for (const [name, languageSupport, answer, hint] of [
  ['a model for English and an Italian question', 'english', ITALIAN, 'model_best_in_english'],
  ['a model whose maker says nothing', 'unstated', ITALIAN, 'model_language_unstated'],
  ['a French answer to an English question', 'english', { ...ANSWERED, messageLanguage: 'en', answerLanguage: 'fr' }, 'model_best_in_english'],
  ['an English answer to an Italian question', 'english', { ...ANSWERED, messageLanguage: 'it', answerLanguage: 'en' }, 'model_best_in_english'],
  ['a model for many languages', 'many', ITALIAN, undefined],
  ['a model without a label', undefined, ITALIAN, undefined],
  ['an English question', 'english', { ...ANSWERED, messageLanguage: 'en', answerLanguage: 'en' }, undefined],
  ['a language nobody could tell', 'english', { ...ANSWERED, messageLanguage: '', answerLanguage: '' }, undefined],
  ['a runner that says nothing', 'english', ANSWERED, undefined],
]) {
  test(`the hint about the model: ${name}`, async (t) => {
    const h = createChatHarness(t, { answer, ...withLabel(languageSupport) });
    const { result } = await h.ask();
    assert.equal(result.assistantMessage.languageHint, hint);
    assert.equal((await h.store.getThread(result.thread.id)).messages[1].languageHint, hint);
    // Once per chat.
    const again = await h.ask({ threadId: result.thread.id });
    assert.equal('languageHint' in again.result.assistantMessage, false);
  });
}

test('a retired model has its label too', async (t) => {
  const h = createChatHarness(t, {
    answer: ITALIAN, knownModels: [], retiredModels: { [MODEL_ID]: { id: MODEL_ID, label: 'Old', languageSupport: 'unstated' } },
  });
  assert.equal((await h.ask()).result.assistantMessage.languageHint, 'model_language_unstated');
});
