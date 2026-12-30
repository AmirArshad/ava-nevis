'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { ROOT, readUtf8 } = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');
const engineHelpers = require('../../src/renderer/transcription-engine-helpers');
const retryHelpers = require('../../src/renderer/transcription-retry-helpers');
const {
  isMeetingTranscriptionRetryable,
} = require('../../src/renderer/summary-ui-helpers');

const appSource = readAppSource();

function extractBalancedSource(source, startMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, startMarker);
  const signatureEnd = source.indexOf(') {', start);
  assert.notEqual(signatureEnd, -1, startMarker);
  const open = signatureEnd + 2;
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  assert.fail(`unbalanced braces after ${startMarker}`);
  return '';
}

function renderSettingsSource() {
  return [
    'function getUntrackedParakeetSetup() {',
    'function getParakeetSetupActivity() {',
    'function renderTranscriptionEngineSettings() {',
  ].map((marker) => extractBalancedSource(appSource, marker)).join('\n');
}

function createClassList(initial = []) {
  const values = new Set(initial);
  return {
    add(value) { values.add(value); },
    remove(value) { values.delete(value); },
    contains(value) { return values.has(value); },
    toggle(value, force) {
      if (force === undefined) {
        if (values.has(value)) values.delete(value);
        else values.add(value);
      } else if (force) {
        values.add(value);
      } else {
        values.delete(value);
      }
      return values.has(value);
    },
  };
}

function createNode({ hidden = false, value = '' } = {}) {
  return {
    hidden,
    value,
    textContent: '',
    disabled: false,
    style: {},
    attributes: {},
    classList: createClassList(),
    setAttribute(name, nextValue) { this.attributes[name] = String(nextValue); },
    removeAttribute(name) { delete this.attributes[name]; },
    focus() {},
  };
}


function createSelect() {
  const node = createNode();
  node.options = [];
  node.dataset = {};
  node.replaceChildren = (...children) => { node.options = children.flatMap(c => c.children.length ? c.children : [c]); };
  Object.defineProperty(node, 'value', {
    get() { return node._value ?? ''; },
    set(next) { node._value = String(next); },
  });
  return node;
}

test('startup loads the language preference once, migrating a language that no engine has to Auto-detect (H-2)', () => {
  let saved = { schemaVersion: 1, activeEngine: 'parakeet', whisper: { language: 'xx', modelSize: 'medium' } };
  const writes = [];
  const logs = [];
  const recordSelect = createSelect();
  const settingsSelect = createSelect();
  const context = {
    window: {
      recordingLanguageHelpers: require('../../src/renderer/recording-language-helpers'),
      languageChoiceHelpers: require('../../src/renderer/language-choice-helpers'),
      languageModelHelpers: require('../../src/renderer/language-model-helpers'),
    },
    ENGINE_PARAKEET: 'parakeet',
    ENGINE_QWEN3_ASR: 'qwen3-asr',
    ENGINE_TINYASR: 'tinyasr',
    cachedDistributionMode: null,
    qwenEngineStatus: null,
    getChoiceContext: retryHelpers.getChoiceContext,
    getRecordLanguage: () => context.transcriptionEnginePreferences.transcriptionLanguage,
    resolveTranscriptionModel: require('../../src/renderer/language-choice-helpers').resolveTranscriptionModel,
    loadSettings: () => saved,
    saveTranscriptionEnginePreferences: (next) => { writes.push(next); saved = { ...saved, ...next }; },
    normalizeTranscriptionEnginePreferences: engineHelpers.normalizeTranscriptionEnginePreferences,
    updateTranscriptionEnginePreferences: engineHelpers.updateTranscriptionEnginePreferences,
    isSupportedTranscriptionLanguage: engineHelpers.isSupportedTranscriptionLanguage,
    getTranscriptionLanguageLabel: engineHelpers.getTranscriptionLanguageLabel,
    transcriptionEnginePreferences: null,
    languageSelect: recordSelect,
    renderTranscriptionEngineSettings() {},
    addLog: (message, level) => logs.push({ message, level }),
    document: {
      getElementById: (id) => (id === 'settings-default-language' ? settingsSelect : null),
      createElement: () => ({ value: '', textContent: '', children: [], appendChild(child) { this.children.push(child); } }),
    },
  };
  vm.createContext(context);
  vm.runInContext([
    extractBalancedSource(appSource, 'function fillLanguageGroups('),
    extractBalancedSource(appSource, 'function getLanguagePreferences() {'),
    extractBalancedSource(appSource, 'function getLanguageContext() {'),
    extractBalancedSource(appSource, 'function getTranscriptionModel('),
    extractBalancedSource(appSource, 'function describeLanguageModel('),
    extractBalancedSource(appSource, 'function populateTranscriptionLanguageSelect('),
    extractBalancedSource(appSource, 'function syncTranscriptionLanguageControls() {'),
    extractBalancedSource(appSource, 'function persistTranscriptionEnginePreferences('),
    extractBalancedSource(appSource, 'function loadTranscriptionPreferences() {'),
  ].join('\n'), context);

  context.loadTranscriptionPreferences();
  assert.equal(writes.length, 1);
  assert.equal(saved.transcriptionLanguage, 'auto');
  assert.deepEqual(saved.whisper, { language: 'xx', modelSize: 'medium' });
  assert.equal(recordSelect.value, 'auto');
  assert.equal(settingsSelect.value, 'auto');
  assert.equal(recordSelect.options.length, 72);
  assert.equal(settingsSelect.options.length, 72);
  assert.equal(logs.length, 1);
  assert.match(logs[0].message, /^AvaNevis can’t transcribe XX\. Recording language was set to Auto-detect\.$/);

  // Restart: nothing to migrate, nothing written, no notice.
  context.loadTranscriptionPreferences();
  assert.equal(writes.length, 1);
  assert.equal(logs.length, 1);

  // Choosing a language in one picker updates both and the saved default.
  context.persistTranscriptionEnginePreferences({ transcriptionLanguage: 'sv' });
  assert.equal(saved.transcriptionLanguage, 'sv');
  assert.equal(recordSelect.value, 'sv');
  assert.equal(settingsSelect.value, 'sv');
  assert.deepEqual(
    engineHelpers.snapshotTranscriptionSelection(context.transcriptionEnginePreferences),
    { engine: 'parakeet', language: 'sv' },
  );
});

