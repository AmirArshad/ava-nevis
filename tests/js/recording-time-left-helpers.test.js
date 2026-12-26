'use strict';

/** The words for the recording time left. Main computes the seconds; an unknown value has no words. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeStorageAlert, formatTimeLeft, readTimeLeft } = require('../../src/renderer/recording-time-left-helpers');

const UNKNOWN = [undefined, null, NaN, Infinity, -1, -0.5, '', '240', true, [], {}];

test('the time left is rounded down, so that it never promises more than there is', () => {
  for (const [seconds, expected] of [
    [0, 'Less than a minute left'], [59, 'Less than a minute left'], [59.9, 'Less than a minute left'],
    [60, 'About 1 minute left'], [119, 'About 1 minute left'], [120, 'About 2 minutes left'], [299, 'About 4 minutes left'], [3599, 'About 59 minutes left'],
    [3600, 'About 1 hour left'], [7199, 'About 1 hour left'], [7200, 'About 2 hours left'], [86399, 'About 23 hours left'],
    [86400, 'About 24 hours left'], [86401, 'More than 24 hours left'], [9e9, 'More than 24 hours left'],
  ]) assert.equal(formatTimeLeft(seconds), expected, String(seconds));
});

test('a value that is not known has no words and no alert, and none of it reads as "none left"', () => {
  for (const secondsLeft of UNKNOWN) {
    assert.equal(formatTimeLeft(secondsLeft), '', String(secondsLeft));
    assert.equal(describeStorageAlert(secondsLeft), null, String(secondsLeft));
    assert.deepEqual(readTimeLeft({ secondsLeft, level: 'critical' }), { secondsLeft: null, isCritical: false }, String(secondsLeft));
  }
  for (const source of [undefined, null, 'x', {}]) assert.deepEqual(readTimeLeft(source), { secondsLeft: null, isCritical: false });
});

test('only the level that main names makes it critical', () => {
  assert.deepEqual(readTimeLeft({ secondsLeft: 0, level: 'critical' }), { secondsLeft: 0, isCritical: true });
  for (const level of ['warning', null, undefined, 'CRITICAL', true]) {
    assert.deepEqual(readTimeLeft({ secondsLeft: 10, level }), { secondsLeft: 10, isCritical: false }, String(level));
  }
});

test('the alert names the time left between what is wrong and what happens then', () => {
  const words = (seconds) => { const { before, timeLeft, after } = describeStorageAlert(seconds); return before + timeLeft + after; };
  const AFTER = 'If storage runs out, the recording ends early or cannot be saved. The audio so far stays on this computer.';
  assert.equal(words(299), `Storage is almost full. About 4 minutes left. ${AFTER}`);
  assert.equal(words(0), `Storage is almost full. Less than a minute left. ${AFTER}`);
});
