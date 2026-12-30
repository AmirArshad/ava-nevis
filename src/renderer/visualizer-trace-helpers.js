(function initVisualizerTraceHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./canvas-helpers').advanceVisualizerEnvelope);
    return;
  }

  root.visualizerTraceHelpers = factory(root.canvasHelpers.advanceVisualizerEnvelope);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildVisualizerTraceHelpers(advanceEnvelope) {
  // One trace is the bars of one source and the clock they are drawn by. Time passes for it only
  // while a level covers it, so a source that sends nothing stands still and no bar is made up.

  // 5 px at 37.5 px a second: a quarter of a bar's place in each of the 30 pictures a second. At half a place the bars seem
  // to jump to and fro.
  const BAR_MS = 2000 / 15;

  // How long one level stands: 200 ms, the time to the next one, and 400 ms for one that is late.
  const LEVEL_COVER_MS = 200 + 400;

  function createTrace(historySize) {
    return {
      history: new Float32Array(historySize),
      writeIndex: 0,
      sampleCount: 0,
      envelope: 0,
      target: 0,
      phaseMs: 0, // time since the newest bar
      drawnUntil: -Infinity,
      coveredUntil: -Infinity, // no level yet
    };
  }

  /** Empties the picture. The clock goes on. */
  function clearTrace(trace) {
    trace.history.fill(0);
    trace.writeIndex = 0;
    trace.sampleCount = 0;
    trace.envelope = 0;
    trace.phaseMs = 0;
  }

  /** Empties the picture and waits for the next level. */
  function resetTrace(trace) {
    clearTrace(trace);
    trace.target = 0;
    trace.drawnUntil = -Infinity;
    trace.coveredUntil = -Infinity;
  }

  function resizeTrace(trace, newSize) {
    const targetSize = Math.max(3, newSize);
    const oldBuf = trace.history;
    const oldLen = oldBuf.length;
    if (oldLen === targetSize) return;

    const newBuf = new Float32Array(targetSize);
    const kept = Math.min(trace.sampleCount, targetSize);
    for (let k = 0; k < kept; k += 1) {
      const age = kept - 1 - k;
      const srcIdx = (((trace.writeIndex - 1 - age) % oldLen) + oldLen) % oldLen;
      newBuf[k] = oldBuf[srcIdx];
    }
    trace.history = newBuf;
    trace.writeIndex = kept % targetSize;
    trace.sampleCount = kept;
  }

  function isTraceCovered(trace, now) {
    return now <= trace.coveredUntil;
  }

  /** Moves the trace on to `now`, but never past the time that a level covers. */
  function advanceTrace(trace, now) {
    let remaining = Math.min(now, trace.coveredUntil) - trace.drawnUntil;
    if (!(remaining > 0)) return;
    trace.drawnUntil += remaining;

    while (remaining > 1e-9) {
      const toBoundary = BAR_MS - trace.phaseMs;
      const step = Math.min(remaining, toBoundary);
      trace.envelope = advanceEnvelope(trace.envelope, trace.target, step);
      remaining -= step;
      if (toBoundary - step > 1e-9) {
        trace.phaseMs += step;
        continue;
      }
      trace.phaseMs = 0;
      trace.history[trace.writeIndex] = trace.envelope;
      trace.writeIndex = (trace.writeIndex + 1) % trace.history.length;
      trace.sampleCount = Math.min(trace.sampleCount + 1, trace.history.length);
    }
  }

  /**
   * A level (0 to 1, as drawn) arrived for this source. The time before it is drawn with the level
   * before it. After a gap the trace starts empty: old and new bars side by side would hide the gap.
   * Returns whether old bars went, because then the picture must be drawn again, also for a quiet level.
   */
  function receiveTraceLevel(trace, level, now) {
    let oldBarsWent = false;
    if (!isTraceCovered(trace, now)) {
      oldBarsWent = trace.sampleCount > 0 || trace.envelope > 0;
      clearTrace(trace);
      trace.drawnUntil = now;
    } else {
      advanceTrace(trace, now);
    }
    trace.target = level;
    trace.coveredUntil = now + LEVEL_COVER_MS;
    return oldBarsWent;
  }

  return {
    BAR_MS,
    LEVEL_COVER_MS,
    createTrace,
    clearTrace,
    resetTrace,
    resizeTrace,
    isTraceCovered,
    advanceTrace,
    receiveTraceLevel,
  };
}));
