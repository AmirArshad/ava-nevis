'use strict';

// Main as the first set-up sees it. The scenario of the run is in sessionStorage, so a reload is a restart of the app
// with the same settings. A set-up that hangs ends only when it is cancelled.

const { factsOf, facts: allFacts, part } = require('./download-facts-fixtures');

const scenario = JSON.parse(sessionStorage.getItem('scenario') || '{}');
if (!sessionStorage.getItem('started')) localStorage.clear();
sessionStorage.setItem('started', '1');

const MB = 1e6;
const installed = new Set(JSON.parse(localStorage.getItem('fake-installed') || '[]'));
const setups = [];
/** With `saves` in the scenario a stopped Parakeet download keeps this much. */
let saved = 0;
const hanging = new Map();
const hangingModels = new Map();
const listeners = [];
const sizes = { 'parakeet-tdt-0.6b-v3': 669 * MB, 'qwen3-asr-0.6b': 1009 * MB, 'qwen3-asr-1.7b': 2200 * MB };
const sizeOf = (id) => sizes[id] || 38 * MB;
const isStore = scenario.isStore === true;
const platform = scenario.platform || 'linux';
const arch = scenario.arch || 'x64';

/** Every TinyASR model fetches the same voice detection with it, so it is 2 of its MB. */
const modelFacts = (id) => (id.startsWith('tinyasr-')
  ? allFacts({ totalBytes: sizeOf(id), parts: [part({ bytes: sizeOf(id) - 2 * MB }), part({ kind: 'vad', bytes: 2 * MB })] })
  : factsOf(sizeOf(id)));
const broken = new Set(scenario.broken || []);
const model = (id) => ({
  id, installed: installed.has(id) || broken.has(id), ready: installed.has(id) && !broken.has(id),
  status: broken.has(id) && !installed.has(id) ? 'repair-required' : (installed.has(id) ? 'ready' : 'not-installed'),
  needsRepair: broken.has(id) && !installed.has(id),
  downloadFacts: modelFacts(id), requiredFreeBytes: installed.has(id) ? 0 : sizeOf(id) + 100 * MB,
  modelBytes: sizeOf(id), fit: { status: 'fits' },
});
const adapter = (adapterId, device) => ({
  adapterId, device, downloadBytes: sizeOf('parakeet-tdt-0.6b-v3'), downloadFacts: factsOf(sizeOf('parakeet-tdt-0.6b-v3'), saved ? { savedBytes: saved } : {}),
  requiredFreeBytes: sizeOf('parakeet-tdt-0.6b-v3') + 500 * MB,
});
const chosenAdapter = () => {
  const stored = JSON.parse(localStorage.getItem('avanevis-settings') || '{}').parakeet?.adapterId;
  return stored || (platform === 'darwin' ? 'mlx-1' : 'cpu-1');
};

function engineStatus({ engine = 'parakeet', adapterId } = {}) {
  if (engine === 'qwen3-asr') {
    if (isStore) return { ok: true, engine, status: 'unsupported', supported: false, code: 'STORE_RUNTIME_DOWNLOAD_DISABLED', models: [] };
    const models = ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'].map(model);
    return { ok: true, engine, status: models.some((item) => item.ready) ? 'ready' : 'not-installed', supported: true, device: 'cpu', models };
  }
  if (engine === 'tinyasr') {
    const ids = ['tinyasr-fa', 'tinyasr-zh', 'tinyasr-pl-cs-sk', 'tinyasr-ja'];
    if ((scenario.unknown || []).includes('tinyasr')) return { ok: false, engine, status: 'unknown', models: [] };
    return { ok: true, engine, status: 'not-installed', supported: true, models: ids.map(model) };
  }
  const id = 'parakeet-tdt-0.6b-v3';
  const adapters = platform === 'darwin' ? [adapter('mlx-1', 'metal')] : [adapter('cpu-1', 'cpu'), adapter('cuda-1', 'cuda')];
  const chosen = adapters.find((item) => item.adapterId === (adapterId || chosenAdapter())) || adapters[0];
  return {
    ok: true, engine: 'parakeet', status: installed.has(id) ? 'ready' : 'not-installed', installed: installed.has(id), supported: true,
    adapterId: chosen.adapterId, device: chosen.device, availableAdapters: adapters, downloadBytes: chosen.downloadBytes,
    downloadFacts: installed.has(id) ? null : chosen.downloadFacts, requiredFreeBytes: installed.has(id) ? 0 : chosen.requiredFreeBytes,
  };
}

async function setup(request) {
  const id = request.modelId || 'parakeet-tdt-0.6b-v3';
  setups.push({ id, operation: request.operation || 'install', adapterId: request.adapterId });
  if ((scenario.hang || []).includes(id)) {
    return new Promise((resolve) => {
      hanging.set(request.engine || 'parakeet', resolve);
      hangingModels.set(request.engine || 'parakeet', { id, request });
      // Main reports progress, with the ID that a cancel names.
      setTimeout(() => listeners.forEach((listener) => listener({
        engine: request.engine || 'parakeet', operationId: 'op-1', operation: 'install', modelId: id, phase: 'downloading',
        downloadedBytes: 43, totalBytes: 100, percent: 43,
      })), 50);
    });
  }
  if ((scenario.fail || []).includes(id)) {
    return { ok: false, code: 'TINYASR_RUNTIME_INVALID', message: 'Download failed: could not connect to the download server. Check your connection and try again.' };
  }
  installed.add(id);
  localStorage.setItem('fake-installed', JSON.stringify([...installed]));
  return { ...engineStatus(request), ok: true, status: 'ready' };
}

