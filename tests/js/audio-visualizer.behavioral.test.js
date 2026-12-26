'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { readRendererFile } = require('./renderer-source-helpers');
const canvasHelpers = require('../../src/renderer/canvas-helpers');
const visualizerTraceHelpers = require('../../src/renderer/visualizer-trace-helpers');
const { getCaptureModeSources } = require('../../src/renderer/recording-state-helpers');

function extractAudioVisualizerSource(source) {
  const start = source.indexOf('const VISUALIZER_BAR_WIDTH = 3;');
  assert.notEqual(start, -1, 'VISUALIZER_BAR_WIDTH marker');
  return source.slice(start);
}

function createFakeCtx(canvas) {
  const ops = [];
  const ctx = {
    canvas,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    transforms: [],
    ops,
    clearRect(x, y, w, h) { ops.push(['clearRect', x, y, w, h]); },
    setTransform(a, b, c, d, e, f) {
      this.transforms.push([a, b, c, d, e, f]);
      ops.push(['setTransform', a, b, c, d, e, f]);
    },
    beginPath() { ops.push(['beginPath']); },
    moveTo(x, y) { ops.push(['moveTo', x, y]); },
    lineTo(x, y) { ops.push(['lineTo', x, y]); },
    quadraticCurveTo(cpx, cpy, x, y) { ops.push(['quadraticCurveTo', cpx, cpy, x, y]); },
    closePath() { ops.push(['closePath']); },
    stroke() { ops.push(['stroke', this.strokeStyle, this.lineWidth]); },
    fill() { ops.push(['fill', this.fillStyle, this.globalAlpha]); },
    save() { ops.push(['save']); },
    restore() { ops.push(['restore']); },
    createLinearGradient(x0, y0, x1, y1) {
      const stops = [];
      return {
        x0, y0, x1, y1, stops,
        addColorStop(offset, color) { stops.push([offset, color]); },
      };
    },
  };
  return ctx;
}

function createFakeCanvas(width = 529, height = 28) {
  const rect = { width, height };
  const canvas = {
    width: 0,
    height: 0,
    parentElement: { tagName: 'DIV' },
    getBoundingClientRect: () => ({ ...rect }),
    setRect(w, h) { rect.width = w; rect.height = h; },
  };
  canvas._ctx = createFakeCtx(canvas);
  canvas.getContext = () => canvas._ctx;
  return canvas;
}

