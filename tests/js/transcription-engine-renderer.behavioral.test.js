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
  assert.match(html, /title="Parakeet v3 detects the language automatically\."/);
  assert.match(html, /New recordings start with this choice\. Parakeet v3 detects the language automatically\./);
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

