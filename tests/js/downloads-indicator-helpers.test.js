'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { ROOT, readUtf8 } = require('./source-scan-helpers');
const downloadsHelpers = require('../../src/renderer/downloads-indicator-helpers');
const {
  FAILURE_AUTO_CLEAR_MS,
  createDownloadsIndicatorState,
  applyAiAddonProgress,
  applyParakeetSetupProgress,
  markDownloadCancelling,
  markDownloadFailed,
  clearDownloadEntry,
  upsertCustomDownloadEntry,
  removeCustomDownloadEntry,
  hydrateActiveDownloadsSnapshot,
  pruneExpiredErrorEntries,
  buildDownloadsIndicatorView,
} = downloadsHelpers;

test('initial state builds a hidden empty indicator view', () => {
  const state = createDownloadsIndicatorState();
  const view = buildDownloadsIndicatorView(state);

  assert.equal(view.visible, false);
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 0);
  assert.equal(view.totalCount, 0);
  assert.equal(view.overallPercent, null);
  assert.equal(view.indeterminate, false);
  assert.deepEqual(view.items, []);
  assert.ok(Number.isFinite(FAILURE_AUTO_CLEAR_MS) && FAILURE_AUTO_CLEAR_MS > 0);
});

test('Parakeet setup lifecycle tracks indeterminate phases, determinate transfer stats, completion, cancellation, and error', () => {
  let state = createDownloadsIndicatorState();

  // Checking device is active and indeterminate
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-1',
    operation: 'install',
    phase: 'checking-device',
    downloadedBytes: 0,
    totalBytes: 0,
  }, { now: 1000 });
  let view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, true);
  assert.equal(view.activeCount, 1);
  assert.equal(view.overallPercent, null);
  assert.equal(view.indeterminate, true);
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].id, 'parakeet');
  assert.equal(view.items[0].operationId, 'op-1');
  assert.equal(view.items[0].label, 'Parakeet v3');
  assert.equal(view.items[0].settingsTarget, 'transcription');
  assert.equal(view.items[0].canCancel, true);
  assert.equal(view.items[0].indeterminate, true);

  // Downloading with bytes, speed, and ETA is determinate
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-1',
    operation: 'install',
    phase: 'downloading',
    downloadedBytes: 250 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
    speedBytesPerSec: 10 * 1024 * 1024,
    etaSeconds: 25,
  }, { now: 2000 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.overallPercent, 50);
  assert.equal(view.indeterminate, false);
  assert.equal(view.items[0].percent, 50);
  assert.equal(view.items[0].percentLabel, '50%');
  assert.match(view.items[0].detailText, /250 MB \/ 500 MB/);
  assert.match(view.items[0].detailText, /10\.0 MB\/s/);
  assert.match(view.items[0].detailText, /25s left/);

  // Verifying/validating stays indeterminate even when downloadedBytes === totalBytes
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-1',
    operation: 'install',
    phase: 'verifying',
    downloadedBytes: 500 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
  }, { now: 3000 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.items[0].percent, null);
  assert.equal(view.items[0].indeterminate, true);
  assert.equal(view.overallPercent, null);
  assert.equal(view.indeterminate, true);
  assert.match(view.items[0].detailText, /Verifying/i);

  // Marking cancelling disables Cancel and ignores subsequent active ticks for the same operationId
  state = markDownloadCancelling(state, 'parakeet', { now: 3500 });
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-1',
    operation: 'install',
    phase: 'validating',
    downloadedBytes: 500 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
  }, { now: 3600 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.items[0].isCancelling, true);
  assert.equal(view.items[0].canCancel, false);
  assert.match(view.items[0].detailText, /Cancelling/i);

  // Cancelled removes entry cleanly so count never sticks > 0
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-1',
    phase: 'cancelled',
    code: 'AI_ADDON_SETUP_CANCELLED',
    message: 'Parakeet setup was canceled.',
  }, { now: 4000 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, false);
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 0);

  // Repair error surfaces failure state with settings target and no silent retry
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-2',
    operation: 'repair',
    phase: 'error',
    message: 'Checksum verification failed.',
  }, { now: 5000 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, true);
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 1);
  assert.equal(view.hasErrors, true);
  assert.equal(view.items[0].isError, true);
  assert.equal(view.items[0].canCancel, false);
  assert.equal(view.items[0].label, 'Parakeet v3 (Repair)');
  assert.equal(view.items[0].detailText, 'Checksum verification failed.');

  // Completed removes entry
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-3',
    phase: 'downloading',
    downloadedBytes: 100,
    totalBytes: 200,
  }, { now: 6000 });
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-3',
    phase: 'completed',
    status: 'ready',
  }, { now: 7000 });
  assert.equal(buildDownloadsIndicatorView(state).visible, false);
});