function createVisualizerHarness({ reducedMotion = false, dpr = 2, width = 529, height = 28, recordTabActive = true } = {}) {
  let nowMs = 1000;
  let nextRafId = 1;
  const rafQueue = new Map();
  let nextTimerId = 1;
  const timers = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const resizeObservers = [];
  const logs = [];
  const warns = [];

  const mediaListeners = new Map();
  const mediaStates = {
    '(prefers-reduced-motion: reduce)': reducedMotion,
  };

  const container = { style: { display: 'none' } };
  const micTrackEl = { hidden: false };
  const desktopTrackEl = { hidden: false };
  const recordTabClasses = new Set(recordTabActive ? ['tab-pane', 'active'] : ['tab-pane']);
  const recordTabEl = {
    classList: {
      contains: (name) => recordTabClasses.has(name),
      toggle: (name, force) => {
        if (force) recordTabClasses.add(name);
        else recordTabClasses.delete(name);
      },
    },
  };
  const micCanvas = createFakeCanvas(width, height);
  const desktopCanvas = createFakeCanvas(width, height);

  const elements = {
    'record-tab': recordTabEl,
    'audio-visualizer': container,
    'mic-waveform': micCanvas,
    'desktop-waveform': desktopCanvas,
    'mic-visualizer-track': micTrackEl,
    'desktop-visualizer-track': desktopTrackEl,
  };

  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      resizeObservers.push(this);
    }
    observe(target) { this.observed.push(target); }
    disconnect() { this.disconnected = true; this.observed = []; }
    trigger() { if (!this.disconnected) this.cb([]); }
  }

  const documentObj = {
    hidden: false,
    documentElement: {},
    getElementById: (id) => elements[id] || null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchVisibility(hidden) {
      this.hidden = hidden;
      for (const fn of [...(docListeners.get('visibilitychange') || [])]) fn();
    },
  };

  const windowObj = {
    devicePixelRatio: dpr,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchResize() {
      for (const fn of [...(winListeners.get('resize') || [])]) fn();
    },
    matchMedia(query) {
      if (!mediaListeners.has(query)) mediaListeners.set(query, new Set());
      return {
        media: query,
        get matches() { return Boolean(mediaStates[query]); },
        addEventListener(_type, fn) { mediaListeners.get(query).add(fn); },
        removeEventListener(_type, fn) { mediaListeners.get(query).delete(fn); },
      };
    },
  };

  const context = {
    ...canvasHelpers,
    visualizerTraceHelpers,
    getCaptureModeSources,
    document: documentObj,
    window: windowObj,
    ResizeObserver: FakeResizeObserver,
    recordingState: 'recording',
    performance: { now: () => nowMs },
    getComputedStyle: () => ({
      getPropertyValue: (prop) => (prop === '--accent-rgb' ? '184, 168, 201' : (prop === '--sky-rgb' ? '168, 176, 200' : '')),
    }),
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    setTimeout(cb, delay) {
      const id = nextTimerId++;
      timers.set(id, { cb, fireAt: nowMs + delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    console: {
      warn: (...args) => warns.push(args.join(' ')),
      log() {},
      error() {},
    },
    addLog: (msg, level) => logs.push({ msg, level }),
  };

  vm.createContext(context);
  vm.runInContext(`${extractAudioVisualizerSource(readRendererFile('audio-visualizer.js'))}\nthis.__AudioVisualizer = AudioVisualizer;`, context);
  const visualizer = new context.__AudioVisualizer();

  function stepFrame(dtMs = 1000 / 60) {
    nowMs += dtMs;
    const pending = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of pending) {
      cb(nowMs);
    }
  }

  function advanceTimers(dtMs) {
    nowMs += dtMs;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.fireAt <= nowMs) {
        timers.delete(id);
        entry.cb();
      }
    }
  }

  function setReducedMotion(next) {
    mediaStates['(prefers-reduced-motion: reduce)'] = next;
    for (const fn of [...(mediaListeners.get('(prefers-reduced-motion: reduce)') || [])]) {
      fn({ matches: next });
    }
  }

  return {
    visualizer,
    context,
    documentObj,
    windowObj,
    container,
    micCanvas,
    desktopCanvas,
    micTrackEl,
    desktopTrackEl,
    rafQueue,
    timers,
    docListeners,
    winListeners,
    mediaListeners,
    resizeObservers,
    logs,
    warns,
    setNow: (ms) => { nowMs = ms; },
    getNow: () => nowMs,
    stepFrame,
    advanceTimers,
    setReducedMotion,
  };
}

const HEAD_X = 529 - 7;
const FRAME_MS = 1000 / 60;

/** What the last draw of a canvas shows: the committed bars, oldest first, and the live bar at the right edge. */
function readPicture(canvas, headX = HEAD_X) {
  const { ops } = canvas._ctx;
  const lastDraw = ops.slice(ops.map((op) => op[0]).lastIndexOf('clearRect'));
  // Every bar begins with moveTo at its middle; the centerline and the meter begin further left.
  const xs = lastDraw.filter((op) => op[0] === 'moveTo' && op[1] > 0).map((op) => op[1]);
  return {
    bars: xs.filter((x) => x < headX - 0.001),
    head: xs.some((x) => Math.abs(x - headX) <= 0.001),
    ops: JSON.stringify(lastDraw),
  };
}

/** Steps frames for `ms`, with a levels message every `packetMs` when `levels` is given. */
function play(h, ms, levels = null, packetMs = 200) {
  const end = h.getNow() + ms;
  let nextPacket = h.getNow();
  while (h.getNow() < end - 0.001) {
    if (levels && h.getNow() >= nextPacket - 0.001) {
      h.visualizer.updateLevels(levels);
      nextPacket += packetMs;
    }
    h.stepFrame(Math.min(FRAME_MS, end - h.getNow()));
  }
}

