'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const { ROOT, readUtf8 } = require('./source-scan-helpers');

const source = readUtf8(path.join(ROOT, 'src/renderer/app.js')).replace(/\r\n/g, '\n');
const initSource = source.slice(source.indexOf('async function init() {'), source.indexOf('// First-time setup: Download model with progress UI'));

async function runStartup({ mode, accept = false, downloaded = false, modeError = false } = {}) {
  const calls = [];
  const api = {
    warmUpAudioSystem: async () => {},
    checkModelDownloaded: async () => ({ downloaded }),
  };
  if (mode !== undefined || modeError) {
    api.getDistributionMode = async () => {
      calls.push('mode');
      if (modeError) throw new Error('unavailable');
      return mode;
    };
  }
  const context = {
    window: { electronAPI: api, confirm: (message) => { calls.push(['confirm', message]); return accept; } },
    document: { getElementById: () => null },
    statusText: {}, recordingState: 'initializing', isInitializing: true,
    recordingHydrated: true, startupCudaCheckPromise: null,
    setRecordingState: (state) => { context.recordingState = state; },
    checkGPUStatus: async () => {}, loadSettings: () => ({}),
    resolveTranscriptionPolicy: () => null,
    normalizeTranscriptionEnginePreferences: () => ({ preferences: { activeEngine: 'whisper', whisper: { modelSize: 'small' } } }),
    addLog: () => {}, showFirstTimeSetup: async (model) => calls.push(['download', model]),
    loadAudioDevices: async () => calls.push('audio'),
    ensureRecordingHydration: async () => calls.push('hydration'),
    loadMeetingHistory: async () => {}, renderActivityList: () => {},
    refreshHomeAiAddonPrompt: async () => {}, refreshIdleStatusPill: () => {},
    console: { log: () => {}, warn: () => {}, error: (error) => { throw error; } },
    setTimeout: () => {},
  };
  vm.createContext(context);
  vm.runInContext(initSource, context);
  await context.init();
  return { calls, state: context.recordingState };
}

for (const scenario of [
  { name: 'Store accepted', mode: { distributionMode: 'store', isStoreBuild: true }, accept: true, prompt: true, download: true },
  { name: 'Store declined', mode: { distributionMode: 'store', isStoreBuild: true }, prompt: true, download: false },
  { name: 'direct', mode: { distributionMode: 'direct', isStoreBuild: false }, prompt: false, download: true },
  { name: 'unavailable API', prompt: true, download: false },
  { name: 'failed API', modeError: true, prompt: true, download: false },
  { name: 'installed model', mode: { distributionMode: 'store', isStoreBuild: true }, downloaded: true, prompt: false, download: false },
]) {
  test(`startup model consent: ${scenario.name}`, async () => {
    const { calls, state } = await runStartup(scenario);
    assert.equal(calls.some((call) => Array.isArray(call) && call[0] === 'confirm'), scenario.prompt);
    assert.equal(calls.some((call) => Array.isArray(call) && call[0] === 'download'), scenario.download);
    assert.ok(calls.includes('audio'));
    assert.ok(calls.includes('hydration'));
    assert.equal(state, 'idle');
    if (scenario.downloaded) assert.ok(!calls.includes('mode'));
  });
}