test('renderTranscriptionEngineSettings shows engine status, adapter and storage (H-2)', () => {
  const ids = [
    'parakeet-engine-row', 'parakeet-status-badge', 'parakeet-status-text', 'parakeet-active-warning',
    'parakeet-runs-on', 'parakeet-storage-used', 'parakeet-setup-btn', 'parakeet-repair-btn',
    'parakeet-validate-btn', 'parakeet-remove-btn', 'parakeet-recheck-btn', 'parakeet-cancel-btn',
  ];
  const scenarios = [
    {
      status: { status: 'ready', device: 'cpu', storageBytes: 100, bundledRuntime: true },
      badge: 'Ready', runsOn: 'CPU (int8)', storage: '100 B on this device', warning: true,
      visible: ['parakeet-validate-btn', 'parakeet-repair-btn', 'parakeet-remove-btn'],
    },
    {
      status: { status: 'not-installed', device: 'cuda', storageBytes: 0 },
      badge: 'Not set up', runsOn: 'NVIDIA GPU (CUDA, fp32)', storage: 'Nothing downloaded yet', warning: false,
      visible: ['parakeet-setup-btn'], setupLabel: 'Download model and runtime',
    },
    {
      status: { status: 'not-installed', device: 'cpu', storageBytes: 0, bundledRuntime: true },
      badge: 'Not set up', runsOn: 'CPU (int8)', storage: 'Nothing downloaded yet', warning: false,
      visible: ['parakeet-setup-btn'], setupLabel: 'Download model',
    },
    {
      status: { status: 'device-unavailable', device: 'cuda', installed: true, storageBytes: 7 },
      badge: 'GPU unavailable', runsOn: 'NVIDIA GPU (CUDA, fp32)', storage: '7 B on this device', warning: false,
      visible: ['parakeet-recheck-btn', 'parakeet-repair-btn', 'parakeet-remove-btn'],
    },
    {
      status: null,
      badge: 'Checking', runsOn: 'Checking…', storage: 'Checking…', warning: true, visible: [],
    },
  ];
  const source = renderSettingsSource();
  for (const scenario of scenarios) {
    const nodes = new Map(ids.map((id) => [id, createNode({ hidden: id === 'parakeet-active-warning' })]));
    const context = {
      document: { getElementById: (id) => nodes.get(id) || null },
      transcriptionEnginePreferences: { schemaVersion: 1, activeEngine: 'parakeet', transcriptionLanguage: 'auto' },
      parakeetEngineStatus: scenario.status,
      parakeetEngineOperation: null,
      downloadsIndicatorState: { entries: {} },
      parakeetSetupProgress: null,
      parakeetEngineOperationError: '',
      window: { errorMessageHelpers: require('../../src/renderer/error-message-helpers') },
      setErrorDetailsAfter: () => {},
      parakeetEngineSettingsBusy: false,
      parakeetSetupCancelRequested: false,
      cachedDistributionMode: { distributionMode: 'direct', isStoreBuild: false },
      formatBytes: (bytes) => `${bytes} B`,
      ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
      buildParakeetSettingsView: engineHelpers.buildParakeetSettingsView,
      renderParakeetDownloadFacts: () => {},
      isParakeetActionBlocked: () => false,
    cudaMigrationUiState: { busy: false },
    };
    vm.createContext(context);
    vm.runInContext(source, context);
    context.renderTranscriptionEngineSettings();
    const label = scenario.status ? scenario.status.status : 'checking';
    assert.equal(nodes.get('parakeet-status-badge').textContent, scenario.badge, label);
    assert.equal(nodes.get('parakeet-runs-on').textContent, scenario.runsOn, label);
    assert.equal(nodes.get('parakeet-storage-used').textContent, scenario.storage, label);
    assert.equal(nodes.get('parakeet-active-warning').hidden, scenario.warning, label);
    for (const id of ids.filter((entry) => entry.endsWith('-btn'))) {
      assert.equal(nodes.get(id).hidden, !scenario.visible.includes(id), `${label} ${id}`);
    }
    if (scenario.setupLabel) assert.equal(nodes.get('parakeet-setup-btn').textContent, scenario.setupLabel);
  }
});