test('one level moves the trace for 600 ms, then it stands still and nothing is redrawn', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');
  assert.equal(h.rafQueue.size, 1, 'start schedules exactly one RAF');
  h.visualizer.updateLevels({ mic: 0.22, desktop: 0.12 });
  assert.equal(h.rafQueue.size, 1, 'updateLevels must not schedule duplicate RAFs or invoke synchronously');

  const newest = [];
  for (let frame = 0; frame < 35; frame += 1) {
    h.stepFrame(FRAME_MS);
    assert.equal(h.rafQueue.size, 1, `frame ${frame} keeps exactly one outstanding RAF`);
    newest.push(readPicture(h.micCanvas).bars.at(-1));
  }
  for (let i = 9; i < newest.length; i += 1) {
    assert.notEqual(newest[i], newest[i - 1], `expected horizontal movement between frames ${i - 1} and ${i}`);
  }

  play(h, 100);
  const still = readPicture(h.micCanvas);
  assert.equal(h.visualizer._tracks.mic.sampleCount, 9, '600 ms are 9 bars');
  assert.equal(h.visualizer._tracks.desktop.sampleCount, 9);
  assert.ok(still.bars.length >= 8);
  assert.equal(h.rafQueue.size, 0, 'a trace that stands still needs no frames');

  play(h, 20000);
  h.windowObj.dispatchResize(); // forces a redraw
  assert.equal(h.visualizer._tracks.mic.sampleCount, 9, 'no bar for time without a level');
  assert.equal(readPicture(h.micCanvas).ops, still.ops, 'the last real bars keep their place, colour and opacity');
  assert.equal(h.warns.length, 0);
  assert.equal(h.logs.length, 0);
});

test('a frame that comes late draws only the time that a level covers', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-only');
  h.visualizer.updateLevels({ mic: 0.3, desktop: 0 });
  h.stepFrame(7000);
  assert.equal(h.visualizer._tracks.mic.sampleCount, 9, 'seven seconds, 600 ms of them covered');

  // Inside the covered time a slow frame loses nothing, so the trace keeps its speed.
  const slow = createVisualizerHarness();
  slow.visualizer.start('mic-only');
  slow.visualizer.updateLevels({ mic: 0.3, desktop: 0 });
  slow.stepFrame(340);
  assert.equal(slow.visualizer._tracks.mic.sampleCount, 5);

  // Frames that stop while levels keep arriving (a covered window) lose nothing either.
  const covered = createVisualizerHarness();
  covered.visualizer.start('mic-only');
  for (let i = 0; i < 10; i += 1) {
    covered.visualizer.updateLevels({ mic: 0.3, desktop: 0 });
    covered.setNow(covered.getNow() + 200);
  }
  covered.stepFrame(1);
  assert.equal(covered.visualizer._tracks.mic.sampleCount, 30, '2 s are 30 bars');
});

test('a level after a gap starts a clean trace at the right edge and never fills the gap', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');
  play(h, 2000, { mic: 0.3, desktop: 0.2 });
  play(h, 3000);
  assert.ok(readPicture(h.micCanvas).bars.length > 25, 'the old bars stand still until a level comes');

  // Messages that waited arrive together: they stand for no time of their own.
  for (let i = 0; i < 15; i += 1) h.visualizer.updateLevels({ mic: 0.3, desktop: 0.2 });
  h.stepFrame(FRAME_MS);
  const back = readPicture(h.micCanvas);
  assert.deepEqual([back.bars.length, back.head], [0, true], 'old bars are gone, only the live bar is there');
  play(h, 400 - FRAME_MS, { mic: 0.3, desktop: 0.2 });
  assert.equal(h.visualizer._tracks.mic.sampleCount, 6);
  assert.equal(h.visualizer._tracks.desktop.sampleCount, 6);
});

test('a source that comes back quiet also loses its old bars', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');
  play(h, 1000, { mic: 0.3, desktop: 0.2 });
  play(h, 1000);
  assert.ok(readPicture(h.micCanvas).bars.length > 10);
  play(h, 1000, { mic: 0, desktop: 0 });
  assert.deepEqual([readPicture(h.micCanvas).bars, readPicture(h.desktopCanvas).bars], [[], []]);
  assert.equal(h.rafQueue.size, 0);
});