test('Store dismissed startup consent stays idle without silent download and recovers via Settings download', async () => {
  let downloaded = false;
  const downloadCalls = [];
  const confirms = [];
  const whisperNodes = new Map([
    ['parakeet-engine-row', { classList: { toggle() {} } }],
    ['use-parakeet-engine-toggle', { checked: false, disabled: false }],
    ['parakeet-status-text', { textContent: '' }],
    ['whisper-preferences-summary', { textContent: '' }],
    ['whisper-model-status-text', { hidden: true, textContent: '' }],
    ['whisper-model-operation-error', { hidden: true, textContent: '' }],
    ['whisper-model-actions', { hidden: true }],
    ['whisper-model-download-btn', { hidden: false, disabled: false, textContent: '' }],
    ['whisper-model-recheck-btn', { disabled: false }],
  ]);
  const api = {
    warmUpAudioSystem: async () => {},
    getDistributionMode: async () => ({ distributionMode: 'store', isStoreBuild: true }),
    checkModelDownloaded: async (modelSize) => ({ downloaded, modelSize }),
    downloadModel: async (modelSize) => {
      downloadCalls.push(modelSize);
      downloaded = true;
      return { success: true };
    },
  };
  const extractBalanced = (marker) => {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, marker);
    const open = source.indexOf('{', source.indexOf(') {', start));
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    assert.fail(`unbalanced ${marker}`);
    return '';
  };
  const context = {
    window: {
      electronAPI: api,
      confirm: (message) => {
        confirms.push(message);
        return false;
      },
    },
    document: { getElementById: (id) => whisperNodes.get(id) || null },
    statusText: {},
    recordingState: 'initializing',
    isInitializing: true,
    recordingHydrated: true,
    startupCudaCheckPromise: null,
    cachedDistributionMode: { distributionMode: 'store', isStoreBuild: true },
    transcriptionEnginePreferences: { schemaVersion: 1, activeEngine: 'whisper', whisper: { language: 'en', modelSize: 'small' } },
    languageSelect: { options: [{ value: 'en', textContent: 'English' }] },
    modelSelect: { options: [{ value: 'small', textContent: 'Small' }] },
    parakeetEngineStatus: { status: 'not-installed', bundledRuntime: true },
    parakeetEngineOperation: null,
    parakeetSetupProgress: null,
    parakeetEngineOperationError: '',
    parakeetEngineSettingsBusy: false,
    parakeetSetupCancelRequested: false,
    whisperModelDownloaded: null,
    whisperModelCheckedSize: null,
    whisperModelSetupBusy: false,
    whisperModelOperationError: '',
    ACTIVE_PARAKEET_UI_STATES: new Set(['downloading', 'verifying', 'waiting-for-validation', 'validating']),
    formatBytes: (n) => `${n} B`,
    buildParakeetSettingsView: () => ({
      state: 'not-installed',
      statusLabel: 'Not set up',
      statusText: 'Download Parakeet',
      progressText: '',
      progressPercent: null,
      downloadBytes: null,
      runtimeBundled: true,
      activeUnavailable: false,
      actions: [],
    }),
    setRecordingState: (state) => { context.recordingState = state; },
    checkGPUStatus: async () => {},
    loadSettings: () => ({}),
    resolveTranscriptionPolicy: () => null,
    normalizeTranscriptionEnginePreferences: () => ({ preferences: context.transcriptionEnginePreferences }),
    addLog: () => {},
    showFirstTimeSetup: async (modelSize) => api.downloadModel(modelSize),
    loadAudioDevices: async () => {},
    ensureRecordingHydration: async () => {},
    loadMeetingHistory: async () => {},
    renderActivityList: () => {},
    refreshHomeAiAddonPrompt: async () => {},
    refreshIdleStatusPill: () => {},
    console: { log: () => {}, warn: () => {}, error: (err) => { throw err; } },
    setTimeout: () => {},
  };
  vm.createContext(context);
  vm.runInContext([
    initSource,
    extractBalanced('function renderTranscriptionEngineSettings() {'),
    extractBalanced('async function refreshWhisperModelStatus() {'),
    extractBalanced('async function downloadSelectedWhisperModel() {'),
  ].join('\n'), context);

  // 1. User dismisses startup Whisper consent on Store build
  await context.init();
  assert.equal(confirms.length, 1);
  assert.equal(downloadCalls.length, 0);
  assert.equal(context.recordingState, 'idle');

  // 2. Settings shows Whisper Small is not downloaded yet and offers explicit download
  await context.refreshWhisperModelStatus();
  assert.equal(whisperNodes.get('whisper-model-actions').hidden, false);
  assert.match(whisperNodes.get('whisper-model-status-text').textContent, /not downloaded yet/i);
  assert.equal(downloadCalls.length, 0);

  // 3. Explicit Settings download completes and marks Whisper ready
  await context.downloadSelectedWhisperModel();
  assert.deepEqual(downloadCalls, ['small']);
  assert.equal(downloaded, true);
  assert.equal(whisperNodes.get('whisper-model-actions').hidden, true);
  assert.match(whisperNodes.get('whisper-model-status-text').textContent, /Small model is ready/i);
});