test('Library offers Retry for every language that a model has, and hides it for one that none has (H-2)', () => {
  const context = {
    isMeetingTranscriptionRetryable,
    getMeetingRetry: (meeting) => retryHelpers.resolveTranscriptionRetryAvailability(meeting),
    isTranscriptionRunning: () => false,
    panelTranscriptions: new Set(),
    heldTranscriptId: null,
  };
  vm.createContext(context);
  vm.runInContext(extractBalancedSource(appSource, 'function applyHistoryRetryButtonState('), context);
  const cases = [
    [{ transcriptionStatus: 'failed', language: 'en' }, 'inline-flex'],
    [{ transcriptionStatus: 'failed', language: 'zh' }, 'inline-flex'],
    [{ transcriptionStatus: 'failed', language: 'xx' }, 'none'],
    [{ transcriptionStatus: 'pending', transcriptionRequest: { engine: 'whisper', language: 'xx' } }, 'none'],
    [{ transcriptionStatus: 'pending', transcriptionRequest: { engine: 'parakeet', language: 'auto' } }, 'inline-flex'],
    [{ transcriptionStatus: 'completed', language: 'zh' }, 'none'],
  ];
  for (const [meeting, display] of cases) {
    const button = createNode();
    context.applyHistoryRetryButtonState(button, meeting);
    assert.equal(button.style.display, display, JSON.stringify(meeting));
    assert.equal(button.textContent, 'Retry transcription');
  }
});

