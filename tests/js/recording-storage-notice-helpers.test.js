'use strict';

/** The words about a recording that was not saved because storage was full, and the amount to free. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeStorageFailure, formatBytesToFree } = require('../../src/renderer/recording-storage-notice-helpers');

const MB = 1000 ** 2;
const GB = 1000 ** 3;
const NOT_SAVED = 'Recording not saved.';
const SAFE = `${NOT_SAVED} The audio is safe on this computer.`;
const FULL = `${NOT_SAVED} Storage is full.`;

test('the amount to free is never less than what is needed', () => {
  const parse = (label) => {
    const [, amount, unit] = label.match(/^(\d+(?:\.\d+)?)\s+(MB|GB)$/);
    return Math.round(Number(amount) * (unit === 'GB' ? GB : MB));
  };
  for (const [bytes, text] of [
    [1, '100 MB'], [100 * MB, '100 MB'], [100 * MB + 1, '200 MB'], [250 * MB, '300 MB'], [900 * MB + 1, '1000 MB'], [1000 * MB, '1000 MB'],
    [1000 * MB + 1, '1.1 GB'], [GB - 1, '1000 MB'], [GB, '1000 MB'], [GB + 1, '1.1 GB'], [3.55 * GB, '3.6 GB'], [3.6 * GB, '3.6 GB'], [3.95 * GB, '4 GB'], [4 * GB, '4 GB'],
    [9.9 * GB, '9.9 GB'], [9.9 * GB + 2, '10 GB'], [10 * GB, '10 GB'], [10 * GB + 1, '11 GB'], [250.2 * GB, '251 GB'], [5000 * GB, '5000 GB'],
  ]) {
    assert.equal(formatBytesToFree(bytes), text, String(bytes));
    assert.ok(parse(text) >= bytes, `${text} is less than ${bytes}`);
  }
});

test('an amount that is not a possible number of bytes is not known', () => {
  for (const bytes of [undefined, null, 0, -1, NaN, Infinity, 1e300, '4000000000', {}, true]) {
    assert.equal(formatBytesToFree(bytes), '', String(bytes));
    assert.equal(describeStorageFailure({ storageFull: true, audioSafe: true, bytesToFree: bytes }), `${SAFE} Free up storage, then recover it.`);
  }
});

test('only the value true says that the storage was full and that the audio is safe', () => {
  assert.equal(describeStorageFailure({ storageFull: true, audioSafe: true, bytesToFree: 4 * GB }), `${SAFE} Free about 4 GB, then recover it.`);
  for (const audioSafe of [undefined, null, false, 'true', 1, {}]) {
    assert.equal(describeStorageFailure({ storageFull: true, audioSafe, bytesToFree: GB }), FULL, String(audioSafe));
  }
  for (const storageFull of [undefined, null, false, 'true', 1, {}]) {
    assert.equal(describeStorageFailure({ storageFull, audioSafe: true, bytesToFree: GB }), '', String(storageFull));
  }
  assert.equal(describeStorageFailure(null), '');
  assert.equal(describeStorageFailure({ storageFull: true, audioSafe: true, code: 'RECORDING_HISTORY_SAVE_FAILED' }), '', 'that audio is a finished file');
});
