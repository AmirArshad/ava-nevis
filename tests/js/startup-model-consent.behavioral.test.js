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