/** A small repeatable random number generator, so a failing replay can be run again. */
function createRandom(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Plays level messages with the given gaps and measures the drawn trace: how far it moved, stops and restarts. */
function replay(gaps) {
  const width = 60;
  const h = createVisualizerHarness({ width });
  h.visualizer.start('mic-only');
  const result = { movedMs: 0, stops: 0, restarts: 0, elapsedMs: 0 };
  let previous = null;
  let wasStill = false;
  let previousDraw = '';
  const startedAt = h.getNow();
  let packetAt = startedAt;
  for (const gap of [0, ...gaps]) {
    packetAt += gap;
    while (h.getNow() + FRAME_MS < packetAt) {
      h.stepFrame(FRAME_MS);
      const picture = readPicture(h.micCanvas, width - 7);
      h.micCanvas._ctx.ops.splice(0, h.micCanvas._ctx.ops.length - 400);
      const phase = picture.bars.length > 0 ? picture.bars.at(-1) : null;
      const still = picture.bars.length > 0 && picture.ops === previousDraw;
      if (still && !wasStill) result.stops += 1;
      if (previous !== null && phase === null) result.restarts += 1;
      // Bars are 5 px apart and move 75 px a second, so a frame moves them by less than one place.
      if (previous !== null && phase !== null) result.movedMs += ((((previous - phase) % 5) + 5) % 5) / 0.075;
      previous = phase;
      wasStill = still;
      previousDraw = picture.ops;
    }
    h.setNow(Math.max(h.getNow(), packetAt));
    h.visualizer.updateLevels({ mic: 0.3, desktop: 0 });
  }
  result.elapsedMs = h.getNow() - startedAt;
  return result;
}

test('15 minutes of unevenly spaced levels never stop the trace or change its speed', () => {
  const random = createRandom(55);
  const gaps = [];
  for (let sum = 0; sum < 15 * 60 * 1000; sum += gaps.at(-1)) gaps.push(150 + random() * 200);
  const seen = replay(gaps);
  assert.deepEqual([seen.stops, seen.restarts], [0, 0]);
  assert.ok(Math.abs(seen.elapsedMs - seen.movedMs) < 200, `moved ${seen.movedMs} of ${seen.elapsedMs} ms`);
});

test('one late or missing level does not stop the trace, and nine gaps of 700 to 900 ms stop it nine times', () => {
  const withLongGaps = (from, to) => {
    const random = createRandom(56);
    const gaps = [];
    for (let sum = 0; sum < 15 * 60 * 1000; sum += gaps.at(-1)) {
      gaps.push(gaps.length % 380 === 379 ? from + random() * (to - from) : 150 + random() * 200);
    }
    assert.equal(gaps.filter((gap) => gap >= from).length, 9);
    return gaps;
  };
  const late = replay(withLongGaps(500, 600));
  assert.deepEqual([late.stops, late.restarts], [0, 0]);
  assert.ok(Math.abs(late.elapsedMs - late.movedMs) < 200, `moved ${late.movedMs} of ${late.elapsedMs} ms`);

  const gaps = withLongGaps(700, 900);
  const missing = gaps.filter((gap) => gap >= 700).reduce((sum, gap) => sum + gap - 600, 0);
  const seen = replay(gaps);
  assert.deepEqual([seen.stops, seen.restarts], [9, 9]);
  // A new trace shows its first bar after up to 110 ms, which this measurement cannot see.
  const unseen = seen.elapsedMs - seen.movedMs - missing;
  assert.ok(unseen > -50 && unseen < 200 + 9 * 130, `${unseen} ms are not explained by the gaps`);
});

test('a source without a level stands still by itself and comes back with a clean trace of its own', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');
  play(h, 1000, { mic: 0.3, desktop: 0.2 });

  play(h, 2000, { mic: null, desktop: 0.2 });
  const micStill = readPicture(h.micCanvas).ops;
  const desktopBefore = readPicture(h.desktopCanvas);
  play(h, 1000, { desktop: 0.2 });
  assert.equal(readPicture(h.micCanvas).ops, micStill, 'the microphone stands still');
  assert.ok(readPicture(h.micCanvas).bars.length > 10);
  assert.ok(readPicture(h.desktopCanvas).bars.length > desktopBefore.bars.length, 'desktop goes on');

  h.visualizer.updateLevels({ mic: 0.3, desktop: 0.2 });
  h.stepFrame(FRAME_MS);
  assert.deepEqual(readPicture(h.micCanvas).bars, []);
  assert.ok(readPicture(h.desktopCanvas).bars.length > 50, 'the other trace is left alone');
});

test('AudioVisualizer preserves newest history in chronological order across ring wraparound and canvas resize', () => {
  const h = createVisualizerHarness({ width: 50, height: 28 }); // historySize = ceil(50/5)+3 = 13
  h.visualizer.start('mic-only');
  assert.equal(h.desktopTrackEl.hidden, true);
  assert.equal(h.micTrackEl.hidden, false);

  // Push > 20 samples so the 13-slot ring wraps around multiple times
  for (let step = 0; step < 20; step += 1) {
    h.visualizer.updateLevels({ mic: 0.04 + (step % 5) * 0.08, desktop: 0.5 });
    h.stepFrame(66.6667);
  }
  const track = h.visualizer._tracks.mic;
  const readChronological = (t) => {
    const out = [];
    const len = t.history.length;
    for (let age = t.sampleCount - 1; age >= 0; age -= 1) {
      const idx = (((t.writeIndex - 1 - age) % len) + len) % len;
      out.push(t.history[idx]);
    }
    return out;
  };
  const beforeResize = readChronological(track);
  assert.equal(beforeResize.length, 13);

  // Grow canvas to 200px (historySize = 43) -> all 13 samples preserved in exact chronological order
  h.micCanvas.setRect(200, 28);
  h.resizeObservers[0].trigger();
  assert.equal(track.history.length, canvasHelpers.visualizerHistorySize(200));
  assert.deepEqual(readChronological(track), beforeResize);

  // Shrink canvas to 25px (historySize = 8) -> newest 8 samples preserved in exact chronological order
  h.micCanvas.setRect(25, 28);
  h.resizeObservers[0].trigger();
  assert.equal(track.history.length, canvasHelpers.visualizerHistorySize(25));
  assert.deepEqual(readChronological(track), beforeResize.slice(-8));
});

