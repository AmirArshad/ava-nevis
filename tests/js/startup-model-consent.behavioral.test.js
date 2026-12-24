'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const { ROOT, readUtf8 } = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');

const source = readAppSource();

function extractBalanced(marker) {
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
}

// H-2: Parakeet v3 is the only engine. Startup never prompts for, checks or
// starts a model download; setup is an explicit action in Settings.
for (const mode of [
  { distributionMode: 'store', isStoreBuild: true },
  { distributionMode: 'direct', isStoreBuild: false },
  undefined,
]) {
  test(`startup never prompts for or starts a model download (${mode ? mode.distributionMode : 'no distribution API'})`, async () => {
    const calls = [];
    const api = {
      warmUpAudioSystem: async () => {},
      checkModelDownloaded: async () => { calls.push('check-model'); return { downloaded: false }; },
      downloadModel: async () => { calls.push('download'); },
      setupTranscriptionEngine: async () => { calls.push('parakeet-setup'); },
    };
    if (mode) api.getDistributionMode = async () => mode;
    const context = {
      window: { electronAPI: api, confirm: (message) => { calls.push(['confirm', message]); return true; } },
      confirm: (message) => { calls.push(['confirm', message]); return true; },
      document: { getElementById: () => null },
      statusText: {}, recordingState: 'initializing', isInitializing: true,
      recordingHydrated: true, startupCudaCheckPromise: null,
      setRecordingState: (state) => { context.recordingState = state; },
      checkGPUStatus: async () => {},
      loadTranscriptionPreferences: () => calls.push('preferences'),
      addLog: () => {},
      loadAudioDevices: async () => calls.push('audio'),
      ensureRecordingHydration: async () => calls.push('hydration'),
      loadMeetingHistory: async () => {}, renderActivityList: () => {},
      fillRecordingLanguagesOnce: async () => calls.push('recording-languages'),
      refreshHomeAiAddonPrompt: async () => {}, refreshIdleStatusPill: () => {},
      readQwenStatusForPrompts: () => calls.push('qwen-status'),
      console: { log: () => {}, warn: () => {}, error: (error) => { throw error; } },
      setTimeout: () => {},
    };
    vm.createContext(context);
    vm.runInContext(extractBalanced('async function init() {'), context);
    await context.init();
    assert.deepEqual(calls.filter((call) => Array.isArray(call) || /download|check-model|setup/.test(call)), []);
    assert.ok(calls.indexOf('preferences') < calls.indexOf('audio'), 'preferences load before devices');
    assert.ok(calls.includes('hydration'));
    assert.ok(calls.includes('qwen-status'));
    assert.ok(calls.indexOf('preferences') < calls.indexOf('recording-languages'), 'the first fill reads loaded settings');
    assert.equal(context.recordingState, 'idle');
  });
}

test('the Whisper first-run download flow is gone from the renderer (H-2)', () => {
  const html = readUtf8(path.join(ROOT, 'src/renderer/index.html'));
  assert.doesNotMatch(source, /showFirstTimeSetup|checkModelDownloaded|downloadModel\(|ftue-modal/);
  assert.doesNotMatch(html, /id="ftue-modal"|Whisper transcription model/);
});
