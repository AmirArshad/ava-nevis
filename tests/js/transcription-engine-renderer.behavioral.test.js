'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { ROOT, readUtf8 } = require('./source-scan-helpers');
const {
  buildWhisperRetryOptions,
} = require('../../src/renderer/transcription-engine-helpers');
const {
  isMeetingTranscriptionRetryable,
} = require('../../src/renderer/summary-ui-helpers');

const appSource = readUtf8(path.join(ROOT, 'src/renderer/app.js')).replace(/\r\n/g, '\n');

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

test('saved Large aliases hydrate the v3 control and survive restart without a download', () => {
  const policy = require('../../src/transcription-policy');
  const { normalizeTranscriptionEnginePreferences } = require('../../src/renderer/transcription-engine-helpers');
  for (const modelSize of ['large', 'large-v3']) {
    let saved = { schemaVersion: 1, activeEngine: 'whisper', whisper: { language: 'fr', modelSize } };
    const logs = [];
    const context = {
      loadSettings: () => saved,
      resolveTranscriptionPolicy: () => policy,
      normalizeTranscriptionEnginePreferences,
      saveTranscriptionEnginePreferences: (next) => { saved = next; },
      transcriptionEnginePreferences: null,
      micSelect: createNode(), desktopSelect: createNode(), languageSelect: createNode(), modelSelect: createNode(),
      resolveInitialDeviceSelection: () => 'none',
      decorateDesktopDevices: () => [],
      renderRecordingEngineControls() {}, renderTranscriptionEngineSettings() {},
      document: { getElementById: () => null },
      addLog: (message) => logs.push(message),
    };
    vm.createContext(context);
    vm.runInContext(extractBalancedSource(appSource, 'function applySavedSettings('), context);
    context.applySavedSettings();
    assert.equal(context.modelSelect.value, 'large-v3');
    assert.equal(saved.whisper.modelSize, 'large-v3');
    context.applySavedSettings();
    assert.equal(context.modelSelect.value, 'large-v3');
    assert.equal(logs.length, 0);
  }
});

test('renderTranscriptionEngineSettings reads and displays saved Whisper preferences', () => {
  const nodes = new Map([
    ['parakeet-engine-row', createNode()],
    ['use-parakeet-engine-toggle', createNode()],
    ['parakeet-status-badge', createNode()],
    ['transcription-active-engine-badge', createNode()],
    ['whisper-preferences-summary', createNode()],
    ['parakeet-status-text', createNode()],
  ]);
  const context = {
    document: { getElementById: (id) => nodes.get(id) || null },
    transcriptionEnginePreferences: {
      schemaVersion: 1,
      activeEngine: 'whisper',
      whisper: { language: 'fr', modelSize: 'medium' },
    },
    parakeetEngineStatus: { status: 'ready' },
    parakeetEngineOperation: null,
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    parakeetEngineSettingsBusy: false,
    parakeetSetupCancelRequested: false,
    formatBytes: (bytes) => String(bytes),
    languageSelect: { options: [{ value: 'fr', textContent: 'French' }] },
    modelSelect: { options: [{ value: 'medium', textContent: 'Medium' }] },
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    buildParakeetSettingsView: () => ({
      state: 'ready',
      activeUnavailable: false,
      activeEngine: 'whisper',
      statusLabel: 'Ready',
      statusText: 'Parakeet is ready.',
      progressText: '',
      progressPercent: null,
      downloadBytes: null,
      actions: [],
    }),
  };
  vm.createContext(context);
  vm.runInContext(
    extractBalancedSource(appSource, 'function renderTranscriptionEngineSettings() {'),
    context,
  );

  assert.doesNotThrow(() => context.renderTranscriptionEngineSettings());
  assert.equal(nodes.get('whisper-preferences-summary').textContent, 'French · Medium');
});