test('quiet levels are levels: a silent recording is drawn as silence and speech follows its old bars', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');
  play(h, 1000, { mic: 0.35, desktop: 0.25 });
  const spoken = readPicture(h.micCanvas).bars.length;
  play(h, 1000, { mic: 0, desktop: 0 });
  const quiet = readPicture(h.micCanvas);
  assert.equal(quiet.head, false);
  assert.ok(quiet.bars.length >= spoken, 'the spoken part is still there');
  assert.ok(quiet.bars.at(-1) < HEAD_X - 30, 'and has moved on');
  play(h, 200, { mic: 0.35, desktop: 0.25 });
  assert.ok(readPicture(h.micCanvas).bars.length > spoken, 'speech goes on in the same trace');
});

test('a window that was hidden starts again with a clean trace, and DPR changes do not compound the scale', () => {
  const h = createVisualizerHarness({ dpr: 1 });
  h.visualizer.start('mic-and-desktop');
  assert.equal(h.micCanvas.width, 529);
  assert.deepEqual(h.micCanvas._ctx.transforms.at(-1), [1, 0, 0, 1, 0, 0]);

  // A hidden window gets no levels, whether it is away for one second or for eight.
  for (const away of [1000, 8000]) {
    play(h, 400, { mic: 0.25, desktop: 0.2 });
    assert.ok(readPicture(h.micCanvas).bars.length > 0);
    h.documentObj.dispatchVisibility(true);
    assert.equal(h.rafQueue.size, 0);
    h.setNow(h.getNow() + away);
    h.documentObj.dispatchVisibility(false);
    assert.equal(h.rafQueue.size, 1);
    play(h, 1000);
    const waiting = readPicture(h.micCanvas);
    assert.deepEqual([waiting.bars.length, waiting.head], [0, false], 'nothing is drawn until a level comes');
  }
  play(h, 200, { mic: 0.25, desktop: 0.2 });
  assert.equal(h.visualizer._tracks.mic.sampleCount, 3, 'only the time since the return is drawn');
  assert.equal(h.warns.length, 0);
  assert.equal(h.logs.length, 0);

  // DPR change 1 -> 3 (clamped to 2): backing canvas resizes and setTransform resets without compounding
  h.windowObj.devicePixelRatio = 3;
  h.windowObj.dispatchResize();
  assert.equal(h.micCanvas.width, 529 * 2);
  assert.equal(h.micCanvas.height, 28 * 2);
  assert.deepEqual(h.micCanvas._ctx.transforms.at(-1), [2, 0, 0, 2, 0, 0]);
});

