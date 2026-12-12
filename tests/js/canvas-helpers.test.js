'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const canvasHelpers = require('../../src/renderer/canvas-helpers');
const {
  roundedBar,
  mapVisualizerLevel,
  advanceVisualizerEnvelope,
  visualizerHistorySize,
  visualizerBarX,
  visualizerBarHeight,
} = canvasHelpers;

function assertClose(actual, expected, tolerance, message) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message}: expected ${expected} (±${tolerance}), got ${actual}`,
  );
}

test('roundedBar draws a closed rounded rectangle path on the injected ctx', () => {
  const calls = [];
  const ctx = {
    moveTo(...args) { calls.push(['moveTo', ...args]); },
    lineTo(...args) { calls.push(['lineTo', ...args]); },
    quadraticCurveTo(...args) { calls.push(['quadraticCurveTo', ...args]); },
    closePath(...args) { calls.push(['closePath', ...args]); },
  };

  roundedBar(ctx, 10, 20, 40, 8, 4);

  assert.equal(calls[0][0], 'moveTo');
  assert.equal(calls[calls.length - 1][0], 'closePath');
  assert.ok(calls.some((call) => call[0] === 'quadraticCurveTo'));
});

test('writeSignalTrace is retired from canvas-helpers exports', () => {
  assert.equal(canvasHelpers.writeSignalTrace, undefined);
});

test('mapVisualizerLevel hits perceptual anchors, stays monotonic, and clamps invalid inputs', () => {
  // Floor & silence gate
  assert.equal(mapVisualizerLevel(0), 0);
  assert.equal(mapVisualizerLevel(0.005), 0);
  assert.equal(mapVisualizerLevel(0.016), 0);

  // Exact anchors in a 28px well (max 26px)
  assertClose(visualizerBarHeight(mapVisualizerLevel(0.030), 28), 7, 1e-6, '0.030 -> 7px');
  assertClose(visualizerBarHeight(mapVisualizerLevel(0.080), 28), 12, 1e-6, '0.080 -> 12px');
  assertClose(visualizerBarHeight(mapVisualizerLevel(0.220), 28), 20.5, 1e-6, '0.220 -> 20.5px');
  assertClose(visualizerBarHeight(mapVisualizerLevel(0.350), 28), 24, 1e-6, '0.350 -> 24px');
  assertClose(visualizerBarHeight(mapVisualizerLevel(0.750), 28), 26, 1e-6, '0.750 -> 26px');
  assertClose(visualizerBarHeight(mapVisualizerLevel(1.000), 28), 26, 1e-6, '1.000 -> 26px');

  // Strict monotonicity across active range
  let prev = mapVisualizerLevel(0.016);
  for (let v = 0.017; v <= 0.75; v += 0.005) {
    const next = mapVisualizerLevel(v);
    assert.ok(next > prev, `expected monotonic increase at ${v.toFixed(3)}: ${next} <= ${prev}`);
    prev = next;
  }

  // Clamping & invalid inputs
  assert.equal(mapVisualizerLevel(-0.5), 0);
  assert.equal(mapVisualizerLevel(Number.NaN), 0);
  assert.equal(mapVisualizerLevel(Number.POSITIVE_INFINITY), 0);
  assert.equal(mapVisualizerLevel(Number.NEGATIVE_INFINITY), 0);
  assert.equal(mapVisualizerLevel(undefined), 0);
  assert.equal(mapVisualizerLevel(null), 0);
  assert.equal(mapVisualizerLevel(2.5), 1);
});

test('advanceVisualizerEnvelope matches 40ms attack / 90ms release and is frame-rate independent', () => {
  // Step up: ~99.3% of target in 200ms (1 - exp(-5))
  const attack200 = advanceVisualizerEnvelope(0, 1, 200);
  assertClose(attack200, 1 - Math.exp(-200 / 40), 1e-6, '200ms attack');

  // Step down: ~10.8% in 200ms, ~1.17% in 400ms
  const release200 = advanceVisualizerEnvelope(1, 0, 200);
  const release400 = advanceVisualizerEnvelope(1, 0, 400);
  assertClose(release200, Math.exp(-200 / 90), 1e-6, '200ms release');
  assertClose(release400, Math.exp(-400 / 90), 1e-6, '400ms release');

  // Snap to zero below 0.005 when target is 0
  assert.equal(advanceVisualizerEnvelope(0.004, 0, 10), 0);

  // Equivalence across 30Hz, 60Hz, and 120Hz time subdivisions
  const simulate = (start, target, totalMs, hz) => {
    const steps = Math.round((totalMs / 1000) * hz);
    const dt = totalMs / steps;
    let cur = start;
    for (let i = 0; i < steps; i += 1) {
      cur = advanceVisualizerEnvelope(cur, target, dt);
    }
    return cur;
  };

  for (const [start, target, totalMs] of [[0, 0.85, 200], [0.9, 0.1, 200], [0.9, 0, 300]]) {
    const v30 = simulate(start, target, totalMs, 30);
    const v60 = simulate(start, target, totalMs, 60);
    const v120 = simulate(start, target, totalMs, 120);
    assertClose(v30, v60, 1e-6, `30Hz vs 60Hz (${start}->${target})`);
    assertClose(v60, v120, 1e-6, `60Hz vs 120Hz (${start}->${target})`);
  }
});

test('visualizerHistorySize, visualizerBarX, and visualizerBarHeight match exact geometry contracts', () => {
  assert.equal(visualizerHistorySize(0), 3);
  assert.equal(visualizerHistorySize(-50), 3);
  assert.equal(visualizerHistorySize(529), Math.ceil(529 / 5) + 3);

  // Fractional bar positions: headX - phasePx - age * 5
  assertClose(visualizerBarX(522, 0, 1.25), 520.75, 1e-9, 'age 0');
  assertClose(visualizerBarX(522, 1, 1.25), 515.75, 1e-9, 'age 1');
  assertClose(visualizerBarX(522, 10, 3.75), 468.25, 1e-9, 'age 10');

  // Height clamps level to [0, 1] and reserves 2px vertical clearance
  assert.equal(visualizerBarHeight(1, 28), 26);
  assert.equal(visualizerBarHeight(2, 28), 26);
  assert.equal(visualizerBarHeight(-1, 28), 0);
  assert.equal(visualizerBarHeight(0.5, 28), 13);
  assert.equal(visualizerBarHeight(1, 2), 0);
  assert.equal(visualizerBarHeight(1, 0), 0);
});
