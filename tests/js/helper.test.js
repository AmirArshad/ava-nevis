'use strict';

/** The helper of the new window: its line, its start, and what it does when a side ends. */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { createSender, MAX_LINE_BYTES, readMessages } = require('../../src/helper/messages');
const { newProfile, startMessage, startOwner } = require('./helper-process');

function readAll(...chunks) {
  const input = new PassThrough();
  const got = { messages: [], ends: [] };
  readMessages(input, { message: (message) => got.messages.push(message), end: (reason) => got.ends.push(reason) });
  chunks.forEach((chunk) => input.emit('data', Buffer.from(chunk)));
  return got;
}

test('a line may come in pieces, several in one piece, and letters may be cut in two', () => {
  const line = Buffer.from('{"a":"中"}\n');
  assert.deepEqual(readAll(line.subarray(0, 7), line.subarray(7)).messages, [{ a: '中' }]);
  assert.deepEqual(readAll('{"a":1}\n\n{"a":2}\r\n{"a"', ':3}\n').messages, [{ a: 1 }, { a: 2 }, { a: 3 }]);
});

test('what is no message ends the line once, and nothing after it is read', () => {
  for (const bad of ['nonsense', '[1]', 'null', '"text"']) {
    const got = readAll(`${bad}\n{"a":1}\n`, '{"a":2}\n');
    assert.deepEqual(got.messages, [], bad);
    assert.equal(got.ends.length, 1, bad);
  }
  const long = Buffer.alloc(MAX_LINE_BYTES / 2 + 1, 0x20);
  assert.deepEqual(readAll(long, long, '\n{"a":1}\n'), { messages: [], ends: ['a line is too long'] });
});

test('missing, null and empty stay different, and a number that JSON would lose is refused', async () => {
  const output = new PassThrough();
  let sent = '';
  output.on('data', (chunk) => { sent += chunk; });
  const { send } = createSender(output);
  send({ id: 1, value: undefined });
  send({ id: 2, value: null });
  send({ id: 3, value: '' });
  await new Promise(setImmediate);
  assert.equal(sent, '{"id":1}\n{"id":2,"value":null}\n{"id":3,"value":""}\n');
  send({ id: 4, value: { text: 'cut \u{1F600}'.slice(0, 5) } });
  await new Promise(setImmediate);
  assert.ok(sent.endsWith('{"id":4,"value":{"text":"cut \uFFFD"}}\n'), 'half a letter would end the line of the window');
  for (const lost of [NaN, Infinity]) assert.throws(() => send({ value: { percent: lost } }), /"percent" is/);
});

describe('the helper', { concurrency: 4 }, () => {
  test('answers side by side, and refuses a request that nobody knows', async (t) => {
    const helper = startOwner(t, newProfile(t));
    await helper.whenStarted();
    const order = [];
    await Promise.all(['get-system-info', 'scan-recordings', 'get-appearance', 'toString'].map(async (channel) => {
      const { error } = await helper.call(channel);
      order.push(channel);
      if (channel === 'toString') assert.equal(error.message, 'No handler for "toString".');
    }));
    assert.ok(order.indexOf('get-appearance') < order.indexOf('scan-recordings'), `a quick request waited for a slow one: ${order}`);
  });

  test('a second one on the same library says so, touches nothing and ends', async (t) => {
    const userData = newProfile(t);
    const first = startOwner(t, userData);
    await first.whenStarted();
    const second = startOwner(t, userData);
    assert.ok(await second.next((message) => message.tell === 'already-open'));
    assert.equal(await second.ended, 0);
    assert.equal((await first.call('get-appearance')).value, 'system');
  });

  test('on Windows the lock and the look lie in one folder and the library in another, as in Electron', async (t) => {
    const userData = newProfile(t);
    const dataFolder = path.join(userData, 'Cache', 'avanevis');
    const start = { ...startMessage(userData), dataFolder };
    const helper = startOwner(t, userData, { start });
    await helper.whenStarted();
    await helper.call('set-appearance', 'dark');
    assert.equal((await helper.call('scan-recordings')).error, undefined);
    for (const name of ['app-open.lock', 'appearance-preferences.json']) assert.ok(fs.existsSync(path.join(userData, name)), name);
    assert.ok(fs.existsSync(path.join(dataFolder, 'recordings')));
    for (const name of ['recordings', 'search', 'chat', 'temp']) assert.equal(fs.existsSync(path.join(userData, name)), false, name);
    assert.equal(fs.existsSync(path.join(dataFolder, 'app-open.lock')), false);
  });

  test('a start that is not complete or of another version is refused', async (t) => {
    const userData = path.join(newProfile(t), 'not-made');
    for (const change of [{ protocol: 2 }, { userData: undefined }, { dataFolder: undefined }, { isPackaged: undefined }]) {
      const helper = startOwner(t, userData, { start: { ...startMessage(userData), ...change } });
      assert.ok(await helper.next((message) => message.tell === 'refused'));
      assert.equal(await helper.ended, 1);
    }
    assert.equal(fs.existsSync(userData), false);
  });

  test('ends by itself when the window is gone, also in the middle of work, and lets go of the library', async (t) => {
    const userData = newProfile(t);
    for (const end of [(helper) => helper.child.stdin.destroy(), (helper) => helper.send('no object'), (helper) => helper.child.stdout.destroy() && helper.child.stdin.end()]) {
      const helper = startOwner(t, userData);
      await helper.whenStarted();
      void helper.call('scan-recordings');
      end(helper);
      assert.equal(await helper.ended, 0, helper.getLog());
    }
  });

  test('the close button asks, and Quit ends the app', async (t) => {
    const helper = startOwner(t, newProfile(t));
    await helper.whenStarted();
    const ask = async (response) => {
      helper.send({ window: 'close' });
      const question = await helper.next((message) => message.ask);
      assert.equal(question.what, 'message-box');
      assert.equal(question.details.buttons.length, 3);
      helper.send({ answer: question.ask, value: { response } });
    };
    await ask(2);
    await ask(0);
    assert.ok(await helper.next((message) => message.tell === 'window'));
    assert.equal((await helper.call('get-appearance')).value, 'system', 'it is still there');
    await ask(1);
    assert.equal(await helper.ended, 0);
  });
});