test('Store-mode Parakeet status copy and removal confirmation omit runtime downloads', async () => {
  const { buildParakeetSettingsView } = require('../../src/renderer/transcription-engine-helpers');
  const makeNodes = () => new Map([
    ['parakeet-engine-row', createNode()],
    ['parakeet-status-text', createNode()],
    ['parakeet-download-size', createNode({ hidden: true })],
  ]);

  // Store mode
  const storeNodes = makeNodes();
  const storePrompts = [];
  const blockRequests = [];
  const renderParakeetDownloadFacts = (sentence, view) => blockRequests.push([view.state, view.downloadOffered]);
  const storeCtx = {
    renderParakeetDownloadFacts,
    document: { getElementById: (id) => storeNodes.get(id) || null },
    transcriptionEnginePreferences: { schemaVersion: 1, activeEngine: 'parakeet', transcriptionLanguage: 'auto', whisper: { language: 'en', modelSize: 'small' } },
    parakeetEngineStatus: { status: 'not-installed', downloadBytes: 123456, bundledRuntime: true },
    parakeetEngineOperation: null,
    downloadsIndicatorState: { entries: {} },
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    window: { errorMessageHelpers: require('../../src/renderer/error-message-helpers') },
    setErrorDetailsAfter: () => {},
    parakeetEngineSettingsBusy: false,
    cudaMigrationUiState: { busy: false },
    parakeetSetupCancelRequested: false,
    cachedDistributionMode: { distributionMode: 'store', isStoreBuild: true },
    formatBytes: (bytes) => `${bytes} B`,
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    buildParakeetSettingsView,
    confirm: (msg) => { storePrompts.push(msg); return false; },
  };
  vm.createContext(storeCtx);
  vm.runInContext([
    renderSettingsSource(),
    extractBalancedSource(appSource, 'function isParakeetActionBlocked() {'),
    extractBalancedSource(appSource, 'async function removeParakeetEngine() {'),
  ].join('\n'), storeCtx);

  storeCtx.renderTranscriptionEngineSettings();
  assert.deepEqual(blockRequests, [['not-installed', true]]);
  assert.equal(storeNodes.get('parakeet-status-text').textContent, 'Download the Parakeet v3 model to use it on this device.');

  await storeCtx.removeParakeetEngine();
  assert.equal(storePrompts[0], "Remove the downloaded Parakeet v3 model from this device? Your recordings and transcripts will be kept. Parakeet v3 can't transcribe new recordings until you download the model again.");

  // Direct mode preserves original wording
  const directNodes = makeNodes();
  const directPrompts = [];
  const directCtx = {
    renderParakeetDownloadFacts,
    document: { getElementById: (id) => directNodes.get(id) || null },
    transcriptionEnginePreferences: { schemaVersion: 1, activeEngine: 'parakeet', transcriptionLanguage: 'auto', whisper: { language: 'en', modelSize: 'small' } },
    parakeetEngineStatus: { status: 'not-installed', downloadBytes: 789000 },
    parakeetEngineOperation: null,
    downloadsIndicatorState: { entries: {} },
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    window: { errorMessageHelpers: require('../../src/renderer/error-message-helpers') },
    setErrorDetailsAfter: () => {},
    parakeetEngineSettingsBusy: false,
    cudaMigrationUiState: { busy: false },
    parakeetSetupCancelRequested: false,
    cachedDistributionMode: { distributionMode: 'direct', isStoreBuild: false },
    formatBytes: (bytes) => `${bytes} B`,
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    buildParakeetSettingsView,
    confirm: (msg) => { directPrompts.push(msg); return false; },
  };
  vm.createContext(directCtx);
  vm.runInContext([
    renderSettingsSource(),
    extractBalancedSource(appSource, 'function isParakeetActionBlocked() {'),
    extractBalancedSource(appSource, 'async function removeParakeetEngine() {'),
  ].join('\n'), directCtx);

  directCtx.renderTranscriptionEngineSettings();
  assert.deepEqual(blockRequests.at(-1), ['not-installed', true]);
  assert.equal(directNodes.get('parakeet-status-text').textContent, 'Download the Parakeet v3 model and runtime to use it on this device.');
  await directCtx.removeParakeetEngine();
  assert.equal(directPrompts[0], "Remove Parakeet v3 and its GPU runtime from this device? Your recordings and transcripts will be kept. Parakeet v3 can't transcribe new recordings until you download the model again.");
});