test('renderTranscriptionEngineSettings gates and reflects the Parakeet switch', () => {
  const cases = [
    { name: 'Whisper with Parakeet not installed', activeEngine: 'whisper', state: 'not-installed', actions: ['setup'], checked: false, disabled: true },
    { name: 'Whisper while status is checking', activeEngine: 'whisper', state: 'checking', actions: [], checked: false, disabled: true },
    { name: 'Whisper with Parakeet ready', activeEngine: 'whisper', state: 'ready', actions: ['use-parakeet'], checked: false, disabled: false },
    { name: 'Parakeet selected while checking', activeEngine: 'parakeet', state: 'checking', actions: ['use-whisper'], checked: true, disabled: false },
    { name: 'Parakeet selected but GPU unavailable', activeEngine: 'parakeet', state: 'device-unavailable', actions: ['recheck', 'use-whisper'], checked: true, disabled: false },
    { name: 'Parakeet selected and repair is required', activeEngine: 'parakeet', state: 'repair-required', actions: ['repair', 'remove', 'use-whisper'], checked: true, disabled: false },
    { name: 'Parakeet selected with unknown status', activeEngine: 'parakeet', state: 'unknown', actions: ['recheck', 'use-whisper'], checked: true, disabled: false },
    { name: 'Parakeet removal is in progress', activeEngine: 'parakeet', state: 'removing', actions: [], busy: true, checked: true, disabled: true },
    { name: 'Parakeet settings are busy while ready', activeEngine: 'parakeet', state: 'ready', actions: ['use-whisper'], busy: true, checked: true, disabled: true },
  ];
  const rendererSource = extractBalancedSource(
    appSource,
    'function renderTranscriptionEngineSettings() {',
  );

  for (const scenario of cases) {
    const nodes = new Map([
      ['parakeet-engine-row', createNode()],
      ['use-parakeet-engine-toggle', createNode()],
      ['parakeet-status-text', createNode()],
    ]);
    const context = {
      document: { getElementById: (id) => nodes.get(id) || null },
      transcriptionEnginePreferences: {
        schemaVersion: 1,
        activeEngine: scenario.activeEngine,
        whisper: { language: 'en', modelSize: 'small' },
      },
      parakeetEngineStatus: { status: scenario.state },
      parakeetEngineOperation: scenario.state === 'removing' ? 'remove' : null,
      parakeetSetupProgress: null,
      parakeetEngineOperationError: '',
      parakeetEngineSettingsBusy: Boolean(scenario.busy),
      parakeetSetupCancelRequested: false,
      formatBytes: (bytes) => String(bytes),
      ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
      buildParakeetSettingsView: ({ activeEngine }) => ({
        state: scenario.state,
        activeUnavailable: activeEngine === 'parakeet'
          && !['ready', 'checking'].includes(scenario.state),
        activeEngine,
        statusLabel: scenario.state,
        statusText: `Parakeet ${scenario.state}`,
        progressText: '',
        progressPercent: null,
        downloadBytes: null,
        actions: scenario.actions,
      }),
    };
    vm.createContext(context);
    vm.runInContext(rendererSource, context);
    context.renderTranscriptionEngineSettings();

    const toggle = nodes.get('use-parakeet-engine-toggle');
    assert.equal(toggle.checked, scenario.checked, scenario.name);
    assert.equal(toggle.disabled, scenario.disabled, scenario.name);
  }
});

