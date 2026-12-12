'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { ROOT, readUtf8 } = require('./source-scan-helpers');
const canvasHelpers = require('../../src/renderer/canvas-helpers');
const { getCaptureModeSources } = require('../../src/renderer/recording-state-helpers');

const appSource = readUtf8(path.join(ROOT, 'src/renderer/app.js')).replace(/\r\n/g, '\n');

function extractAudioVisualizerSource(source) {
  const start = source.indexOf('const VISUALIZER_BAR_WIDTH = 3;');
  assert.notEqual(start, -1, 'VISUALIZER_BAR_WIDTH marker');
  const endMarker = '\n// Handle page visibility changes';
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, 'AudioVisualizer end marker');
  return source.slice(start, end);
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
  vm.runInContext(`${extractAudioVisualizerSource(appSource)}\nthis.__AudioVisualizer = AudioVisualizer;`, context);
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

function extractBarXsFromCtx(ctx) {
  // Each roundedBar begins with moveTo(x + rr, y); collect distinct x centers of drawn bars
  const xs = [];
  for (const op of ctx.ops) {
    if (op[0] === 'moveTo' && op[1] > 0) {
      xs.push(op[1]);
    }
  }
  return xs;
}

test('AudioVisualizer keeps scrolling continuously for 12 frames after a single packet with exactly one RAF and 3 samples per 200ms', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');
  assert.equal(h.rafQueue.size, 1, 'start schedules exactly one RAF');

  // Deliver one speech packet
  h.visualizer.updateLevels({ mic: 0.22, desktop: 0.12 });
  assert.equal(h.rafQueue.size, 1, 'updateLevels must not schedule duplicate RAFs or invoke synchronously');

  // Step 12 frames at 60Hz (200ms total) with no further IPC packets
  const frameBarSnapshots = [];
  for (let frame = 0; frame < 12; frame += 1) {
    h.micCanvas._ctx.ops.length = 0;
    h.stepFrame(1000 / 60);
    assert.equal(h.rafQueue.size, 1, `frame ${frame} keeps exactly one outstanding RAF`);
    frameBarSnapshots.push(extractBarXsFromCtx(h.micCanvas._ctx));
  }

  // Exactly 3 history samples committed over 200ms (15 bars/sec)
  assert.equal(h.visualizer._tracks.mic.sampleCount, 3);
  assert.equal(h.visualizer._tracks.desktop.sampleCount, 3);

  // Horizontal positions of historical bars advance left continuously across frames
  // After frame 4 (>= 66.7ms), a historical bar exists and moves left on subsequent frames
  const laterXs = frameBarSnapshots.slice(5).map((xs) => xs[0]);
  assert.ok(laterXs.length >= 5);
  for (let i = 1; i < laterXs.length; i += 1) {
    assert.ok(laterXs[i] !== laterXs[i - 1], `expected horizontal movement between frames ${i - 1} and ${i}`);
  }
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

test('AudioVisualizer heartbeat handles silent packets, 5s timeout with single warning, fade/clear, and recovery', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');

  // Silent-but-valid packets keep heartbeat alive beyond 5s with zero warnings
  for (let i = 0; i < 30; i += 1) {
    h.stepFrame(200);
    h.visualizer.updateLevels({ mic: 0, desktop: 0 });
  }
  assert.equal(h.warns.length, 0);
  assert.equal(h.logs.length, 0);

  // Build real speech history
  for (let i = 0; i < 6; i += 1) {
    h.visualizer.updateLevels({ mic: 0.35, desktop: 0.25 });
    h.stepFrame(100);
  }
  assert.ok(h.visualizer._tracks.mic.sampleCount > 0);

  // Go 5.1s without a packet (255 frames * 20ms) -> triggers warning ONCE
  for (let i = 0; i < 255; i += 1) {
    h.stepFrame(20);
  }
  assert.equal(h.visualizer.heartbeatExpired, true);
  assert.equal(h.warns.length, 1);
  assert.equal(h.logs.length, 1);

  // Continue fading another 1.6s -> still only 1 warning, history cleared after 1.5s of fade
  for (let i = 0; i < 80; i += 1) {
    h.stepFrame(20);
  }
  assert.equal(h.warns.length, 1);
  assert.equal(h.visualizer.heartbeatHistoryCleared, true);
  assert.equal(h.visualizer._tracks.mic.sampleCount, 0);

  // Recovery packet resets latch and resumes cleanly
  h.visualizer.updateLevels({ mic: 0.25, desktop: 0.15 });
  assert.equal(h.visualizer.heartbeatExpired, false);
  assert.equal(h.visualizer.warningShown, false);
  h.stepFrame(100);
  assert.ok(h.visualizer._tracks.mic.sampleCount > 0);
});