test('AI add-on progress handles diarization and summary phases, repair cancel with status ready, and repair error with status ready', () => {
  let state = createDownloadsIndicatorState();

  state = applyAiAddonProgress(state, {
    feature: 'diarization',
    phase: 'downloading',
    percent: 40,
    downloadedBytes: 40 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    speedBytesPerSec: 5 * 1024 * 1024,
    etaSeconds: 12,
    message: 'Downloading Speakrs model…',
  }, { now: 1000 });

  state = applyAiAddonProgress(state, {
    feature: 'summary',
    modelId: 'gemma-4-12b',
    phase: 'downloading-runtime',
    percent: 20,
    downloadedBytes: 100 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
    message: 'Downloading llama.cpp runtime…',
  }, {
    now: 1100,
    resolveModelLabel: (modelId) => (modelId === 'gemma-4-12b' ? 'Gemma 4 12B' : ''),
  });

  let view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, true);
  assert.equal(view.activeCount, 2);
  assert.equal(view.pillLabel, '2 downloads');
  // Byte-weighted: (40 + 100) / (100 + 500) = 140 / 600 = 23%
  assert.equal(view.overallPercent, 23);
  assert.equal(view.items[0].label, 'Speaker Identification');
  assert.equal(view.items[0].settingsTarget, 'diarization');
  assert.equal(view.items[1].label, 'Summaries & Chat (Gemma 4 12B)');
  assert.equal(view.items[1].settingsTarget, 'summary');
  assert.equal(view.items[1].modelId, 'gemma-4-12b');

  // Repair cancellation can emit phase: 'cancelled' alongside status: 'ready' (keeping legacy install)
  state = applyAiAddonProgress(state, {
    feature: 'summary',
    modelId: 'gemma-4-12b',
    phase: 'cancelled',
    status: 'ready',
    percent: 0,
    message: 'Repair canceled.',
  }, { now: 1200 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.activeCount, 1);
  assert.equal(view.errorCount, 0);
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].id, 'diarization');

  // Repair failure can emit phase: 'error' alongside status: 'ready' (keeping legacy install)
  state = applyAiAddonProgress(state, {
    feature: 'summary',
    modelId: 'gemma-4-12b',
    phase: 'error',
    status: 'ready',
    message: 'Could not verify downloaded runtime archive.',
  }, {
    now: 1300,
    resolveModelLabel: (modelId) => (modelId === 'gemma-4-12b' ? 'Gemma 4 12B' : ''),
  });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.activeCount, 1);
  assert.equal(view.errorCount, 1);
  assert.equal(view.items[0].id, 'diarization');
  assert.equal(view.items[1].id, 'summary');
  assert.equal(view.items[1].isError, true);
  assert.equal(view.items[1].detailText, 'Could not verify downloaded runtime archive.');

  // Diarization finishes cleanly
  state = applyAiAddonProgress(state, {
    feature: 'diarization',
    phase: 'ready',
    status: 'ready',
    percent: 100,
    message: 'Ready',
  }, { now: 1400 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 1);
  assert.equal(view.visible, true);
  assert.equal(view.pillLabel, 'Download failed');

  // Dismissing the error clears the indicator completely
  state = clearDownloadEntry(state, 'summary');
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, false);
  assert.equal(view.totalCount, 0);
});