test('AudioVisualizer supports prefers-reduced-motion live meter, runtime preference toggle, muted hook, and clean start/stop teardown', () => {
  const h = createVisualizerHarness({ reducedMotion: true });
  // The meter draws its rail and, when there is a level, the fill on it.
  const fills = (canvas) => {
    const { ops } = canvas._ctx;
    return ops.slice(ops.map((op) => op[0]).lastIndexOf('clearRect')).filter((op) => op[0] === 'fill').length;
  };
  h.visualizer.start('mic-and-desktop');
  assert.equal(h.rafQueue.size, 0, 'reduced-motion uses no continuous RAF');
  assert.equal(h.timers.size, 0, 'nothing to clear before the first level');
  assert.equal(fills(h.micCanvas), 1);

  // Levels repaint at once, and unevenly spaced ones never blink.
  for (const gap of [200, 350, 590, 150]) {
    h.visualizer.updateLevels({ mic: 0.35, desktop: 0.1 });
    assert.equal(fills(h.micCanvas), 2, 'rail + level fill drawn in reduced motion');
    h.advanceTimers(gap);
    assert.equal(fills(h.micCanvas), 2);
  }
  assert.equal(h.rafQueue.size, 0);

  // The meter shows the level of now: without one it is empty, for each source by itself.
  h.visualizer.updateLevels({ mic: 0.35, desktop: 0.1 });
  h.advanceTimers(400);
  h.visualizer.updateLevels({ desktop: 0.1 });
  h.advanceTimers(210);
  assert.deepEqual([fills(h.micCanvas), fills(h.desktopCanvas)], [1, 2]);
  h.advanceTimers(400);
  assert.deepEqual([fills(h.micCanvas), fills(h.desktopCanvas)], [1, 1]);
  assert.equal(h.timers.size, 0);
  assert.equal(h.warns.length, 0);
  h.visualizer.updateLevels({ mic: 0.35, desktop: 0.1 });
  assert.equal(fills(h.micCanvas), 2, 'a real level fills it again');

  // Runtime toggle from reduced motion -> scrolling motion starts RAF without restarting recording
  h.setReducedMotion(false);
  assert.equal(h.visualizer.reducedMotion, false);
  assert.equal(h.rafQueue.size, 1);
  assert.equal(h.timers.size, 0);

  // Future mute hook clears history and draws only quiet centerline
  h.visualizer.updateLevels({ mic: 0.4, desktop: 0.3 });
  h.stepFrame(100);
  h.micCanvas._ctx.ops.length = 0;
  h.visualizer.setSourceMuted('mic', true);
  assert.equal(h.visualizer._tracks.mic.sampleCount, 0);
  assert.equal(h.micCanvas._ctx.ops.filter((op) => op[0] === 'fill').length, 0);
  assert.equal(h.micCanvas._ctx.ops.filter((op) => op[0] === 'stroke').length, 1);

  // Repeated start/stop cycles never leak listeners, observers, timers, or RAFs
  for (let cycle = 0; cycle < 4; cycle += 1) {
    h.visualizer.start('desktop-only');
    assert.equal(h.micTrackEl.hidden, true);
    assert.equal(h.desktopTrackEl.hidden, false);
    h.visualizer.stop();
  }
  assert.equal(h.rafQueue.size, 0);
  assert.equal(h.timers.size, 0);
  assert.equal((h.docListeners.get('visibilitychange') || new Set()).size, 0);
  assert.equal((h.winListeners.get('resize') || new Set()).size, 0);
  assert.equal((h.mediaListeners.get('(prefers-reduced-motion: reduce)') || new Set()).size, 0);
  assert.ok(h.resizeObservers.every((obs) => obs.disconnected));
  assert.equal(h.container.style.display, 'none');
});

test('AudioVisualizer caps redraw cadence to ~60fps on 120Hz displays without dropping elapsed time', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-only');
  h.visualizer.updateLevels({ mic: 0.3, desktop: 0 });

  let drawCount = 0;
  for (let tick = 0; tick < 12; tick += 1) {
    h.micCanvas._ctx.ops.length = 0;
    h.stepFrame(1000 / 120);
    if (h.micCanvas._ctx.ops.some((op) => op[0] === 'clearRect')) {
      drawCount += 1;
    }
    assert.equal(h.rafQueue.size, 1);
  }
  assert.equal(drawCount, 6, '120Hz display should redraw at ~60Hz');
  // 12 ticks * 8.333ms = 100ms, last draw at tick 10 (~91.7ms) -> 1 history sample committed cleanly
  assert.ok(h.visualizer._tracks.mic.sampleCount >= 1);
});

test('AudioVisualizer sleeps RAF during steady silence and wakes immediately on speech', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');
  assert.equal(h.rafQueue.size, 1);

  // Initial quiet frame draws centerline once, then sleeps RAF
  h.stepFrame(1000 / 60);
  assert.equal(h.rafQueue.size, 0, 'RAF sleeps when all tracks are quiet');
  assert.equal(h.timers.size, 0);

  // Silent packets cause zero RAF wakeups
  for (let i = 0; i < 20; i += 1) {
    h.advanceTimers(200);
    h.visualizer.updateLevels({ mic: 0.005, desktop: 0.002 });
    assert.equal(h.rafQueue.size, 0);
  }

  // Speech packet wakes RAF immediately
  h.advanceTimers(200);
  h.visualizer.updateLevels({ mic: 0.3, desktop: 0 });
  assert.equal(h.rafQueue.size, 1);
  h.stepFrame(1000 / 60);
  assert.equal(h.rafQueue.size, 1, 'stays running while speech bars are visible');
});

