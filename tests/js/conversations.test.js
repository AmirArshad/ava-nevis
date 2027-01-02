'use strict';

/** The recorded conversations of tests/conversations, with src/main.js under Electron and with the helper. */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { newProfile, startOwner } = require('./helper-process');

const FOLDER = path.join(__dirname, '../conversations');
const FIXTURES = path.join(__dirname, '../fixtures');

/** Puts what was kept in the place of its name. */
function fill(value, kept) {
  if (typeof value === 'string') return Object.hasOwn(kept, value) ? kept[value] : value;
  if (Array.isArray(value)) return value.map((item) => fill(item, kept));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, kept)]));
  return value;
}

function check(actual, expected, where) {
  if (expected === '*') return assert.ok(actual !== undefined && actual !== null, `${where} is not there`);
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${where} is no list`);
    assert.equal(actual.length, expected.length, `${where}: number of items`);
    return expected.forEach((item, index) => check(actual[index], item, `${where}[${index}]`));
  }
  if (expected && typeof expected === 'object') {
    assert.ok(actual && typeof actual === 'object', `${where} is no object`);
    const fields = expected.has ?? expected;
    if (!expected.has) assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${where}: fields`);
    return Object.entries(fields).forEach(([key, item]) => check(actual[key], item, `${where}.${key}`));
  }
  return assert.strictEqual(actual, expected, where);
}

/** Asks again until the answer fits, and fails after 20 seconds. */
async function askUntil(ask, wanted) {
  const end = Date.now() + 20_000;
  for (;;) {
    const answer = await ask();
    try {
      check(answer.value, wanted, 'until');
      return answer;
    } catch (error) {
      if (Date.now() > end) throw error;
    }
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
}

async function play({ recordings = [], steps }, t, asElectron) {
  const userData = newProfile(t);
  for (const name of recordings) fs.cpSync(path.join(FIXTURES, name), path.join(userData, 'recordings', name));
  const owner = startOwner(t, userData, { asElectron });
  await owner.whenStarted();
  const kept = {};
  const answers = [];
  for (const [index, step] of steps.entries()) {
    const where = `step ${index + 1}, ${step.call}`;
    const ask = () => owner.call(step.call, ...fill(step.args ?? [], kept));
    const answer = step.until ? await askUntil(ask, step.until) : await ask();
    if (step.error !== undefined) assert.equal(answer.error?.message, step.error, where);
    else assert.equal(answer.error, undefined, `${where} was refused`);
    if (step.missing) assert.equal(answer.value, undefined, `${where} gave something`);
    if (step.value !== undefined) check(answer.value, fill(step.value, kept), where);
    for (const [name, at] of Object.entries(step.keep ?? {})) kept[name] = at.reduce((value, key) => value[key], answer.value);
    answers.push(answer.value);
  }
  return answers;
}

const files = fs.readdirSync(FOLDER).filter((name) => name.endsWith('.json'));

describe('recorded conversations', { concurrency: 4 }, () => {
  for (const file of files) {
    const conversation = JSON.parse(fs.readFileSync(path.join(FOLDER, file), 'utf8'));
    test(`${file}: the helper`, (t) => play(conversation, t, false));
    test(`${file}: main.js as Electron has it, and its answers lose nothing as JSON`, async (t) => {
      const answers = await play(conversation, t, true);
      // A field without a value is left out by JSON. For a page both read as undefined.
      for (const answer of answers.filter((value) => value !== undefined)) {
        assert.deepEqual(JSON.parse(JSON.stringify(answer)), dropUndefined(answer));
      }
    });
  }
});

function dropUndefined(value) {
  if (Array.isArray(value)) return value.map(dropUndefined);
  if (value?.constructor !== Object) return value;
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, dropUndefined(item)]));
}