test('error auto-clear prunes only expired errors while preserving active and recent entries', () => {
  let state = createDownloadsIndicatorState();
  state = markDownloadFailed(state, 'diarization', {
    source: 'diarization',
    label: 'Speaker Identification',
    settingsTarget: 'diarization',
    message: 'Network timeout.',
    now: 1000,
  });
  state = markDownloadFailed(state, 'parakeet', {
    source: 'parakeet',
    label: 'Parakeet v3',
    settingsTarget: 'transcription',
    message: 'Disk full.',
    now: 9000,
  });
  state = applyAiAddonProgress(state, {
    feature: 'summary',
    phase: 'downloading',
    percent: 10,
    message: 'Downloading…',
  }, { now: 1000 });

  const pruned = pruneExpiredErrorEntries(state, { now: 12000, maxAgeMs: 10000 });
  const ids = buildDownloadsIndicatorView(pruned).items.map((item) => item.id);
  assert.deepEqual(ids, ['summary', 'parakeet']);
  // Original state was not mutated
  assert.equal(buildDownloadsIndicatorView(state).items.length, 3);
});

test('hydrateActiveDownloadsSnapshot restores in-flight Parakeet operationId and AI add-ons across reload and reconciles stale entries', () => {
  let state = createDownloadsIndicatorState();
  // Suppose a stale active entry existed before reconciliation
  state = applyAiAddonProgress(state, {
    feature: 'diarization',
    phase: 'downloading',
    percent: 15,
    message: 'Downloading…',
  }, { now: 100 });

  state = hydrateActiveDownloadsSnapshot(state, {
    items: [
      {
        id: 'parakeet',
        source: 'parakeet',
        operationId: 'reload-op-42',
        operation: 'install',
        phase: 'downloading',
        status: 'active',
        downloadedBytes: 300 * 1024 * 1024,
        totalBytes: 600 * 1024 * 1024,
        speedBytesPerSec: 15 * 1024 * 1024,
        etaSeconds: 20,
        cancellable: true,
        startedAt: 500,
      },
      {
        id: 'summary',
        source: 'summary',
        feature: 'summary',
        modelId: 'qwen3.5-9b-q4-k-m',
        phase: 'extracting-runtime',
        status: 'cancelling',
        cancellable: false,
        message: 'Cancelling…',
        startedAt: 600,
      },
    ],
  }, {
    now: 1000,
    resolveModelLabel: (modelId) => (modelId === 'qwen3.5-9b-q4-k-m' ? 'Qwen3.5 9B' : ''),
  });

  const view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, true);
  assert.equal(view.activeCount, 2);
  assert.equal(view.items.find((i) => i.id === 'diarization'), undefined);

  const parakeet = view.items.find((i) => i.id === 'parakeet');
  assert.ok(parakeet);
  assert.equal(parakeet.operationId, 'reload-op-42');
  assert.equal(parakeet.canCancel, true);
  assert.equal(parakeet.percent, 50);

  const summary = view.items.find((i) => i.id === 'summary');
  assert.ok(summary);
  assert.equal(summary.label, 'Summaries & Chat (Qwen3.5 9B)');
  assert.equal(summary.isCancelling, true);
  assert.equal(summary.canCancel, false);
});

test('extensible custom download entries support Task E migration progress cleanly', () => {
  let state = createDownloadsIndicatorState();
  state = upsertCustomDownloadEntry(state, {
    id: 'migration:cuda13',
    source: 'migration',
    label: 'CUDA 13 Runtime Migration',
    phase: 'downloading',
    status: 'active',
    percent: 65,
    message: 'Upgrading Parakeet GPU runtime (step 1 of 2)…',
    cancellable: true,
    settingsTarget: 'ai-addons',
  }, { now: 1000 });

  let view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, true);
  assert.equal(view.activeCount, 1);
  assert.equal(view.overallPercent, 65);
  assert.equal(view.items[0].source, 'migration');
  assert.equal(view.items[0].canCancel, true);
  assert.equal(view.items[0].detailText, 'Upgrading Parakeet GPU runtime (step 1 of 2)…');

  // Terminal status removes custom entry
  state = upsertCustomDownloadEntry(state, {
    id: 'migration:cuda13',
    source: 'migration',
    status: 'completed',
  }, { now: 2000 });
  assert.equal(buildDownloadsIndicatorView(state).visible, false);

  // removeCustomDownloadEntry also removes cleanly
  state = upsertCustomDownloadEntry(state, {
    id: 'migration:cuda13',
    source: 'migration',
    label: 'CUDA 13 Runtime Migration',
    status: 'active',
  }, { now: 3000 });
  state = removeCustomDownloadEntry(state, 'migration:cuda13');
  assert.equal(buildDownloadsIndicatorView(state).visible, false);
});