test('a muted source keeps its own look, and unmuting it is no return from a loss', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');
  play(h, 1000, { mic: 0.3, desktop: 0.2 });
  h.visualizer.setSourceMuted('mic', true);
  const mutedLook = readPicture(h.micCanvas).ops;
  play(h, 3000, { mic: 0, desktop: 0.2 });
  assert.equal(readPicture(h.micCanvas).ops, mutedLook, 'muted is a flat line, not a trace that stands still');

  const desktopBars = readPicture(h.desktopCanvas).bars.length;
  h.visualizer.setSourceMuted('mic', false);
  play(h, 100);
  assert.deepEqual([readPicture(h.micCanvas).bars.length, readPicture(h.micCanvas).head], [0, false]);
  play(h, 400, { mic: 0.3, desktop: 0.2 });
  assert.equal(readPicture(h.micCanvas).head, true);
  assert.ok(readPicture(h.micCanvas).bars.length >= 4);
  assert.ok(readPicture(h.desktopCanvas).bars.length >= desktopBars, 'the other source never restarted');
});

test('a second recording in the same page begins with a clean trace and waits for its own levels', () => {
  for (const reducedMotion of [false, true]) {
    const h = createVisualizerHarness({ reducedMotion });
    const fresh = () => {
      h.visualizer.start('mic-and-desktop');
      h.stepFrame(FRAME_MS);
      return readPicture(h.micCanvas).ops;
    };
    const first = fresh();
    play(h, 1000, { mic: 0.5, desktop: 0.5 });
    h.visualizer.stop();
    h.visualizer.updateLevels({ mic: 0.5, desktop: 0.5 }); // a late message of the old recording
    assert.equal(h.timers.size, 0);
    assert.equal(fresh(), first, 'right after a stop');
    play(h, 1000, { mic: 0.5, desktop: 0.5 });
    assert.equal(fresh(), first, 'started again without a stop');
    play(h, 1000);
    assert.equal(readPicture(h.micCanvas).ops, first);
  }
});

test('AudioVisualizer.setSourceMuted flattens only the muted track while keeping the other track live', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');

  for (let i = 0; i < 4; i += 1) {
    h.visualizer.updateLevels({ mic: 0.35, desktop: 0.25 });
    h.stepFrame(80);
  }
  assert.ok(h.visualizer._tracks.mic.sampleCount > 0);
  assert.ok(h.visualizer._tracks.desktop.sampleCount > 0);

  // Mute mic only: mic clears to quiet centerline; desktop keeps live bars.
  h.micCanvas._ctx.ops.length = 0;
  h.desktopCanvas._ctx.ops.length = 0;
  h.visualizer.setSourceMuted('mic', true);
  assert.equal(h.visualizer._tracks.mic.muted, true);
  assert.equal(h.visualizer._tracks.desktop.muted, false);
  assert.equal(h.visualizer._tracks.mic.sampleCount, 0);
  assert.ok(h.visualizer._tracks.desktop.sampleCount > 0);
  assert.equal(h.micCanvas._ctx.ops.filter((op) => op[0] === 'fill').length, 0);
  assert.equal(h.micCanvas._ctx.ops.filter((op) => op[0] === 'stroke').length, 1);
  assert.ok(h.desktopCanvas._ctx.ops.filter((op) => op[0] === 'fill').length > 0);

  // Unmute mic: resumes live scrolling bars on subsequent level packets.
  h.visualizer.setSourceMuted('mic', false);
  h.visualizer.updateLevels({ mic: 0.4, desktop: 0.2 });
  h.stepFrame(80);
  assert.equal(h.visualizer._tracks.mic.muted, false);
  assert.ok(h.visualizer._tracks.mic.sampleCount > 0);

  // New start() always resets muted flags.
  h.visualizer.setSourceMuted('desktop', true);
  assert.equal(h.visualizer._tracks.desktop.muted, true);
  h.visualizer.start('mic-and-desktop');
  assert.equal(h.visualizer._tracks.mic.muted, false);
  assert.equal(h.visualizer._tracks.desktop.muted, false);

  // Calling setSourceMuted with unchanged state is a no-op (zero extra redraws).
  h.micCanvas._ctx.ops.length = 0;
  h.desktopCanvas._ctx.ops.length = 0;
  h.visualizer.setSourceMuted('mic', false);
  h.visualizer.setSourceMuted('desktop', false);
  assert.equal(h.micCanvas._ctx.ops.length, 0);
  assert.equal(h.desktopCanvas._ctx.ops.length, 0);
});

