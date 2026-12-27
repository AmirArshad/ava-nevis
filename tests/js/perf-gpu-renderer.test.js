'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');

const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource, readRendererFile, readStyles } = require('./renderer-source-helpers');
const canvasHelpers = require('../../src/renderer/canvas-helpers');
const visualizerTraceHelpers = require('../../src/renderer/visualizer-trace-helpers');
const { getCaptureModeSources } = require('../../src/renderer/recording-state-helpers');

const cssSource = readStyles();
const appSource = readAppSource();

function extractAudioVisualizerSource(source) {
  const start = source.indexOf('const VISUALIZER_BAR_WIDTH = 3;');
  assert.notEqual(start, -1, 'VISUALIZER_BAR_WIDTH marker');
  return source.slice(start);
}

function extractKeyframesBlocks(css) {
  const blocks = [];
  const regex = /@keyframes\s+([\w-]+)\s*\{/g;
  let match;
  while ((match = regex.exec(css)) !== null) {
    let depth = 1;
    let idx = regex.lastIndex;
    while (idx < css.length && depth > 0) {
      if (css[idx] === '{') depth += 1;
      else if (css[idx] === '}') depth -= 1;
      idx += 1;
    }
    blocks.push({ name: match[1], body: css.slice(regex.lastIndex, idx - 1) });
  }
  return blocks;
}

test('styles.css eliminates animated box-shadow keyframes and keeps pulse-dot compositor-only', () => {
  const keyframes = extractKeyframesBlocks(cssSource);
  assert.ok(keyframes.length > 0, 'expected keyframes in styles.css');
  for (const kf of keyframes) {
    assert.doesNotMatch(
      kf.body,
      /\bbox-shadow\s*:/,
      `@keyframes ${kf.name} must not animate paint-thrashing box-shadow`,
    );
  }

  assert.equal(
    keyframes.some((kf) => kf.name === 'record-glow'),
    false,
    'dead @keyframes record-glow should be removed',
  );

  const pulseDot = keyframes.find((kf) => kf.name === 'pulse-dot');
  assert.ok(pulseDot, 'expected @keyframes pulse-dot');
  assert.match(pulseDot.body, /\btransform\s*:\s*scale\(/);
  assert.match(pulseDot.body, /\bopacity\s*:/);

  assert.match(cssSource, /\.status-indicator\.recording::after\s*\{[\s\S]*?animation:\s*pulse-dot\b/);
  assert.match(cssSource, /\.status-indicator\.muted::after\s*\{[\s\S]*?animation:\s*none;/);
  assert.match(cssSource, /\.loading-screen\.hidden\s+\.loading-spinner\s*\{\s*animation:\s*none;\s*\}/);
});

test('styles.css avoids persistent idle will-change, fixed body::before, and hidden modal backdrop-filter layers', () => {
  // No layout-property will-change or idle persistent will-change
  assert.doesNotMatch(cssSource, /will-change\s*:\s*width\b/);
  assert.doesNotMatch(cssSource, /will-change\s*:\s*left\b/);
  assert.doesNotMatch(cssSource, /\.mic-preflight-meter-fill\s*\{[^}]*will-change\s*:/);

  // No full-viewport fixed body::before compositor layer
  assert.doesNotMatch(cssSource, /body::before\s*\{[^}]*position:\s*fixed;/);

  // No backdrop-filter blur on idle app chrome or hidden modals
  assert.doesNotMatch(cssSource, /\.icon-rail\s*\{[^}]*backdrop-filter\s*:\s*blur\(/);
  assert.doesNotMatch(cssSource, /\.top-bar\s*\{[^}]*backdrop-filter\s*:\s*blur\(/);

  // Backdrop blur is scoped strictly to visible modals and torn down when hidden
  assert.match(
    cssSource,
    /\.modal-overlay:not\(\.hidden\)\s*\{[\s\S]*?backdrop-filter:\s*blur\(4px\);/,
  );
  assert.match(
    cssSource,
    /\.modal-overlay\.hidden\s*\{[\s\S]*?display:\s*none;[\s\S]*?backdrop-filter:\s*none;/,
  );

  // Ensure no bare `.modal-overlay { ... backdrop-filter: blur(...) }` applies to hidden modals
  const bareModalBlocks = [...cssSource.matchAll(/(?:^|\n)\.modal-overlay\s*\{([^}]*)\}/g)];
  assert.ok(bareModalBlocks.length > 0, 'expected .modal-overlay rule');
  for (const [, block] of bareModalBlocks) {
    assert.doesNotMatch(block, /backdrop-filter\s*:\s*blur\(/);
  }

  // Restore modal close fade via allow-discrete + @starting-style without bringing back idle IOSurfaces (L2)
  assert.match(cssSource, /\.modal-overlay\s*\{[\s\S]*?allow-discrete/);
  assert.match(cssSource, /@starting-style\s*\{\s*\.modal-overlay:not\(\.hidden\)/);

  // Idle hidden toasts and tooltips hide visibility to avoid persistent idle layers
  assert.match(cssSource, /\.app-toast\s*\{[^}]*visibility:\s*hidden;/);
  assert.match(cssSource, /\.app-toast\.is-visible\s*\{[^}]*visibility:\s*visible;/);
  assert.match(cssSource, /\.activity-completion-toast\s*\{[^}]*visibility:\s*hidden;/);
  assert.match(cssSource, /\.rail-btn\s+\.rail-tooltip\s*\{[^}]*visibility:\s*hidden;/);
});

test('canvas-helpers computeCanvasBackingSize and releaseCanvasBackingStore enforce DPR cap and idle teardown', () => {
  const { computeCanvasBackingSize, releaseCanvasBackingStore } = canvasHelpers;
  assert.equal(typeof computeCanvasBackingSize, 'function');
  assert.equal(typeof releaseCanvasBackingStore, 'function');

  // Clamps DPR to maxDpr (default 2) and rejects hidden/subpixel/invalid dimensions
  assert.deepEqual(computeCanvasBackingSize(280, 30, 3), {
    cssWidth: 280,
    cssHeight: 30,
    dpr: 2,
    backingWidth: 560,
    backingHeight: 60,
  });
  assert.deepEqual(computeCanvasBackingSize(280, 30, 1.5), {
    cssWidth: 280,
    cssHeight: 30,
    dpr: 1.5,
    backingWidth: 420,
    backingHeight: 45,
  });
  assert.equal(computeCanvasBackingSize(0, 30, 2), null);
  assert.equal(computeCanvasBackingSize(280, 0, 2), null);
  assert.equal(computeCanvasBackingSize(0.3, 0.3, 2), null);
  assert.equal(computeCanvasBackingSize(Number.NaN, 30, 2), null);

  const fakeCanvas = { width: 560, height: 60 };
  assert.equal(releaseCanvasBackingStore(fakeCanvas), true);
  assert.equal(fakeCanvas.width, 0);
  assert.equal(fakeCanvas.height, 0);
  assert.equal(releaseCanvasBackingStore(fakeCanvas), false);
  assert.equal(releaseCanvasBackingStore(null), false);
});

test('AudioVisualizer defers 2D context allocation until visible start and releases backing stores on idle/stop', () => {
  const getContextCalls = { mic: 0, desktop: 0 };
  function makeCanvas(id) {
    const rect = { width: 280, height: 30 };
    const ctx = {
      setTransform() {},
      clearRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
      fill() {},
      save() {},
      restore() {},
      createLinearGradient() { return { addColorStop() {} }; },
    };
    return {
      width: 280,
      height: 30,
      parentElement: { tagName: 'DIV' },
      getBoundingClientRect: () => ({ ...rect }),
      getContext() {
        getContextCalls[id] += 1;
        return ctx;
      },
    };
  }

  const micCanvas = makeCanvas('mic');
  const desktopCanvas = makeCanvas('desktop');
  const container = { style: { display: 'none' } };
  const elements = {
    'record-tab': { classList: { contains: (c) => c === 'active' } },
    'audio-visualizer': container,
    'mic-waveform': micCanvas,
    'desktop-waveform': desktopCanvas,
    'mic-visualizer-track': { hidden: false },
    'desktop-visualizer-track': { hidden: false },
  };

  const context = {
    ...canvasHelpers,
    visualizerTraceHelpers,
    getCaptureModeSources,
    document: {
      hidden: false,
      documentElement: {},
      getElementById: (id) => elements[id] || null,
      addEventListener() {},
      removeEventListener() {},
    },
    window: {
      devicePixelRatio: 2,
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
    recordingState: 'idle',
    performance: { now: () => 1000 },
    getComputedStyle: () => ({ getPropertyValue: () => '184, 168, 201' }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    setTimeout: () => 1,
    clearTimeout() {},
    console: { warn() {}, log() {}, error() {} },
    addLog() {},
  };

  vm.createContext(context);
  vm.runInContext(`${extractAudioVisualizerSource(readRendererFile('audio-visualizer.js'))}\nthis.__AudioVisualizer = AudioVisualizer;`, context);

  // Constructing at app startup must NOT allocate 2D canvas contexts or keep initial 280x30 backing stores
  const vis = new context.__AudioVisualizer();
  assert.equal(getContextCalls.mic, 0, 'mic canvas getContext deferred while idle');
  assert.equal(getContextCalls.desktop, 0, 'desktop canvas getContext deferred while idle');
  assert.equal(micCanvas.width, 0, 'mic backing store collapsed while idle');
  assert.equal(micCanvas.height, 0);
  assert.equal(desktopCanvas.width, 0, 'desktop backing store collapsed while idle');
  assert.equal(desktopCanvas.height, 0);

  // Starting in mic-only mode allocates only mic canvas, never desktop
  vis.start('mic-only');
  assert.equal(getContextCalls.mic, 1);
  assert.equal(getContextCalls.desktop, 0);
  assert.equal(micCanvas.width, 560);
  assert.equal(micCanvas.height, 60);
  assert.equal(desktopCanvas.width, 0);
  assert.equal(desktopCanvas.height, 0);

  // Stopping releases backing store back to 0x0
  vis.stop();
  assert.equal(micCanvas.width, 0);
  assert.equal(micCanvas.height, 0);
  assert.equal(desktopCanvas.width, 0);
  assert.equal(desktopCanvas.height, 0);
});

test('loadMeetingHistory coalesces concurrent caller with an in-flight queue-event refresh and resets on mutation', async () => {
  const listRequests = [];
  const context = vm.createContext({
    window: {
      electronAPI: {
        listMeetings: () => new Promise((resolve, reject) => { listRequests.push({ resolve, reject }); }),
        scanRecordings: async () => ({ added: 0 }),
      },
    },
    document: { getElementById: () => null },
    console: { error() {}, warn() {} },
    meetings: [],
    meetingHistoryRequestEpoch: 0,
    meetingListChanges: 0,
    resolveLoadedList: require('../../src/renderer/meeting-helpers').resolveLoadedList,
    dropUnlistedChecks() {},
    inFlightQueueHistoryRefreshPromise: null,
    meetingSearchQueryNormalized: '',
    currentMeetingId: null,
    meetingList: {},
    addLog() {},
    setPlaceholder() {},
    renderMeetingList() {},
    renderActivityList() {},
  });

  vm.runInContext([
    extractTopLevelFunctionSource(appSource, 'clearInFlightQueueHistoryRefresh'),
    extractTopLevelFunctionSource(appSource, 'loadMeetingHistory'),
  ].join('\n'), context);

  // Queue completion fires background refresh, immediately followed by caller awaiting loadMeetingHistory()
  const pQueue = context.loadMeetingHistory({ fromQueueEvent: true });
  const pCaller = context.loadMeetingHistory();
  assert.equal(listRequests.length, 1, 'concurrent loadMeetingHistory joins in-flight queue refresh');

  listRequests[0].resolve([{ id: 'm1', transcriptionStatus: 'completed' }]);
  await Promise.all([pQueue, pCaller]);
  assert.equal(context.meetings.length, 1);
  assert.equal(context.inFlightQueueHistoryRefreshPromise, null, 'cleared after settle');

  // After settlement, a new call starts a fresh request
  const pAfter = context.loadMeetingHistory();
  assert.equal(listRequests.length, 2);
  listRequests[1].resolve([{ id: 'm1' }, { id: 'm2' }]);
  await pAfter;

  // Local mutation invalidates in-flight queue refresh so post-mutation refresh runs fresh
  const pQueue2 = context.loadMeetingHistory({ fromQueueEvent: true });
  assert.equal(listRequests.length, 3);
  context.clearInFlightQueueHistoryRefresh();
  const pPostMutation = context.loadMeetingHistory();
  assert.equal(listRequests.length, 4);
  listRequests[3].resolve([{ id: 'm2' }]);
  listRequests[2].resolve([{ id: 'm1' }, { id: 'm2' }]);
  await Promise.all([pQueue2, pPostMutation]);
  assert.deepEqual(context.meetings, [{ id: 'm2' }]);
});

test('prefetchReadyMeetingDetails + fetchMeetingDetailsCoalesced deduplicates getMeeting and respects invalidation', async () => {
  const getRequests = [];
  const context = vm.createContext({
    Date,
    Map,
    Promise,
    console: { warn() {} },
    window: {
      electronAPI: {
        getMeeting: (id) => new Promise((resolve, reject) => { getRequests.push({ id, resolve, reject }); }),
      },
    },
    meetings: [{ id: 'm1', title: 'Pending', transcriptionStatus: 'pending' }],
    inFlightMeetingDetailRequests: new Map(),
    prefetchedMeetingDetails: new Map(),
    meetingDetailGenerationById: new Map(),
    globalMeetingDetailGeneration: 0,
    prefetchExpiryTimer: null,
    PREFETCHED_MEETING_TTL_MS: 3000,
    PREFETCHED_MEETING_MAX_ENTRIES: 12,
    setTimeout,
    clearTimeout,
    findMeetingIndexById(id) {
      return this.meetings.findIndex((m) => String(m.id) === String(id));
    },
  });

  vm.runInContext([
    extractTopLevelFunctionSource(appSource, 'getMeetingDetailGeneration'),
    extractTopLevelFunctionSource(appSource, 'bumpMeetingDetailGeneration'),
    extractTopLevelFunctionSource(appSource, 'clearPrefetchExpiryTimer'),
    extractTopLevelFunctionSource(appSource, 'prunePrefetchedMeetingDetails'),
    extractTopLevelFunctionSource(appSource, 'schedulePrefetchExpirySweep'),
    extractTopLevelFunctionSource(appSource, 'storePrefetchedMeeting'),
    extractTopLevelFunctionSource(appSource, 'invalidateMeetingDetailCache'),
    extractTopLevelFunctionSource(appSource, 'getFreshPrefetchedMeeting'),
    extractTopLevelFunctionSource(appSource, 'fetchMeetingDetailsCoalesced'),
    extractTopLevelFunctionSource(appSource, 'prefetchReadyMeetingDetails'),
  ].join('\n'), context);

  // 1. Prefetch starts at queue_ready; selectMeeting joins the SAME in-flight getMeeting
  context.prefetchReadyMeetingDetails('m1');
  assert.equal(getRequests.length, 1);
  const pSelect = context.fetchMeetingDetailsCoalesced('m1', { consumePrefetch: true });
  assert.equal(getRequests.length, 1, 'selectMeeting reuses in-flight prefetch without spawning a second getMeeting');

  const completed = { id: 'm1', title: 'Done', transcriptionStatus: 'completed', transcript: 'Hello' };
  getRequests[0].resolve(completed);
  const resolved = await pSelect;
  assert.deepEqual(resolved, completed);
  // Consumed once -> cache is now empty, so a later select fetches fresh
  assert.equal(context.getFreshPrefetchedMeeting('m1'), null);

  // 2. Completed prefetch is served synchronously without a second IPC when selectMeeting runs later
  context.prefetchReadyMeetingDetails('m1');
  assert.equal(getRequests.length, 2);
  getRequests[1].resolve(completed);
  await new Promise((r) => setImmediate(r));
  const cached = await context.fetchMeetingDetailsCoalesced('m1', { consumePrefetch: true });
  assert.deepEqual(cached, completed);
  assert.equal(getRequests.length, 2, 'cached prefetch served with 0 extra getMeeting IPC');

  // 3. M4: Invalidation + deletion while prefetch is in flight NEVER resurrects deleted recording
  // and NEVER mutates the authoritative `meetings` list!
  context.meetings = [];
  context.prefetchReadyMeetingDetails('m_deleted');
  assert.equal(getRequests.length, 3);
  context.invalidateMeetingDetailCache('m_deleted');
  getRequests[2].resolve({ id: 'm_deleted', title: 'Zombie' });
  await new Promise((r) => setImmediate(r));
  assert.equal(context.getFreshPrefetchedMeeting('m_deleted'), null);
  assert.equal(context.meetings.length, 0, 'prefetch must never resurrect deleted recordings into meetings[]');

  // 4. M5: prefetchedMeetingDetails is strictly bounded to PREFETCHED_MEETING_MAX_ENTRIES (12)
  for (let i = 0; i < 20; i += 1) {
    context.prefetchReadyMeetingDetails(`cap_${i}`);
    getRequests[getRequests.length - 1].resolve({ id: `cap_${i}`, title: `Cap ${i}` });
  }
  await new Promise((r) => setImmediate(r));
  assert.ok(context.prefetchedMeetingDetails.size <= 12, 'prefetch cache must stay bounded');
  context.invalidateMeetingDetailCache(null);
  assert.equal(context.prefetchedMeetingDetails.size, 0);

  // 5. L1: Failed IPC rejection does not trigger unhandledRejection from .finally()
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.once('unhandledRejection', onUnhandled);
  try {
    const failing = context.fetchMeetingDetailsCoalesced('m_fail', { storePrefetch: true });
    getRequests[getRequests.length - 1].reject(new Error('ipc boom'));
    await assert.rejects(failing, /ipc boom/);
    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled, null, 'fetchMeetingDetailsCoalesced must not leak an unhandled rejection');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('L6: __resetCustomAudioPlayer resets lastFormattedCurrent and lastAriaValueNow', () => {
  const resetMatch = appSource.match(/window\.__resetCustomAudioPlayer\s*=\s*\(\)\s*=>\s*\{([\s\S]*?)\n\s*\};/);
  assert.ok(resetMatch, 'expected window.__resetCustomAudioPlayer');
  assert.match(resetMatch[1], /lastFormattedCurrent\s*=\s*'0:00'/);
  assert.match(resetMatch[1], /lastAriaValueNow\s*=\s*'0'/);
});

test('renderHistoryTranscriptMarkdown and renderMeetingList batch DOM insertions via DocumentFragment', () => {
  const renderTranscriptSrc = extractTopLevelFunctionSource(appSource, 'renderHistoryTranscriptMarkdown');
  const renderListSrc = extractTopLevelFunctionSource(appSource, 'renderMeetingList');
  assert.match(renderTranscriptSrc, /document\.createDocumentFragment\(\)/);
  assert.match(renderListSrc, /document\.createDocumentFragment\(\)/);
});