test('ignores malformed or unknown progress inputs without throwing', () => {
  const initial = createDownloadsIndicatorState();
  assert.deepEqual(applyAiAddonProgress(initial, null), initial);
  assert.deepEqual(applyAiAddonProgress(initial, { feature: 'unknown', phase: 'downloading' }), initial);
  assert.deepEqual(applyParakeetSetupProgress(initial, null), initial);
  assert.deepEqual(applyParakeetSetupProgress(initial, { phase: 'unknown-phase' }), initial);
  assert.deepEqual(hydrateActiveDownloadsSnapshot(initial, null), initial);
});

test('index.html and styles.css wire top-bar downloads indicator with accessible semantics and reduced-motion support', () => {
  const html = readUtf8(path.join(ROOT, 'src/renderer/index.html'));
  const css = readUtf8(path.join(ROOT, 'src/renderer/styles.css'));

  assert.match(html, /<script src="downloads-indicator-helpers\.js" defer><\/script>/);
  assert.ok(
    html.indexOf('downloads-indicator-helpers.js') < html.indexOf('src="app.js"'),
    'downloads-indicator-helpers.js must load before app.js',
  );
  assert.match(html, /id="downloads-indicator"/);
  assert.match(html, /id="downloads-indicator-trigger"[\s\S]*?aria-expanded="false"[\s\S]*?aria-controls="downloads-indicator-popover"[\s\S]*?aria-haspopup="dialog"/);
  assert.match(html, /id="downloads-indicator-popover"[\s\S]*?role="dialog"/);
  assert.match(html, /id="downloads-indicator-label"[^>]*aria-live="polite"/);
  assert.match(html, /id="downloads-popover-summary"[^>]*aria-live="polite"/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.downloads-indicator-bar-fill\.is-indeterminate/);
});

