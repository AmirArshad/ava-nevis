'use strict';

// Main as the languages page sees it: every engine answered, a removal that succeeds, set-ups that never end.

const tinyModel = (id, ready) => ({ id, installed: ready, ready, modelBytes: 38000000, status: ready ? 'ready' : 'not-installed' });
const statuses = {
  parakeet: { ok: true, status: 'ready', installed: true, device: 'cpu', adapterId: 'cpu-1', storageBytes: 669000000 },
  'qwen3-asr': { ok: true, status: 'ready', supported: true, models: [{ id: 'qwen3-asr-0.6b', installed: true, ready: true, modelBytes: 1e9 }] },
  tinyasr: { ok: true, status: 'ready', supported: true, models: [tinyModel('tinyasr-fa', true), tinyModel('tinyasr-pl-cs-sk', false)] },
};
localStorage.clear();
localStorage.setItem('avanevis-settings', JSON.stringify({
  recordingLanguages: ['en', 'fa', 'nn', 'uz-Cyrl', 'ckb'], usualLanguage: 'en', languageModels: {}, onboardingCompleted: true, hasRecordedBefore: true,
}));
const removed = [];
const api = {
  removedModels: () => removed,
  getSystemInfo: async () => ({ app: '0', electron: '0', python: '0' }),
  getDistributionMode: async () => ({ distributionMode: 'direct', isStoreBuild: false }),
  getTranscriptionEngineStatus: async (options) => statuses[options.engine || 'parakeet'],
  removeTranscriptionEngine: async (options) => { removed.push(options.modelId || options.engine); return { ok: true }; },
  getActiveDownloadsState: async () => ({ items: [] }),
  listMeetings: async () => [],
  // Without a microphone the app asks on macOS for permission, in a dialog that nobody can answer in a hidden window.
  getAudioDevices: async () => ({ inputs: [{ id: 'mic-1', name: 'Test microphone' }], loopbacks: [] }),
};
window.electronAPI = new Proxy(api, {
  get(target, key) {
    if (key in target) return target[key];
    if (typeof key === 'string' && key.startsWith('on')) return () => () => {};
    return async () => ({});
  },
});