test('getCachedDistributionMode does not cache direct fallback on IPC rejection and preserves missing-API fallback', async () => {
  let calls = 0;
  let shouldReject = true;
  const told = [];
  const ctx = {
    cachedDistributionMode: null,
    distributionModePromise: null,
    window: {
      appRepairHelpers: { setAppRepairMode: (mode) => told.push(mode.distributionMode) },
      electronAPI: {
        getDistributionMode: async () => {
          calls += 1;
          if (shouldReject) {
            throw new Error('IPC failed');
          }
          return { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false, allowsSelfUpdate: false };
        },
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(extractBalancedSource(appSource, 'async function getCachedDistributionMode() {'), ctx);

  const rejectedResult = await ctx.getCachedDistributionMode();
  assert.equal(calls, 1);
  assert.equal(ctx.cachedDistributionMode, null);
  assert.equal(rejectedResult.distributionMode, 'unknown');
  assert.equal(rejectedResult.allowsRuntimeCodeDownload, false);
  assert.equal(rejectedResult.allowsSelfUpdate, false);

  shouldReject = false;
  assert.deepEqual(told, []);
  const recovered = await ctx.getCachedDistributionMode();
  assert.deepEqual(told, ['store'], 'the words about a repair follow the version');
  assert.equal(calls, 2);
  assert.equal(recovered.distributionMode, 'store');
  assert.equal(ctx.cachedDistributionMode.isStoreBuild, true);

  // Missing API preserves dev/test fallback
  const noApiCtx = {
    cachedDistributionMode: null,
    distributionModePromise: null,
    window: {},
  };
  vm.createContext(noApiCtx);
  vm.runInContext(extractBalancedSource(appSource, 'async function getCachedDistributionMode() {'), noApiCtx);
  const noApiResult = await noApiCtx.getCachedDistributionMode();
  assert.equal(noApiResult.distributionMode, 'direct');
  assert.equal(noApiResult.allowsRuntimeCodeDownload, true);
});

test('Decision T2 UI copy makes clear Parakeet v3 auto-detects spoken language and choosing a language only labels the recording', () => {
  const html = readUtf8(path.join(ROOT, 'src/renderer/index.html'));
  assert.match(html, /25 European languages, detected automatically\. Runs on this device\./);
  assert.match(html, /title="Parakeet v3 detects the language automatically\."/);
  assert.match(html, /New recordings start with this choice\. Parakeet v3 detects the language automatically\./);
  assert.match(html, /<dt>Model<\/dt>\s*<dd>Parakeet v3<\/dd>/);
});

test('renderTranscriptionEngineSettings visually hides Ready status text while preserving live-region copy and unhiding non-ready states', () => {
  const nodes = {
    'parakeet-engine-row': createNode(),
    'parakeet-status-badge': createNode(),
    'parakeet-status-text': createNode(),
    'parakeet-active-warning': createNode({ hidden: true }),
    'parakeet-runs-on': createNode(),
    'parakeet-storage-used': createNode(),
    'parakeet-operation-error': createNode({ hidden: true }),
    'parakeet-progress': createNode({ hidden: true }),
    'parakeet-progress-track': createNode(),
    'parakeet-progress-bar': createNode(),
    'parakeet-progress-text': createNode(),
    'parakeet-download-size': createNode({ hidden: true }),
    'parakeet-legacy-v2-notice': createNode({ hidden: true }),
    'parakeet-setup-clarity': createNode({ hidden: true }),
    'parakeet-gpu-guidance': createNode({ hidden: true }),
    'parakeet-adapter-row': createNode({ hidden: true }),
    'parakeet-adapter-select': createSelect(),
    'parakeet-setup-btn': createNode({ hidden: true }),
    'parakeet-cancel-btn': createNode({ hidden: true }),
    'parakeet-recheck-btn': createNode({ hidden: true }),
    'parakeet-validate-btn': createNode({ hidden: true }),
    'parakeet-repair-btn': createNode({ hidden: true }),
    'parakeet-remove-btn': createNode({ hidden: true }),
  };

  const ctx = {
    document: { getElementById: (id) => nodes[id] || null },
    cachedDistributionMode: { distributionMode: 'direct', isStoreBuild: false },
    parakeetEngineStatus: { status: 'ready', device: 'metal', storageBytes: 640 * 1024 * 1024 },
    parakeetEngineOperation: null,
    downloadsIndicatorState: { entries: {} },
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    window: { errorMessageHelpers: require('../../src/renderer/error-message-helpers') },
    setErrorDetailsAfter: () => {},
    parakeetEngineSettingsBusy: false,
    parakeetSetupCancelRequested: false,
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    buildParakeetSettingsView: engineHelpers.buildParakeetSettingsView,
    isParakeetActionBlocked: () => false,
    cudaMigrationUiState: { busy: false },
    renderParakeetDownloadFacts: () => {},
    formatBytes: (n) => `${Math.round(n / (1024 * 1024))} MB`,
    getRendererPlatform: () => 'darwin',
    homePromptContext: { arch: 'arm64' },
    transcriptionEnginePreferences: { schemaVersion: 1, activeEngine: 'parakeet', transcriptionLanguage: 'auto', parakeet: {} },
  };
  vm.createContext(ctx);
  vm.runInContext(renderSettingsSource(), ctx);

  ctx.renderTranscriptionEngineSettings();
  assert.equal(nodes['parakeet-status-text'].textContent, 'Ready');
  assert.equal(nodes['parakeet-status-text'].classList.contains('sr-only'), true);
  assert.equal(nodes['parakeet-setup-clarity'].hidden, true);
  assert.equal(nodes['parakeet-setup-clarity'].textContent, '');

  ctx.parakeetEngineStatus = { status: 'repair-required', device: 'metal' };
  ctx.renderTranscriptionEngineSettings();
  assert.equal(nodes['parakeet-status-text'].classList.contains('sr-only'), false);
  assert.match(nodes['parakeet-status-text'].textContent, /Repair/);
  assert.equal(nodes['parakeet-setup-clarity'].hidden, false);
});

test('refreshTranscriptionEngineStatus ignores stale out-of-order IPC responses', async () => {
  const resolvers = [];
  const ctx = {
    cachedDistributionMode: { distributionMode: 'direct', isStoreBuild: false },
    parakeetEngineSettingsBusy: false,
    parakeetEngineStatus: null,
    parakeetEngineOperationError: '',
    window: { errorMessageHelpers: require('../../src/renderer/error-message-helpers') },
    setErrorDetailsAfter: () => {},
    transcriptionEnginePreferences: { schemaVersion: 1, activeEngine: 'parakeet', transcriptionLanguage: 'auto' },
    renderTranscriptionEngineSettings: () => {},
    buildParakeetIpcOptions: () => ({ engine: 'parakeet' }),
    window: {
      electronAPI: {
        getTranscriptionEngineStatus: (opts) => new Promise((resolve) => {
          resolvers.push({ opts, resolve });
        }),
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(extractBalancedSource(appSource, 'async function refreshTranscriptionEngineStatus('), ctx);

  const first = ctx.refreshTranscriptionEngineStatus({ adapterId: 'parakeet-onnx-linux-cuda-v1' });
  const second = ctx.refreshTranscriptionEngineStatus({ adapterId: 'parakeet-onnx-linux-cpu-v1' });
  assert.equal(resolvers.length, 2);

  // Newer response arrives first, then older stale response arrives later.
  resolvers[1].resolve({ status: 'ready', adapterId: 'parakeet-onnx-linux-cpu-v1', device: 'cpu' });
  await second;
  assert.equal(ctx.parakeetEngineStatus.adapterId, 'parakeet-onnx-linux-cpu-v1');

  resolvers[0].resolve({ status: 'not-installed', adapterId: 'parakeet-onnx-linux-cuda-v1', device: 'cuda' });
  await first;
  assert.equal(ctx.parakeetEngineStatus.adapterId, 'parakeet-onnx-linux-cpu-v1', 'stale response must not overwrite newer adapter status');
});

test('Parakeet adapter selector uses concise labels, preserves adapter IDs, and describes the device', () => {
  const adapterRow = createNode({ hidden: true });
  const adapterSelect = createSelect();
  const adapterHint = createNode({ hidden: true });
  const nodes = {
    'parakeet-engine-row': createNode(),
    'parakeet-status-badge': createNode(),
    'parakeet-status-text': createNode(),
    'parakeet-adapter-row': adapterRow,
    'parakeet-adapter-select': adapterSelect,
    'parakeet-adapter-hint': adapterHint,
  };
  const adapters = [
    { adapterId: 'parakeet-onnx-win-cpu-v1', device: 'cpu', downloadBytes: 670.6 * 1024 * 1024 },
    { adapterId: 'parakeet-onnx-win-cuda-v1', device: 'cuda', downloadBytes: 2.55 * 1024 * 1024 * 1024 },
  ];
  const { formatBytes } = require('../../src/renderer/formatters');

  const ctx = {
    document: {
      getElementById: (id) => nodes[id] || null,
      createDocumentFragment() {
        const frag = { children: [], appendChild(child) { this.children.push(child); } };
        return frag;
      },
      createElement() {
        return { value: '', textContent: '', dataset: {} };
      },
    },
    cachedDistributionMode: { distributionMode: 'direct', isStoreBuild: false },
    parakeetEngineStatus: {
      status: 'ready',
      device: 'cuda',
      adapterId: 'parakeet-onnx-win-cuda-v1',
      availableAdapters: adapters,
      storageBytes: 2.55 * 1024 * 1024 * 1024,
    },
    parakeetEngineOperation: null,
    downloadsIndicatorState: { entries: {} },
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    window: { errorMessageHelpers: require('../../src/renderer/error-message-helpers') },
    setErrorDetailsAfter: () => {},
    parakeetEngineSettingsBusy: false,
    parakeetSetupCancelRequested: false,
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    buildParakeetSettingsView: engineHelpers.buildParakeetSettingsView,
    isParakeetActionBlocked: () => false,
    cudaMigrationUiState: { busy: false },
    formatBytes,
    transcriptionEnginePreferences: {
      schemaVersion: 1,
      activeEngine: 'parakeet',
      transcriptionLanguage: 'auto',
      parakeet: { adapterId: 'parakeet-onnx-win-cuda-v1', device: 'cuda' },
    },
  };
  adapterSelect.replaceChildren = (fragment) => {
    adapterSelect.options = fragment && Array.isArray(fragment.children) ? fragment.children : [];
  };

  vm.createContext(ctx);
  vm.runInContext(renderSettingsSource(), ctx);

  ctx.renderTranscriptionEngineSettings();
  assert.equal(adapterRow.hidden, false);
  assert.equal(adapterSelect.options.length, 2);
  assert.equal(adapterSelect.options[0].value, 'parakeet-onnx-win-cpu-v1');
  assert.equal(adapterSelect.options[0].textContent, 'CPU (int8)');
  assert.equal(adapterSelect.options[1].value, 'parakeet-onnx-win-cuda-v1');
  assert.equal(adapterSelect.options[1].textContent, 'NVIDIA GPU (CUDA)');
  assert.equal(adapterSelect.value, 'parakeet-onnx-win-cuda-v1');
  assert.equal(adapterHint.hidden, false);
  assert.equal(adapterHint.textContent, 'FP32');
  assert.doesNotMatch(adapterSelect.options[1].textContent + adapterHint.textContent, /fastest/i);

  // Switching to CPU updates the hint cleanly
  ctx.transcriptionEnginePreferences.parakeet = { adapterId: 'parakeet-onnx-win-cpu-v1', device: 'cpu' };
  ctx.renderTranscriptionEngineSettings();
  assert.equal(adapterSelect.value, 'parakeet-onnx-win-cpu-v1');
  assert.equal(adapterHint.hidden, false);
  assert.equal(adapterHint.textContent, 'INT8 · No NVIDIA GPU required');

  // Without an answer, or with a failed check, the NVIDIA choice stays
  const shownIds = (gpu) => {
    ctx.lastGpuCheckInfo = gpu;
    ctx.renderTranscriptionEngineSettings();
    return adapterRow.hidden ? [] : adapterSelect.options.map((option) => option.value);
  };
  const both = adapters.map((item) => item.adapterId);
  assert.deepEqual(shownIds(null), both);
  assert.deepEqual(shownIds({ hasGPU: false, probeError: 'timed out' }), both);
  assert.deepEqual(shownIds({ hasGPU: true }), both);
  // No card: with the CPU chosen one adapter is left, so the row hides; a later answer brings it back
  assert.deepEqual(shownIds({ hasGPU: false }), []);
  assert.equal(adapterHint.hidden, true);
  assert.deepEqual(shownIds({ hasGPU: true }), both);
  // The chosen NVIDIA adapter stays, so that the person can leave it
  ctx.transcriptionEnginePreferences.parakeet = { adapterId: 'parakeet-onnx-win-cuda-v1', device: 'cuda' };
  assert.deepEqual(shownIds({ hasGPU: false }), both);
  assert.equal(adapterSelect.value, 'parakeet-onnx-win-cuda-v1');

  // Single adapter hides row and hint
  ctx.parakeetEngineStatus = { status: 'ready', device: 'metal', availableAdapters: [{ adapterId: 'parakeet-mlx-darwin-arm64-v1', device: 'metal' }] };
  ctx.renderTranscriptionEngineSettings();
  assert.equal(adapterRow.hidden, true);
  assert.equal(adapterHint.hidden, true);
});
