'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTimeline, segmentAt, stepFrom } = require('../../src/renderer/transcript-follow-helpers');

const starting = (...starts) => buildTimeline(starts.map((startSec) => ({ startSec })));

test('the segment being spoken is the last one that has started', () => {
  const { starts } = starting(5, 10, 20);
  const at = [[0, -1], [4.9, -1], [5, 0], [9.9, 0], [10, 1], [19.9, 1], [20, 2], [9999, 2]];
  for (const [seconds, index] of at) assert.equal(segmentAt(starts, seconds), index, `at ${seconds}`);
});

test('a player that stops a hair before the time it was sent to is at that time', () => {
  assert.equal(segmentAt(starting(5, 10).starts, 9.9995), 1);
});

test('of segments that start together the last one is spoken, unless the person stepped to another of them', () => {
  const { starts } = starting(0, 10, 10, 10, 12);
  assert.equal(segmentAt(starts, 10), 3);
  assert.equal(segmentAt(starts, 11, 1), 1);
  assert.equal(segmentAt(starts, 12, 1), 4);
  assert.equal(segmentAt(starts, 3, 1), 0);
  assert.equal(segmentAt(starts, 10, 99), 3, 'a step from before the transcript was drawn again');
});

test('segments without a time are left out and never guessed, and the others keep their place', () => {
  const segments = [{ startSec: null, name: 'a' }, { startSec: 3, name: 'b' }, { name: 'c' }, { startSec: NaN, name: 'd' }, { startSec: -1, name: 'e' }, { startSec: 7, name: 'f' }];
  const { starts, segments: timed } = buildTimeline(segments);
  assert.deepEqual([[...starts], timed.map(({ name }) => name)], [[3, 7], ['b', 'f']]);
  for (const none of [buildTimeline([]), buildTimeline([{ startSec: null }])]) {
    assert.deepEqual([none.segments.length, segmentAt(none.starts, 0), segmentAt(none.starts, 50)], [0, -1, -1]);
  }
});

test('segments out of order are put in the order of time, and equal ones stay in the order of the transcript', () => {
  const { segments } = buildTimeline([{ startSec: 9, name: 'a' }, { startSec: 4, name: 'b' }, { startSec: 9, name: 'c' }, { startSec: 4, name: 'd' }]);
  assert.deepEqual(segments.map(({ name }) => name), ['b', 'd', 'a', 'c']);
});

test('steps go from segment to segment, also through equal times', () => {
  const { starts } = starting(0, 10, 10, 10, 12);
  assert.deepEqual([0, 1, 2, 3, 4].map((current) => stepFrom(starts, current, starts[current], 1)), [1, 2, 3, 4, -1]);
  assert.deepEqual([0, 1, 2, 3, 4].map((current) => stepFrom(starts, current, starts[current], -1)), [0, 0, 1, 2, 3]);
  assert.equal(stepFrom(starts, -1, 0, 1), 0, 'nothing was spoken yet');
  assert.equal(stepFrom(starts, -1, 0, -1), -1);
  assert.equal(stepFrom(starting().starts, -1, 0, 1), -1);
});

test('Previous starts the segment again when it is more than two seconds in', () => {
  const { starts } = starting(0, 10, 20);
  assert.equal(stepFrom(starts, 1, 12, -1), 0);
  assert.equal(stepFrom(starts, 1, 12.1, -1), 1);
});

test('three hours of one-second segments are looked up in next to no time', () => {
  const count = 3 * 3600;
  const { starts } = starting(...Array.from({ length: count }, (_, index) => index));
  const began = process.hrtime.bigint();
  let sum = 0;
  for (let round = 0; round < 100000; round += 1) sum += segmentAt(starts, (round * 7.3) % count);
  const microseconds = Number(process.hrtime.bigint() - began) / 1e3 / 100000;
  assert.ok(sum > 0);
  assert.ok(microseconds < 100, `${microseconds} µs for each look-up`);
});