test('renderer wiring subscribes Parakeet progress once, hydrates after reload, cancels with operationId, and handles Escape focus restore without listener leaks', async () => {
  const appSource = readUtf8(path.join(ROOT, 'src/renderer/app.js')).replace(/\r\n/g, '\n');

  function extractBalanced(marker) {
    const start = appSource.indexOf(marker);
    assert.notEqual(start, -1, `missing ${marker}`);
    const open = appSource.indexOf('{', appSource.indexOf(') {', start));
    let depth = 0;
    for (let i = open; i < appSource.length; i += 1) {
      if (appSource[i] === '{') depth += 1;
      if (appSource[i] === '}') {
        depth -= 1;
        if (depth === 0) return appSource.slice(start, i + 1);
      }
    }
    assert.fail(`unbalanced ${marker}`);
    return '';
  }

  function makeEl(tag, id = '') {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      hidden: false,
      disabled: false,
      textContent: '',
      title: '',
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      focusCount: 0,
      get childNodes() { return this.children; },
      get className() { return [...classes].join(' '); },
      set className(value) {
        classes.clear();
        for (const token of String(value || '').split(/\s+/).filter(Boolean)) classes.add(token);
      },
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        remove(...names) { names.forEach((n) => classes.delete(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, force) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
        },
      },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      appendChild(child) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx !== -1) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      replaceChildren(...items) {
        for (const c of [...this.children]) c.parentNode = null;
        this.children = [];
        for (const item of items) this.appendChild(item);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      },
      dispatch(type, event = {}) {
        const evt = { target: this, preventDefault() {}, ...event };
        for (const fn of listeners.get(type) || []) fn(evt);
      },
      listenerCount(type) {
        return (listeners.get(type) || []).length;
      },
      contains(node) {
        let cur = node;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      closest(selector) {
        let cur = this;
        while (cur) {
          if (selector === '[hidden]' && cur.hidden) return cur;
          if (selector === '[data-download-action]' && cur.dataset.downloadAction) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(selector) {
        const walk = (node) => {
          for (const child of node.children) {
            if (selector === 'button:not([disabled])' && child.tagName === 'BUTTON' && !child.disabled) return child;
            if (selector.startsWith('.') && child.classList.contains(selector.slice(1))) return child;
            if (selector === '[data-download-action="settings"]' && child.dataset.downloadAction === 'settings') return child;
            if (selector === '.downloads-item-actions > button:last-child'
              && node.classList.contains('downloads-item-actions')
              && child === node.children[node.children.length - 1]) return child;
            const nested = walk(child);
            if (nested) return nested;
          }
          return null;
        };
        return walk(this);
      },
      focus() {
        this.focusCount += 1;
      },
    };
    return el;
  }

  const container = makeEl('div', 'downloads-indicator');
  container.hidden = true;
  const trigger = makeEl('button', 'downloads-indicator-trigger');
  const labelEl = makeEl('span', 'downloads-indicator-label');
  const barEl = makeEl('span', 'downloads-indicator-bar');
  const barFillEl = makeEl('span', 'downloads-indicator-bar-fill');
  const countEl = makeEl('span', 'downloads-indicator-count');
  const popover = makeEl('div', 'downloads-indicator-popover');
  popover.hidden = true;
  const summaryEl = makeEl('span', 'downloads-popover-summary');
  const closeBtn = makeEl('button', 'downloads-popover-close');
  const listEl = makeEl('div', 'downloads-popover-list');
  const footerSettingsBtn = makeEl('button', 'downloads-popover-settings-btn');
  container.appendChild(trigger);
  container.appendChild(popover);
  popover.appendChild(closeBtn);
  popover.appendChild(listEl);
  popover.appendChild(footerSettingsBtn);

  const byId = new Map([
    ['downloads-indicator', container],
    ['downloads-indicator-trigger', trigger],
    ['downloads-indicator-label', labelEl],
    ['downloads-indicator-bar', barEl],
    ['downloads-indicator-bar-fill', barFillEl],
    ['downloads-indicator-count', countEl],
    ['downloads-indicator-popover', popover],
    ['downloads-popover-summary', summaryEl],
    ['downloads-popover-close', closeBtn],
    ['downloads-popover-list', listEl],
    ['downloads-popover-settings-btn', footerSettingsBtn],
  ]);

  const docListeners = new Map();
  let parakeetListenerSubscriptions = 0;
  let parakeetProgressCallback = null;
  const cancelCalls = [];

  const context = {
    ...downloadsHelpers,
    applyDownloadsIndicatorAiAddonProgress: downloadsHelpers.applyAiAddonProgress,
    applyDownloadsIndicatorParakeetProgress: downloadsHelpers.applyParakeetSetupProgress,
    buildSetupCancellationOptions: (operationId) => ({ engine: 'parakeet', operationId }),
    parakeetSetupProgressListenerBound: false,
    transcriptionEngineSettingsListenersBound: false,
    downloadsIndicatorBound: false,
    downloadsIndicatorState: downloadsHelpers.createDownloadsIndicatorState(),
    downloadsIndicatorPopoverOpen: false,
    downloadsIndicatorErrorTimers: new Map(),
    downloadsIndicatorCustomCancelHandlers: new Map(),
    parakeetEngineSettingsBusy: false,
    parakeetEngineOperation: null,
    parakeetSetupOperationId: null,
    parakeetSetupProgress: null,
    parakeetSetupCancelRequested: false,
    aiAddonStatusSnapshot: null,
    initSettingsTab: {},
    renderTranscriptionEngineSettings() {},
    refreshTranscriptionEngineStatus: async () => {},
    activateTab() {},
    openSettingsAtAiAddons() {},
    openSettingsAtDiarizationAddon() {},
    getPreferredScrollBehavior: () => 'auto',
    addLog() {},
    registerCleanup() {},
    setTimeout,
    clearTimeout,
    console,
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeEl(tag),
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      removeEventListener() {},
    },
    window: {
      electronAPI: {
        onTranscriptionEngineSetupProgress(cb) {
          parakeetListenerSubscriptions += 1;
          parakeetProgressCallback = cb;
          return () => {};
        },
        getActiveDownloadsState: async () => ({
          items: [{
            id: 'parakeet',
            source: 'parakeet',
            operationId: 'reloaded-op-99',
            operation: 'install',
            phase: 'downloading',
            status: 'active',
            downloadedBytes: 250 * 1024 * 1024,
            totalBytes: 500 * 1024 * 1024,
            cancellable: true,
            startedAt: 1000,
          }],
        }),
        cancelTranscriptionEngineSetup: async (opts) => {
          cancelCalls.push(opts);
          return { ok: true };
        },
      },
    },
  };

  vm.createContext(context);
  vm.runInContext([
    extractBalanced('function handleParakeetSetupProgress('),
    extractBalanced('function ensureParakeetSetupProgressListener() {'),
    extractBalanced('function setupTranscriptionEngineSettings() {'),
    extractBalanced('function resolveDownloadsIndicatorModelLabel('),
    extractBalanced('function clearDownloadsIndicatorErrorTimer('),
    extractBalanced('function syncDownloadsIndicatorErrorTimers() {'),
    extractBalanced('function setDownloadsIndicatorState('),
    extractBalanced('function handleDownloadsIndicatorAiAddonProgress('),
    extractBalanced('function handleDownloadsIndicatorParakeetProgress('),
    extractBalanced('function clearDownloadsIndicatorEntry('),
    extractBalanced('function ensureDownloadsIndicatorError('),
    extractBalanced('function upsertGlobalDownloadEntry('),
    extractBalanced('function removeGlobalDownloadEntry('),
    extractBalanced('function navigateToDownloadSettings('),
    extractBalanced('async function cancelDownloadFromIndicator('),
    extractBalanced('function openDownloadsPopover() {'),
    extractBalanced('function closeDownloadsPopover('),
    extractBalanced('function createDownloadsItemNode('),
    extractBalanced('function updateDownloadsItemNode('),
    extractBalanced('function renderDownloadsIndicator() {'),
    extractBalanced('async function hydrateActiveDownloadsIndicator() {'),
    extractBalanced('function setupDownloadsIndicator() {'),
  ].join('\n'), context);

  context.setupDownloadsIndicator();
  context.setupTranscriptionEngineSettings();
  await new Promise(setImmediate);

  // Parakeet progress listener subscribed exactly once even after Settings opens
  assert.equal(parakeetListenerSubscriptions, 1);

  // Reload hydration populated the top-bar pill and popover row
  assert.equal(container.hidden, false);
  assert.equal(labelEl.textContent, '1 download');
  assert.equal(countEl.textContent, '1');
  assert.equal(listEl.children.length, 1);
  const initialRow = listEl.children[0];

  // Progress update reuses the exact row node and attaches zero per-row click listeners
  parakeetProgressCallback({
    operationId: 'reloaded-op-99',
    phase: 'downloading',
    downloadedBytes: 300 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
  });
  assert.equal(listEl.children[0], initialRow);
  assert.equal(initialRow.listenerCount('click'), 0);

  // Open popover, press Escape -> closes and restores focus to trigger
  trigger.dispatch('click');
  assert.equal(popover.hidden, false);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  for (const fn of docListeners.get('keydown') || []) {
    fn({ key: 'Escape', preventDefault() {} });
  }
  assert.equal(popover.hidden, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.focusCount, 1);

  // Reopen and click Cancel via delegated list listener -> passes reloaded operationId
  trigger.dispatch('click');
  const cancelBtn = initialRow.querySelector('.downloads-item-actions > button:last-child');
  assert.equal(cancelBtn.dataset.downloadAction, 'cancel');
  assert.equal(cancelBtn.dataset.downloadId, 'parakeet');
  listEl.dispatch('click', { target: cancelBtn });
  await new Promise(setImmediate);
  assert.deepEqual(cancelCalls, [{ engine: 'parakeet', operationId: 'reloaded-op-99' }]);
});