test('Whisper retry dismisses its dialog while the job continues and does not steal navigation', async () => {
  const deferred = {};
  const pendingRetry = new Promise((resolve) => { deferred.resolve = resolve; });
  const ids = [
    'whisper-retry-modal',
    'whisper-retry-language',
    'whisper-retry-model',
    'whisper-retry-error',
    'whisper-retry-submit-btn',
    'whisper-retry-cancel-btn',
    'retry-whisper-transcription-btn',
    'history-tab',
    'parakeet-engine-row',
    'use-parakeet-engine-toggle',
    'parakeet-status-text',
    'whisper-preferences-summary',
  ];
  const nodes = new Map(ids.map((id) => [id, createNode({
    hidden: id === 'whisper-retry-error',
    value: id === 'whisper-retry-language' ? 'fr' : (id === 'whisper-retry-model' ? 'medium' : ''),
  })]));
  const modal = nodes.get('whisper-retry-modal');
  modal.classList.add('open');
  const meeting = { id: 'meeting-1', title: 'Design sync', transcriptionStatus: 'failed' };
  const calls = [];
  const logs = [];
  let historyLoads = 0;
  let selectedMeetings = 0;
  const context = {
    document: { getElementById: (id) => nodes.get(id) || null },
    window: {
      electronAPI: {
        retryTranscription(options) {
          calls.push(options);
          return pendingRetry;
        },
      },
    },
    whisperRetryMeetingId: 'meeting-1',
    whisperRetryBusy: false,
    transcriptionEnginePreferences: {
      schemaVersion: 1,
      activeEngine: 'parakeet',
      whisper: { language: 'en', modelSize: 'small' },
    },
    currentMeetingId: 'another-meeting',
    parakeetEngineStatus: { status: 'ready' },
    parakeetEngineOperation: null,
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    parakeetEngineSettingsBusy: false,
    parakeetSetupCancelRequested: false,
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    languageSelect: { options: [{ value: 'fr', textContent: 'French' }] },
    modelSelect: { options: [{ value: 'medium', textContent: 'Medium' }] },
    buildParakeetSettingsView: () => ({
      state: 'ready',
      activeUnavailable: false,
      activeEngine: 'parakeet',
      statusLabel: 'Ready',
      statusText: 'Parakeet is ready.',
      progressText: '',
      progressPercent: null,
      downloadBytes: null,
      actions: [],
    }),
    formatBytes: (bytes) => String(bytes),
    findMeetingById: (id) => (id === meeting.id ? meeting : null),
    isMeetingTranscriptionRetryable,
    validateNewTranscriptionSelection: (language, modelSize) => ({
      ok: true, language, modelSize,
    }),
    persistTranscriptionEnginePreferences(updates) {
      context.transcriptionEnginePreferences.whisper = updates.whisper;
      context.renderTranscriptionEngineSettings();
    },
    buildWhisperRetryOptions,
    addLog: (message) => logs.push(message),
    syncMeetingInList() {},
    loadMeetingHistory: async () => { historyLoads += 1; },
    selectMeeting: async () => { selectedMeetings += 1; },
    console,
  };
  vm.createContext(context);
  const completionSource = appSource.includes('async function completeWhisperRetry(')
    ? extractBalancedSource(appSource, 'async function completeWhisperRetry(')
    : '';
  vm.runInContext([
    extractBalancedSource(appSource, 'function closeWhisperRetryDialog('),
    extractBalancedSource(appSource, 'function renderTranscriptionEngineSettings() {'),
    completionSource,
    extractBalancedSource(appSource, 'async function retryMeetingTranscriptionWithWhisper('),
  ].filter(Boolean).join('\n'), context);

  const backgroundJob = context.retryMeetingTranscriptionWithWhisper('meeting-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].transcriptionSelection.engine, 'whisper');
  assert.equal(nodes.get('whisper-preferences-summary').textContent, 'French · Medium');
  assert.equal(modal.classList.contains('hidden'), true);
  assert.equal(nodes.get('whisper-retry-cancel-btn').disabled, false);
  assert.equal(context.whisperRetryBusy, false);
  assert.ok(logs.some((entry) => /Activity/.test(entry)));

  deferred.resolve({ meeting });
  await backgroundJob;
  assert.ok(historyLoads > 0);
  assert.equal(selectedMeetings, 0);
});

test('Store-mode Parakeet download-size copy and removal confirmation omit runtime downloads', async () => {
  const { buildParakeetSettingsView } = require('../../src/renderer/transcription-engine-helpers');
  const makeNodes = () => new Map([
    ['parakeet-engine-row', createNode()],
    ['use-parakeet-engine-toggle', createNode()],
    ['parakeet-status-text', createNode()],
    ['parakeet-download-size', createNode({ hidden: true })],
  ]);

  // Store mode
  const storeNodes = makeNodes();
  const storePrompts = [];
  const storeCtx = {
    document: { getElementById: (id) => storeNodes.get(id) || null },
    transcriptionEnginePreferences: { schemaVersion: 1, activeEngine: 'whisper', whisper: { language: 'en', modelSize: 'small' } },
    parakeetEngineStatus: { status: 'not-installed', downloadBytes: 123456, bundledRuntime: true },
    parakeetEngineOperation: null,
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    parakeetEngineSettingsBusy: false,
    parakeetSetupCancelRequested: false,
    cachedDistributionMode: { distributionMode: 'store', isStoreBuild: true },
    formatBytes: (bytes) => `${bytes} B`,
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    buildParakeetSettingsView,
    confirm: (msg) => { storePrompts.push(msg); return false; },
  };
  vm.createContext(storeCtx);
  vm.runInContext([
    extractBalancedSource(appSource, 'function renderTranscriptionEngineSettings() {'),
    extractBalancedSource(appSource, 'async function removeParakeetEngine() {'),
  ].join('\n'), storeCtx);

  storeCtx.renderTranscriptionEngineSettings();
  assert.equal(storeNodes.get('parakeet-download-size').hidden, false);
  assert.equal(storeNodes.get('parakeet-download-size').textContent, 'Model download: 123456 B (runtime included with app).');
  assert.equal(storeNodes.get('parakeet-status-text').textContent, 'Download the Parakeet v3 model to use it on this device.');

  await storeCtx.removeParakeetEngine();
  assert.equal(storePrompts[0], 'Remove the downloaded Parakeet model from this device? Your recordings and Whisper models will be kept. If Parakeet is active, turn off Use Parakeet to switch back to Whisper.');

  // Direct mode preserves original wording
  const directNodes = makeNodes();
  const directPrompts = [];
  const directCtx = {
    document: { getElementById: (id) => directNodes.get(id) || null },
    transcriptionEnginePreferences: { schemaVersion: 1, activeEngine: 'whisper', whisper: { language: 'en', modelSize: 'small' } },
    parakeetEngineStatus: { status: 'not-installed', downloadBytes: 789000 },
    parakeetEngineOperation: null,
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    parakeetEngineSettingsBusy: false,
    parakeetSetupCancelRequested: false,
    cachedDistributionMode: { distributionMode: 'direct', isStoreBuild: false },
    formatBytes: (bytes) => `${bytes} B`,
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    buildParakeetSettingsView,
    confirm: (msg) => { directPrompts.push(msg); return false; },
  };
  vm.createContext(directCtx);
  vm.runInContext([
    extractBalancedSource(appSource, 'function renderTranscriptionEngineSettings() {'),
    extractBalancedSource(appSource, 'async function removeParakeetEngine() {'),
  ].join('\n'), directCtx);

  directCtx.renderTranscriptionEngineSettings();
  assert.equal(directNodes.get('parakeet-download-size').textContent, 'Model and runtime download: 789000 B total.');
  assert.equal(directNodes.get('parakeet-status-text').textContent, 'Download the Parakeet v3 model and runtime to use it on this device.');
  await directCtx.removeParakeetEngine();
  assert.equal(directPrompts[0], 'Remove Parakeet and its GPU runtime from this device? Your recordings and Whisper models will be kept. If Parakeet is active, turn off Use Parakeet to switch back to Whisper.');
});

test('Settings Whisper card exposes download recovery when startup consent was dismissed', async () => {
  let downloaded = false;
  const downloadCalls = [];
  const nodes = new Map([
    ['parakeet-engine-row', createNode()],
    ['use-parakeet-engine-toggle', createNode()],
    ['parakeet-status-text', createNode()],
    ['whisper-preferences-summary', createNode()],
    ['whisper-model-status-text', createNode({ hidden: true })],
    ['whisper-model-operation-error', createNode({ hidden: true })],
    ['whisper-model-actions', createNode({ hidden: true })],
    ['whisper-model-download-btn', createNode()],
    ['whisper-model-recheck-btn', createNode()],
  ]);
  const ctx = {
    document: { getElementById: (id) => nodes.get(id) || null },
    window: {
      electronAPI: {
        checkModelDownloaded: async (modelSize) => ({ downloaded, modelSize }),
      },
    },
    transcriptionEnginePreferences: {
      schemaVersion: 1,
      activeEngine: 'whisper',
      whisper: { language: 'en', modelSize: 'small' },
    },
    languageSelect: { options: [{ value: 'en', textContent: 'English' }] },
    modelSelect: { options: [{ value: 'small', textContent: 'Small' }] },
    parakeetEngineStatus: { status: 'not-installed' },
    parakeetEngineOperation: null,
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    parakeetEngineSettingsBusy: false,
    parakeetSetupCancelRequested: false,
    whisperModelDownloaded: null,
    whisperModelCheckedSize: null,
    whisperModelSetupBusy: false,
    whisperModelOperationError: '',
    cachedDistributionMode: { distributionMode: 'store', isStoreBuild: true },
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    formatBytes: (bytes) => `${bytes} B`,
    buildParakeetSettingsView: () => ({
      state: 'not-installed',
      activeUnavailable: false,
      activeEngine: 'whisper',
      statusLabel: 'Not set up',
      statusText: 'Download Parakeet',
      progressText: '',
      progressPercent: null,
      downloadBytes: null,
      runtimeBundled: true,
      actions: [],
    }),
    showFirstTimeSetup: async (modelSize) => {
      downloadCalls.push(modelSize);
      downloaded = true;
    },
  };
  vm.createContext(ctx);
  vm.runInContext([
    extractBalancedSource(appSource, 'function renderTranscriptionEngineSettings() {'),
    extractBalancedSource(appSource, 'async function refreshWhisperModelStatus() {'),
    extractBalancedSource(appSource, 'async function downloadSelectedWhisperModel() {'),
  ].join('\n'), ctx);

  await ctx.refreshWhisperModelStatus();
  assert.equal(nodes.get('whisper-model-status-text').hidden, false);
  assert.match(nodes.get('whisper-model-status-text').textContent, /not downloaded yet/i);
  assert.equal(nodes.get('whisper-model-actions').hidden, false);
  assert.equal(nodes.get('whisper-model-download-btn').hidden, false);
  assert.equal(nodes.get('whisper-model-download-btn').textContent, 'Download Small model');

  await ctx.downloadSelectedWhisperModel();
  assert.deepEqual(downloadCalls, ['small']);
  assert.match(nodes.get('whisper-model-status-text').textContent, /Small model is ready/i);
  assert.equal(nodes.get('whisper-model-actions').hidden, true);
});

test('real showFirstTimeSetup + downloadSelectedWhisperModel surfaces failure and cancellation in #whisper-model-operation-error after #ftue-modal closes', async () => {
  const { updateTranscriptionEnginePreferences } = require('../../src/renderer/transcription-engine-helpers');
  function createFtueContext(downloadBehavior) {
    const listeners = new Map();
    const cancelBtn = createNode();
    cancelBtn.addEventListener = (event, fn) => listeners.set(event, fn);
    cancelBtn.removeEventListener = (event, fn) => {
      if (listeners.get(event) === fn) listeners.delete(event);
    };
    cancelBtn.click = () => listeners.get('click')?.();

    const ftueModal = createNode();
    ftueModal.classList.add('hidden');

    const nodes = new Map([
      ['ftue-modal', ftueModal],
      ['ftue-progress-bar', createNode()],
      ['ftue-progress-text', createNode()],
      ['ftue-log-output', createNode()],
      ['ftue-cancel-download-btn', cancelBtn],
      ['parakeet-engine-row', createNode()],
      ['use-parakeet-engine-toggle', createNode()],
      ['parakeet-status-text', createNode()],
      ['whisper-preferences-summary', createNode()],
      ['whisper-model-status-text', createNode({ hidden: true })],
      ['whisper-model-operation-error', createNode({ hidden: true })],
      ['whisper-model-actions', createNode({ hidden: true })],
      ['whisper-model-download-btn', createNode()],
      ['whisper-model-recheck-btn', createNode()],
    ]);

    let rejectDownload = null;
    let cancelCalls = 0;
    const ctx = {
      document: { getElementById: (id) => nodes.get(id) || null },
      window: {
        electronAPI: {
          checkModelDownloaded: async (modelSize) => ({ downloaded: false, modelSize }),
          downloadModel: (modelSize) => downloadBehavior({
            modelSize,
            cancelBtn,
            setReject(fn) { rejectDownload = fn; },
          }),
          cancelDownloadModel: async () => {
            cancelCalls += 1;
            if (rejectDownload) rejectDownload(new Error('Model download cancelled by user'));
          },
          onModelDownloadProgress: () => () => {},
        },
      },
      transcriptionEnginePreferences: {
        schemaVersion: 1,
        activeEngine: 'whisper',
        whisper: { language: 'en', modelSize: 'small' },
      },
      languageSelect: { options: [{ value: 'en', textContent: 'English' }] },
      modelSelect: { options: [{ value: 'small', textContent: 'Small' }] },
      parakeetEngineStatus: { status: 'not-installed' },
      parakeetEngineOperation: null,
      parakeetSetupProgress: null,
      parakeetEngineOperationError: '',
      parakeetEngineSettingsBusy: false,
      parakeetSetupCancelRequested: false,
      whisperModelDownloaded: null,
      whisperModelCheckedSize: null,
      whisperModelSetupBusy: false,
      whisperModelOperationError: '',
      whisperModelCheckEpoch: 0,
      isFtueSetupRunning: false,
      recoveryPromptQueued: false,
      cachedDistributionMode: { distributionMode: 'store', isStoreBuild: true },
      ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
      formatBytes: (bytes) => `${bytes} B`,
      buildParakeetSettingsView: () => ({
        state: 'not-installed',
        activeUnavailable: false,
        activeEngine: 'whisper',
        statusLabel: 'Not set up',
        statusText: 'Download Parakeet',
        progressText: '',
        progressPercent: null,
        downloadBytes: null,
        runtimeBundled: true,
        actions: [],
      }),
      updateTranscriptionEnginePreferences,
      registerCleanup: (fn) => fn,
      addLog: () => {},
      setTimeout: (fn) => { fn(); return 0; },
      setInterval: () => 1,
      clearInterval: () => {},
    };
    vm.createContext(ctx);
    vm.runInContext([
      extractBalancedSource(appSource, 'async function showFirstTimeSetup('),
      extractBalancedSource(appSource, 'function renderTranscriptionEngineSettings() {'),
      extractBalancedSource(appSource, 'async function refreshWhisperModelStatus() {'),
      extractBalancedSource(appSource, 'async function downloadSelectedWhisperModel() {'),
    ].join('\n'), ctx);
    return {
      ctx,
      nodes,
      ftueModal,
      cancelBtn,
      getCancelCalls: () => cancelCalls,
    };
  }

  // 1. Download error surfaces in #whisper-model-operation-error after #ftue-modal closes
  const failedHarness = createFtueContext(async () => {
    throw new Error('Network unreachable while downloading Whisper');
  });
  await failedHarness.ctx.downloadSelectedWhisperModel();
  assert.equal(failedHarness.ftueModal.classList.contains('hidden'), true);
  assert.equal(failedHarness.ctx.whisperModelSetupBusy, false);
  assert.equal(failedHarness.ctx.isFtueSetupRunning, false);
  assert.equal(failedHarness.nodes.get('whisper-model-operation-error').hidden, false);
  assert.match(failedHarness.nodes.get('whisper-model-operation-error').textContent, /Network unreachable/);
  assert.equal(failedHarness.nodes.get('whisper-model-actions').hidden, false);

  // 2. User cancel via button surfaces concise cancel message in #whisper-model-operation-error
  const cancelHarness = createFtueContext(({ setReject }) => new Promise((_resolve, reject) => {
    setReject(reject);
    queueMicrotask(() => cancelHarness.cancelBtn.click());
  }));
  await cancelHarness.ctx.downloadSelectedWhisperModel();
  assert.equal(cancelHarness.getCancelCalls(), 1);
  assert.equal(cancelHarness.ftueModal.classList.contains('hidden'), true);
  assert.equal(cancelHarness.nodes.get('whisper-model-operation-error').hidden, false);
  assert.equal(
    cancelHarness.nodes.get('whisper-model-operation-error').textContent,
    'Download cancelled. You can try again when ready.',
  );

  // 3. Concurrent showFirstTimeSetup while modal is open rejects cleanly if rethrowOnError, bails cleanly otherwise
  cancelHarness.ftueModal.classList.remove('hidden');
  await assert.rejects(
    cancelHarness.ctx.showFirstTimeSetup('small', { rethrowOnError: true }),
    /already in progress/i,
  );
  await assert.doesNotReject(cancelHarness.ctx.showFirstTimeSetup('small'));
});

test('refreshWhisperModelStatus ignores out-of-order stale responses across rapid #model-select switches', async () => {
  const { updateTranscriptionEnginePreferences } = require('../../src/renderer/transcription-engine-helpers');
  const deferredByModel = new Map();
  const nodes = new Map([
    ['parakeet-engine-row', createNode()],
    ['use-parakeet-engine-toggle', createNode()],
    ['parakeet-status-text', createNode()],
    ['whisper-preferences-summary', createNode()],
    ['whisper-model-status-text', createNode({ hidden: true })],
    ['whisper-model-operation-error', createNode({ hidden: true })],
    ['whisper-model-actions', createNode({ hidden: true })],
    ['whisper-model-download-btn', createNode()],
    ['whisper-model-recheck-btn', createNode()],
  ]);

  const ctx = {
    document: { getElementById: (id) => nodes.get(id) || null },
    window: {
      electronAPI: {
        checkModelDownloaded: (modelSize) => new Promise((resolve, reject) => {
          const queue = deferredByModel.get(modelSize) || [];
          queue.push({ resolve, reject });
          deferredByModel.set(modelSize, queue);
        }),
      },
    },
    transcriptionEnginePreferences: {
      schemaVersion: 1,
      activeEngine: 'whisper',
      whisper: { language: 'en', modelSize: 'small' },
    },
    languageSelect: { options: [{ value: 'en', textContent: 'English' }] },
    modelSelect: {
      options: [
        { value: 'small', textContent: 'Small' },
        { value: 'medium', textContent: 'Medium' },
        { value: 'large-v3', textContent: 'Large v3' },
      ],
    },
    parakeetEngineStatus: { status: 'not-installed' },
    parakeetEngineOperation: null,
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    parakeetEngineSettingsBusy: false,
    parakeetSetupCancelRequested: false,
    whisperModelDownloaded: null,
    whisperModelCheckedSize: null,
    whisperModelSetupBusy: false,
    whisperModelOperationError: '',
    whisperModelCheckEpoch: 0,
    cachedDistributionMode: { distributionMode: 'store', isStoreBuild: true },
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    formatBytes: (bytes) => `${bytes} B`,
    buildParakeetSettingsView: () => ({
      state: 'not-installed',
      activeUnavailable: false,
      activeEngine: 'whisper',
      statusLabel: 'Not set up',
      statusText: 'Download Parakeet',
      progressText: '',
      progressPercent: null,
      downloadBytes: null,
      runtimeBundled: true,
      actions: [],
    }),
    updateTranscriptionEnginePreferences,
    saveTranscriptionEnginePreferences: () => {},
    syncWhisperPreferencesToControls: () => {},
    renderRecordingEngineControls: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext([
    extractBalancedSource(appSource, 'function persistTranscriptionEnginePreferences('),
    extractBalancedSource(appSource, 'function renderTranscriptionEngineSettings() {'),
    extractBalancedSource(appSource, 'async function refreshWhisperModelStatus() {'),
  ].join('\n'), ctx);

  // Switch rapidly: small -> medium -> large-v3
  ctx.persistTranscriptionEnginePreferences({ whisper: { modelSize: 'medium' } });
  ctx.persistTranscriptionEnginePreferences({ whisper: { modelSize: 'large-v3' } });

  // Latest selection (large-v3) resolves first as downloaded: true
  deferredByModel.get('large-v3')[0].resolve({ downloaded: true, modelSize: 'large-v3' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.whisperModelCheckedSize, 'large-v3');
  assert.equal(ctx.whisperModelDownloaded, true);
  assert.match(nodes.get('whisper-model-status-text').textContent, /Large v3 model is ready/i);

  // Stale medium response resolves/rejects late -> must be ignored completely
  deferredByModel.get('medium')[0].reject(new Error('stale medium check failed'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.whisperModelCheckedSize, 'large-v3');
  assert.equal(ctx.whisperModelDownloaded, true);
  assert.equal(ctx.whisperModelOperationError, '');
  assert.equal(nodes.get('whisper-model-operation-error').hidden, true);
});

test('getCachedDistributionMode does not cache direct fallback on IPC rejection and preserves missing-API fallback', async () => {
  let calls = 0;
  let shouldReject = true;
  const ctx = {
    cachedDistributionMode: null,
    distributionModePromise: null,
    window: {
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
  const recovered = await ctx.getCachedDistributionMode();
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