// ---- The two add-ons. `addons` of the scenario: 'hang' or 'fail' by feature. ----

const addonsDone = new Set(JSON.parse(localStorage.getItem('fake-addons') || '[]'));
const addonCalls = [];
const addonHanging = new Map();
const supported = scenario.noAddons !== true;

function aiStatus() {
  const availability = supported ? { supported: true } : { supported: false, reason: 'No compatible NVIDIA GPU was found.' };
  const state = (id) => (addonsDone.has(id) ? { status: 'ready', setupComplete: true } : { status: 'notConfigured', setupComplete: false });
  return {
    features: {
      diarization: { ...state('diarization'), cliPresent: true, availability, storage: { downloadFacts: factsOf(33 * MB) } },
      summary: { ...state('summary'), availability },
    },
    summaryLibrary: {
      defaultModelId: 'qwen3.5-9b',
      models: [{
        modelId: 'qwen3.5-9b', modelName: 'Qwen3.5 9B', tier: 'balanced', recommended: true,
        installed: addonsDone.has('summary'), ...state('summary'), fit: { status: 'fits' }, downloadFacts: factsOf(5681 * MB),
      }],
    },
  };
}

async function setupAddon(feature) {
  addonCalls.push(feature);
  if (scenario.addons?.[feature] === 'hang') return new Promise((resolve) => { addonHanging.set(feature, resolve); });
  if (scenario.addons?.[feature] === 'fail') throw new Error('Download failed: could not connect to the download server.');
  addonsDone.add(feature);
  localStorage.setItem('fake-addons', JSON.stringify([...addonsDone]));
  return aiStatus().features[feature];
}

/** Ends a set-up that hangs: well, or as main refuses it. */
function end(engine, code = '') {
  const { id, request } = hangingModels.get(engine);
  if (!code) {
    installed.add(id);
    localStorage.setItem('fake-installed', JSON.stringify([...installed]));
  }
  hanging.get(engine)(code ? { ok: false, code, message: 'Download failed: could not connect to the download server.' } : { ...engineStatus(request), ok: true, status: 'ready' });
  hanging.delete(engine);
  listeners.forEach((listener) => listener({ engine, operationId: 'op-1', operation: 'install', modelId: id, phase: code ? 'error' : 'completed', ...(code ? { code } : {}) }));
  // The next set-up of this model ends by itself.
  scenario.hang = (scenario.hang || []).filter((other) => other !== id);
}

/** A Store build with an NVIDIA card and none of NVIDIA's own software. */
const missing = { ready: false, status: 'missing_cuda_toolkit' };
const storeCuda = scenario.storeCuda ? {
  overallStatus: 'missing_components',
  driver: { available: true, driverVersion: '590.00', gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9' },
  cudnn9: { found: false },
  backends: { speakrs: { ready: true }, llamaCpp: { ...missing, code: 'MISSING_CUDA_TOOLKIT', cudaMajor: 13 }, parakeetGpu: { ...missing, code: 'MISSING_CUDA_13', guidance: 'Install CUDA 13.' } },
} : null;

const api = {
  fake: { setups: () => setups, installed: () => [...installed], addonCalls: () => addonCalls, end },
  getAiAddonStatus: async () => aiStatus(),
  setupDiarization: () => setupAddon('diarization'),
  setupSummaryModel: () => setupAddon('summary'),
  onAiAddonProgress: () => () => {},
  getSystemInfo: async () => ({ app: '0', electron: '0', python: '0', systemLanguages: scenario.systemLanguages || ['en-US'] }),
  getPlatform: async () => platform,
  getArch: async () => arch,
  getDistributionMode: async () => ({ distributionMode: isStore ? 'store' : 'direct', isStoreBuild: isStore }),
  checkGPU: async () => (scenario.gpu ? { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9', driverVersion: scenario.driver || '590.00' } : { hasGPU: false }),
  recheckSystemCuda: async () => storeCuda,
  getFreeDiskSpace: async () => ({ success: true, availableBytes: scenario.freeBytes ?? 50e9 }),
  getTranscriptionEngineStatus: async (options) => engineStatus(options),
  setupTranscriptionEngine: setup,
  onTranscriptionEngineSetupProgress: (listener) => { listeners.push(listener); return () => {}; },
  cancelTranscriptionEngineSetup: async ({ engine = 'parakeet' } = {}) => {
    if (scenario.saves) saved = scenario.saves;
    hanging.get(engine)?.({ ok: false, code: `${engine === 'tinyasr' ? 'TINYASR' : engine === 'qwen3-asr' ? 'QWEN3_ASR' : 'PARAKEET'}_SETUP_CANCELLED`, message: 'Cancelled.' });
    hanging.delete(engine);
    listeners.forEach((listener) => listener({ engine, operationId: 'op-1', operation: 'install', phase: 'cancelled' }));
    return { ok: true };
  },
  getActiveDownloadsState: async () => ({ items: [] }),
  listMeetings: async () => [],
  // Without a microphone the app asks on macOS for permission, in a dialog that nobody can answer in a hidden window.
  getAudioDevices: async () => ({ inputs: [{ id: 'mic-1', name: 'USB microphone', ...(scenario.rate ? { sample_rate: scenario.rate } : {}) }], loopbacks: [] }),
};
window.electronAPI = new Proxy(api, {
  get(target, key) {
    if (key in target) return target[key];
    if (typeof key === 'string' && key.startsWith('on')) return () => () => {};
    return async () => ({});
  },
});
