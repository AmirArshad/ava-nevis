'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BAR_MS,
  LEVEL_COVER_MS,
  createTrace,
  clearTrace,
  resetTrace,
  resizeTrace,
  isTraceCovered,
  advanceTrace,
  receiveTraceLevel,
} = require('../../src/renderer/visualizer-trace-helpers');

const newestFirst = (trace) => Array.from({ length: trace.sampleCount }, (_, age) => (
  trace.history[(trace.writeIndex - 1 - age + trace.history.length) % trace.history.length]
));

test('time passes for a trace only while a level covers it', () => {
  const trace = createTrace(40);
  advanceTrace(trace, 10000);
  assert.equal(trace.sampleCount, 0, 'no level yet');
  assert.equal(isTraceCovered(trace, 0), false);

  assert.equal(receiveTraceLevel(trace, 1, 10000), false, 'there are no old bars to remove');
  advanceTrace(trace, 10000 + LEVEL_COVER_MS);
  assert.equal(trace.sampleCount, Math.floor(LEVEL_COVER_MS / BAR_MS));
  advanceTrace(trace, 60000);
  assert.equal(trace.sampleCount, Math.floor(LEVEL_COVER_MS / BAR_MS));
});

test('the steps in which time is drawn do not change the bars, and time never runs back', () => {
  const steps = { once: [390], fine: Array.from({ length: 39 }, (_, i) => (i + 1) * 10), back: [200, 120, 390, 60] };
  const drawn = Object.values(steps).map((times) => {
    const trace = createTrace(40);
    receiveTraceLevel(trace, 0.8, 0);
    times.forEach((time) => advanceTrace(trace, time));
    return [newestFirst(trace), trace.phaseMs];
  });
  for (const [bars, phaseMs] of drawn) {
    assert.equal(bars.length, 2);
    bars.forEach((bar, i) => assert.ok(Math.abs(bar - drawn[0][0][i]) < 1e-6));
    assert.ok(Math.abs(phaseMs - drawn[0][1]) < 1e-6);
  }
});

test('the time before a level is drawn with the level before it, and a level just inside the limit goes on', () => {
  const trace = createTrace(40);
  receiveTraceLevel(trace, 0, 0);
  assert.equal(receiveTraceLevel(trace, 1, LEVEL_COVER_MS), false);
  assert.deepEqual(newestFirst(trace), Array(4).fill(0), 'the loud level does not reach back');
  advanceTrace(trace, LEVEL_COVER_MS + 200);
  assert.equal(trace.sampleCount, 6);
  assert.ok(newestFirst(trace)[0] > 0.9);

  assert.equal(receiveTraceLevel(trace, 1, 2 * LEVEL_COVER_MS + 1), true, 'one millisecond more is a gap');
  assert.deepEqual([trace.sampleCount, trace.envelope, trace.phaseMs], [0, 0, 0]);
});

test('clearing keeps the clock, resetting waits for the next level, resizing keeps the newest bars', () => {
  const trace = createTrace(10);
  receiveTraceLevel(trace, 1, 0);
  advanceTrace(trace, 400);
  const bars = newestFirst(trace);
  resizeTrace(trace, 4);
  assert.deepEqual(newestFirst(trace), bars.slice(0, 4));
  resizeTrace(trace, 20);
  assert.deepEqual(newestFirst(trace), bars.slice(0, 4));

  clearTrace(trace);
  assert.deepEqual([trace.sampleCount, isTraceCovered(trace, 400)], [0, true]);
  resetTrace(trace);
  advanceTrace(trace, 400);
  assert.deepEqual([trace.sampleCount, trace.target, isTraceCovered(trace, 400)], [0, 0, false]);
});