test('AudioVisualizer suspends RAF when Record tab is inactive and resumes cleanly on return', () => {
  // 1. Starting recording from another tab (e.g. shortcut) schedules zero RAF and avoids 0x0 reflow spin.
  const inactive = createVisualizerHarness({ width: 0, height: 0, recordTabActive: false });
  inactive.visualizer.start('mic-and-desktop');
  assert.equal(inactive.rafQueue.size, 0, 'no RAF while Record tab is inactive');
  inactive.visualizer.updateLevels({ mic: 0.4, desktop: 0.2 });
  assert.equal(inactive.rafQueue.size, 0, 'incoming levels stay suspended while Record tab is inactive');

  // Switching back to Record tab re-measures and schedules RAF.
  inactive.micCanvas.setRect(280, 30);
  inactive.desktopCanvas.setRect(280, 30);
  inactive.visualizer.setTabVisible(true);
  assert.equal(inactive.rafQueue.size, 1);

  // 2. Switching away mid-recording cancels RAF; returning after long away clears stale history.
  inactive.stepFrame(80);
  assert.ok(inactive.visualizer._tracks.mic.sampleCount > 0);
  inactive.visualizer.setTabVisible(false);
  assert.equal(inactive.rafQueue.size, 0);
  inactive.advanceTimers(15000);
  inactive.visualizer.setTabVisible(true);
  assert.equal(inactive.visualizer._tracks.mic.sampleCount, 0, 'stale history cleared after long tab switch');
  assert.equal(inactive.rafQueue.size, 1);

  // Another tab does not stop the levels, so the time away is real and is there on return.
  play(inactive, 400, { mic: 0.4, desktop: 0.2 });
  inactive.visualizer.setTabVisible(false);
  for (let i = 0; i < 5; i += 1) {
    inactive.visualizer.updateLevels({ mic: 0.4, desktop: 0.2 });
    inactive.advanceTimers(200);
  }
  assert.equal(inactive.rafQueue.size, 0);
  inactive.visualizer.setTabVisible(true);
  inactive.stepFrame(FRAME_MS);
  assert.equal(inactive.visualizer._tracks.mic.sampleCount, 21, '1.4 s are 21 bars');

  // 3. Sub-pixel canvas dimensions (< 0.5px) are rejected cleanly without creating a 0x0 backing store.
  const subpixel = createVisualizerHarness({ width: 0.3, height: 0.3 });
  assert.equal(subpixel.visualizer._setupTrackCanvas(subpixel.visualizer._tracks.mic), false);
  assert.equal(subpixel.micCanvas.width, 0);
  assert.equal(subpixel.visualizer._tracks.mic.width, 0);
});

/** The colours of the last draw of a canvas, without their opacity. */
function readColors(canvas) {
  const { ops } = canvas._ctx;
  const text = JSON.stringify(ops.slice(ops.map((op) => op[0]).lastIndexOf('clearRect')));
  return [...new Set([...text.matchAll(/rgba\((\d+, \d+, \d+)/g)].map((match) => match[1]))];
}

test('a lost source keeps its bars in grey, and its first level starts it clean in its own colour', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');
  play(h, 2000, { mic: 0.3, desktop: 0.3 });
  play(h, 5000, { desktop: 0.3 });
  const [own] = readColors(h.micCanvas);
  const { bars } = readPicture(h.micCanvas);
  const desktop = readColors(h.desktopCanvas);
  assert.ok(bars.length > 10);

  h.visualizer.setSourceLost('mic', true);
  assert.deepEqual(readColors(h.micCanvas), ['131, 139, 136'], 'at once, although a still trace asks for no frame');
  assert.deepEqual(readPicture(h.micCanvas).bars, bars);
  play(h, 1000, { desktop: 0.3 });
  assert.deepEqual(readPicture(h.micCanvas).bars, bars);
  assert.deepEqual(readColors(h.desktopCanvas), desktop);

  h.visualizer.setSourceLost('mic', false);
  h.visualizer.updateLevels({ mic: 0.3, desktop: 0.3 });
  h.stepFrame(FRAME_MS);
  assert.deepEqual(readColors(h.micCanvas), [own]);
  assert.equal(readPicture(h.micCanvas).bars.length, 0);
});

test('a new recording does not take over the grey of the last one', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-only');
  play(h, 500, { mic: 0.3 });
  const own = readColors(h.micCanvas);
  h.visualizer.setSourceLost('mic', true);
  h.visualizer.stop();
  h.visualizer.start('mic-only');
  play(h, 500, { mic: 0.3 });
  assert.deepEqual(readColors(h.micCanvas), own);
});