test('AudioVisualizer suspends on document.hidden, grants fresh 5s heartbeat on return, and updates DPR without compounding scale', () => {
  const h = createVisualizerHarness({ dpr: 1 });
  h.visualizer.start('mic-and-desktop');
  assert.equal(h.micCanvas.width, 529);
  assert.deepEqual(h.micCanvas._ctx.transforms.at(-1), [1, 0, 0, 1, 0, 0]);

  // Populate history
  for (let i = 0; i < 5; i += 1) {
    h.visualizer.updateLevels({ mic: 0.25, desktop: 0.2 });
    h.stepFrame(80);
  }
  assert.ok(h.visualizer._tracks.mic.sampleCount > 0);

  // Hide window -> RAF canceled
  h.documentObj.dispatchVisibility(true);
  assert.equal(h.rafQueue.size, 0);

  // Stay hidden for 8 seconds (longer than 5s heartbeat AND long hidden threshold)
  h.setNow(h.getNow() + 8000);
  h.documentObj.dispatchVisibility(false);
  assert.equal(h.warns.length, 0, 'hidden window must not trigger outage warning on return');
  assert.equal(h.visualizer._tracks.mic.sampleCount, 0, 'long hidden interval clears stale history');
  assert.equal(h.rafQueue.size, 1);

  // Fresh 5s heartbeat window: 2s without packets after return still produces no warning
  for (let i = 0; i < 20; i += 1) h.stepFrame(100);
  assert.equal(h.warns.length, 0);

  // DPR change 1 -> 3 (clamped to 2): backing canvas resizes and setTransform resets without compounding
  h.windowObj.devicePixelRatio = 3;
  h.windowObj.dispatchResize();
  assert.equal(h.micCanvas.width, 529 * 2);
  assert.equal(h.micCanvas.height, 28 * 2);
  assert.deepEqual(h.micCanvas._ctx.transforms.at(-1), [2, 0, 0, 2, 0, 0]);
});

test('AudioVisualizer supports prefers-reduced-motion live meter, runtime preference toggle, muted hook, and clean start/stop teardown', () => {
  const h = createVisualizerHarness({ reducedMotion: true });
  h.visualizer.start('mic-and-desktop');
  assert.equal(h.rafQueue.size, 0, 'reduced-motion uses no continuous RAF');
  assert.equal(h.timers.size, 1, 'reduced-motion schedules single heartbeat timeout');

  // Packet repaints immediately without RAF
  h.micCanvas._ctx.ops.length = 0;
  h.visualizer.updateLevels({ mic: 0.35, desktop: 0.1 });
  assert.equal(h.rafQueue.size, 0);
  const fills = h.micCanvas._ctx.ops.filter((op) => op[0] === 'fill');
  assert.equal(fills.length, 2, 'rail + level fill drawn in reduced motion');

  // Heartbeat expiry clears fill and warns once
  h.micCanvas._ctx.ops.length = 0;
  h.advanceTimers(5100);
  assert.equal(h.warns.length, 1);
  assert.equal(h.micCanvas._ctx.ops.filter((op) => op[0] === 'fill').length, 1, 'only rail drawn when expired');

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

test('AudioVisualizer sleeps RAF during steady silence while preserving 5s heartbeat warning and waking immediately on speech', () => {
  const h = createVisualizerHarness();
  h.visualizer.start('mic-and-desktop');
  assert.equal(h.rafQueue.size, 1);

  // Initial quiet frame draws centerline once, then sleeps RAF and arms single heartbeat timer
  h.stepFrame(1000 / 60);
  assert.equal(h.rafQueue.size, 0, 'RAF sleeps when all tracks are quiet');
  assert.equal(h.timers.size, 1, 'idle heartbeat timer armed while sleeping');

  // Silent packets keep timer refreshed with zero RAF wakeups
  h.advanceTimers(3000);
  h.visualizer.updateLevels({ mic: 0.005, desktop: 0.002 });
  assert.equal(h.rafQueue.size, 0);
  assert.equal(h.warns.length, 0);

  // Genuine 5s silence outage still warns once
  h.advanceTimers(5100);
  assert.equal(h.warns.length, 1);
  assert.equal(h.visualizer.heartbeatExpired, true);

  // Speech packet wakes RAF immediately and clears outage state
  h.visualizer.updateLevels({ mic: 0.3, desktop: 0 });
  assert.equal(h.visualizer.heartbeatExpired, false);
  assert.equal(h.rafQueue.size, 1);
  h.stepFrame(1000 / 60);
  assert.equal(h.rafQueue.size, 1, 'stays running while speech bars are visible');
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

  // 3. Sub-pixel canvas dimensions (< 0.5px) are rejected cleanly without creating a 0x0 backing store.
  const subpixel = createVisualizerHarness({ width: 0.3, height: 0.3 });
  assert.equal(subpixel.visualizer._setupTrackCanvas(subpixel.visualizer._tracks.mic), false);
  assert.equal(subpixel.micCanvas.width, 0);
  assert.equal(subpixel.visualizer._tracks.mic.width, 0);
});
