'use strict';

/** An answer that is shown without some of its lines: what is stored about it, and where that never goes. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createChatThreadStore } = require('../../src/main/chat-thread-store');
const { ANSWERED, createChatHarness } = require('./ask-history-harness');
const { makeTempDir } = require('./temp-dir');

const SHORTENED = { ...ANSWERED, leftOutLines: 2 };

function openStore(dir) {
  return createChatThreadStore({ app: { getPath: () => dir }, path, fs });
}

async function saveTurn(dir, fields) {
  const store = openStore(dir);
  const newThread = store.buildThread({});
  return store.appendTurn(newThread.id, { question: 'When is launch?', answerMarkdown: 'In December [E1].', ...fields }, { newThread });
}

test('how many lines were left out is stored with the answer, and nothing else changes', async (t) => {
  const h = createChatHarness(t, { answer: SHORTENED });
  const { result } = await h.ask();
  assert.equal(result.assistantMessage.leftOutLines, 2);
  assert.equal(result.assistantMessage.content, ANSWERED.answerMarkdown);
  const reopened = await openStore(path.dirname(h.store.getChatDir())).getThread(result.thread.id);
  assert.deepEqual(reopened, result.thread, 'the same after a restart');

  const whole = createChatHarness(t);
  const { result: other } = await whole.ask();
  assert.equal('leftOutLines' in other.assistantMessage, false);
  const { id, createdAt, leftOutLines, ...message } = result.assistantMessage;
  const { id: otherId, createdAt: otherTime, ...otherMessage } = other.assistantMessage;
  assert.deepEqual(message, otherMessage);
});

test('the next question sends the shown answer to the model and no word about what was left out', async (t) => {
  const payloads = [];
  for (const answer of [SHORTENED, ANSWERED]) {
    const h = createChatHarness(t, { answer });
    const { result } = await h.ask(); // eslint-disable-line no-await-in-loop
    await h.ask({ threadId: result.thread.id, question: 'And who?' }); // eslint-disable-line no-await-in-loop
    payloads.push([h.requestFor('retrieve'), h.requestFor('answer')].map(({ history, chatLanguage, threadContext, priorTurnContext }) => (
      { history, chatLanguage, threadContext, priorTurnContext })));
  }
  assert.deepEqual(payloads[0], payloads[1]);
  assert.equal(payloads[0][1].history[1].content, ANSWERED.answerMarkdown);
  assert.doesNotMatch(JSON.stringify(payloads[0]), /left/i);
});

test('the title and the preview of a chat, which its search reads, come from the question and the answer', async () => {
  const dir = makeTempDir('chat-left-out-');
  await saveTurn(dir, { leftOutLines: 1 });
  const [summary] = await openStore(dir).listThreads();
  assert.deepEqual([summary.title, summary.lastMessagePreview], ['When is launch?', 'In December [E1].']);
  assert.equal('leftOutLines' in summary, false);
});

test('only a number of lines on an answer that is shown is kept', async () => {
  for (const [fields, stored] of [
    [{ leftOutLines: 3 }, 3], [{}, undefined], [{ leftOutLines: 0 }, undefined], [{ leftOutLines: -1 }, undefined], [{ leftOutLines: 1.5 }, undefined],
    [{ leftOutLines: '2' }, undefined], [{ leftOutLines: true }, undefined], [{ leftOutLines: { lines: 2 } }, undefined],
    [{ leftOutLines: 2, status: 'verification_failed' }, undefined], [{ leftOutLines: 2, status: 'insufficient_evidence' }, undefined],
  ]) {
    const dir = makeTempDir('chat-left-out-');
    const { thread } = await saveTurn(dir, fields); // eslint-disable-line no-await-in-loop
    const { messages } = await openStore(dir).getThread(thread.id); // eslint-disable-line no-await-in-loop
    assert.equal(messages[1].leftOutLines, stored, JSON.stringify(fields));
  }
});
