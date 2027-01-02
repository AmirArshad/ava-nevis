'use strict';

// Main after an update from v0.5.5. What is on the "disk" is in localStorage, so a reload is a new start of the app from
// what is stored. `scenario.stopAt` hangs at one step, and the test reloads there: the app was ended at that point.

const { facts: allFacts, part } = require('./download-facts-fixtures');

// The page looks every 1.5 s whether the window may open. Here it looks every 0.1 s, so that a test which shows that
// nothing opens does not wait for seconds. The fixture fails when the page's figure is no longer the one replaced here.
const realSetInterval = window.setInterval.bind(window);
window.setInterval = (run, ms, ...rest) => realSetInterval(run, ms === 1500 ? 100 : ms, ...rest);

const scenario = JSON.parse(sessionStorage.getItem('scenario') || '{}');
if (!sessionStorage.getItem('started')) {
  localStorage.clear();
  localStorage.setItem('avanevis-settings', JSON.stringify(scenario.settings || {}));
  localStorage.setItem('fake', JSON.stringify({ installed: scenario.installed || [], broken: scenario.broken || [], calls: [], languageCheck: scenario.languageCheck || 'ready' }));
}
sessionStorage.setItem('started', '1');

const MB = 1e6;
const disk = JSON.parse(localStorage.getItem('fake'));
const write = () => localStorage.setItem('fake', JSON.stringify(disk));
const call = (name) => { disk.calls.push(name); write(); };
const has = (list, id) => disk[list].includes(id);
const drop = (list, id) => { disk[list] = disk[list].filter((item) => item !== id); };
const live = { queue: scenario.queue || 0, seq: 1, stopAt: scenario.stopAt || '', fail: scenario.fail || [], unknown: scenario.unknown || [], hang: scenario.hang || [], hanging: null, rejects: scenario.rejects || [], write: scenario.write || '' };
const CHECK = 'language-detector';
let startsNow = () => {};
const started = scenario.waits ? new Promise((resolve) => { startsNow = resolve; }) : null;
const forever = () => new Promise(() => {});
const listeners = { setup: [], queue: [] };
const isStore = scenario.isStore === true;
const PARAKEET = 'parakeet-tdt-0.6b-v3';
const sizes = { cpu: 669 * MB, cuda: 4085 * MB, 'qwen3-asr-0.6b': 1009 * MB, 'qwen3-asr-1.7b': 1653 * MB };
const sizeOf = (id) => sizes[id] || 38 * MB;
/** The two files of the language check: 5.8 MB, brought by every set-up of a model. */
const checkPart = () => part({ kind: 'language', bytes: 5.8 * MB });
const describeCheck = () => {
  const isNeeded = ['not-installed', 'repair-required'].includes(disk.languageCheck);
  return { status: disk.languageCheck, downloadFacts: isNeeded ? allFacts({ totalBytes: 5.8 * MB, parts: [checkPart()] }) : null, requiredFreeBytes: isNeeded ? 15 * MB : 0 };
};
const factsOf = (id) => allFacts({ totalBytes: sizeOf(id), parts: [part({ bytes: sizeOf(id) })] });

const model = (id) => ({
  id, installed: has('installed', id) || has('broken', id), ready: has('installed', id), needsRepair: has('broken', id),
  status: has('broken', id) ? 'repair-required' : (has('installed', id) ? 'ready' : 'not-installed'),
  downloadFacts: factsOf(id), requiredFreeBytes: sizeOf(id) + 20 * MB, modelBytes: sizeOf(id), fit: { status: 'fits' },
});

async function engineStatus({ engine = 'parakeet', adapterId, device } = {}) {
  if (live.rejects.includes(engine)) throw new Error('The status could not be read.');
  if (live.unknown.includes(engine)) return { ok: false, engine, status: 'unknown', models: engine === 'parakeet' ? undefined : [] };
  if (engine === 'qwen3-asr') {
    if (isStore) return { ok: true, engine, status: 'unsupported', supported: false, code: 'STORE_RUNTIME_DOWNLOAD_DISABLED', models: [] };
    if (live.stopAt === 'removed' && disk.calls.some((name) => name.startsWith('remove '))) return forever();
    return { ok: true, engine, status: 'ready', supported: true, device: 'cpu', models: ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'].map(model) };
  }
  if (engine === 'tinyasr') {
    if (live.stopAt === 'checked' && has('installed', 'tinyasr-fa')) return forever();
    return { ok: true, engine, status: 'not-installed', supported: true, models: ['tinyasr-fa', 'tinyasr-ar', 'tinyasr-zh'].map(model), languageCheck: describeCheck() };
  }
  const adapters = [['cpu-1', 'cpu'], ['cuda-1', 'cuda']].map(([id, kind]) => ({ adapterId: id, device: kind, downloadFacts: factsOf(kind) }));
  const stored = JSON.parse(localStorage.getItem('avanevis-settings') || '{}').parakeet?.adapterId;
  const chosen = adapters.find((item) => item.adapterId === (adapterId || stored)) || adapters.find((item) => item.device === device) || adapters[0];
  const state = has('broken', chosen.device) ? 'repair-required' : (has('installed', chosen.device) ? 'ready' : 'not-installed');
  return {
    ok: true, engine: 'parakeet', modelId: PARAKEET, status: state, installed: state !== 'not-installed', supported: true, availableAdapters: adapters,
    adapterId: chosen.adapterId, device: chosen.device, downloadFacts: state === 'ready' ? null : chosen.downloadFacts, requiredFreeBytes: sizeOf(chosen.device) + 500 * MB,
  };
}

function finish(id) {
  drop('broken', id);
  if (!has('installed', id)) disk.installed.push(id);
  write();
}

async function setup(request) {
  const id = request.engine === 'parakeet' ? { 'cuda-1': 'cuda' }[request.adapterId] || 'cpu' : request.modelId;
  call(`${request.operation || 'install'} ${id}`);
  if (live.stopAt === `setup ${id}` || live.hang.includes(id)) {
    setTimeout(() => listeners.setup.forEach((listener) => listener({
      engine: request.engine, operationId: 'op-1', operation: request.operation, modelId: request.modelId, phase: 'downloading', downloadedBytes: 43, totalBytes: 100, percent: 43,
    })), 40);
    await new Promise((resolve) => { live.hanging = resolve; });
  }
  if (live.fail.includes(id)) return { ok: false, modelId: request.modelId, code: 'DOWNLOAD_FAILED', message: 'Download failed: could not connect to the download server. Check your connection and try again.' };
  disk.languageCheck = 'ready';
  if (id === CHECK) write();
  else finish(id);
  listeners.setup.forEach((listener) => listener({ engine: request.engine, operationId: 'op-1', operation: request.operation, modelId: request.modelId, phase: 'completed', percent: 100 }));
  return { ok: true, status: 'ready' };
}

async function removeEngine({ engine, modelId, adapterId }) {
  const id = engine === 'parakeet' ? { 'cuda-1': 'cuda' }[adapterId] || 'cpu' : modelId;
  if (live.stopAt === 'stored') return forever();
  if (live.queue || live.refuse) return { ok: false, code: 'QWEN3_ASR_SETUP_BUSY', message: 'Wait for active transcription or setup work to finish before removing it.' };
  drop('installed', id);
  drop('broken', id);
  call(`remove ${id}`);
  return { ok: true };
}

const summaryModels = ['qwen3.5-9b', 'gemma-4-12b', 'qwen3.5-4b'];
const summaryNames = { 'qwen3.5-9b': 'Qwen3.5 9B', 'gemma-4-12b': 'Gemma 4 12B', 'qwen3.5-4b': 'Qwen3.5 4B' };
function aiStatus() {
  const runtime = allFacts({ totalBytes: 18 * MB, parts: [part({ kind: 'runtime', bytes: 18 * MB })] });
  const summary = (id) => {
    const outdated = has('broken', id);
    const installed = outdated || has('installed', id);
    return {
      modelId: id, modelName: summaryNames[id], installed, setupComplete: installed, status: installed ? 'ready' : 'notConfigured', modelWeightsValid: installed,
      runtimeOutdated: outdated, repairAvailable: true, remainingModelDownloadBytes: 0, downloadFacts: outdated ? runtime : null, peakFreeBytes: outdated ? 60 * MB : 0, fit: { status: 'fits' },
    };
  };
  const speakers = has('broken', 'speakers') ? { status: 'error', error: 'A file is missing.' } : { status: has('installed', 'speakers') ? 'ready' : 'notConfigured' };
  return {
    features: {
      diarization: { ...speakers, cliPresent: true, setupComplete: speakers.status === 'ready', availability: { supported: true }, storage: { downloadFacts: factsOf('speakers') } },
      summary: { status: 'ready', setupComplete: true, availability: { supported: true } },
    },
    summaryLibrary: { defaultModelId: 'qwen3.5-9b', models: summaryModels.map(summary) },
  };
}

async function repairSummary({ modelId }) {
  call(`repair ${modelId}`);
  if (live.stopAt === `setup ${modelId}`) return forever();
  // The software is shared: one repair brings it for all of them.
  for (const id of [...disk.broken].filter((item) => summaryModels.includes(item))) finish(id);
  return aiStatus();
}

const api = {
  fake: {
    disk: () => disk,
    live,
    setQueue(count) {
      live.queue = count;
      live.seq += 1;
      listeners.queue.forEach((listener) => listener(queueState()));
    },
    release: () => live.hanging?.(),
    /** With `scenario.waits` the page does not look for updates before this: what must stand in its way comes first. */
    go: () => startsNow(),
  },
  getSystemInfo: async () => (await started, { app: scenario.version || '0.5.6', systemLanguages: ['en-US'] }),
  getPlatform: async () => 'linux',
  getArch: async () => 'x64',
  getDistributionMode: async () => ({ distributionMode: isStore ? 'store' : 'direct', isStoreBuild: isStore }),
  checkGPU: async () => (scenario.gpu ? { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9', driverVersion: '590.00' } : { hasGPU: false }),
  getFreeDiskSpace: async () => {
    if (live.holdSpace) await new Promise((resolve) => { live.hanging = resolve; });
    return { success: true, availableBytes: scenario.freeBytes ?? 50e9 };
  },
  writeSettingsNow: async () => {
    if (live.write === 'fails') throw new Error('The settings could not be written.');
    if (live.write === 'hangs') return forever();
    call('settings written');
    return { ok: true };
  },
  getAiAddonStatus: async () => {
    if (live.rejects.includes('ai')) throw new Error('The status could not be read.');
    return aiStatus();
  },
  setupDiarization: async () => {
    call('repair speakers');
    if (live.hang.includes('speakers')) await new Promise((resolve) => { live.hanging = resolve; });
    finish('speakers');
    return aiStatus();
  },
  setupSummaryModel: repairSummary,
  removeDiarizationSetup: async () => { drop('broken', 'speakers'); call('remove speakers'); return {}; },
  removeSummaryModel: async ({ modelId, replacementModelId }) => {
    // Main's rule: the main model goes last, or somebody says which one follows it.
    const others = summaryModels.filter((id) => id !== modelId && (has('broken', id) || has('installed', id)));
    if (modelId === summaryModels[0] && others.length > 1 && !replacementModelId) throw new Error('Choose a replacement default before removing this model.');
    drop('broken', modelId);
    drop('installed', modelId);
    call(`remove ${modelId}`);
    return {};
  },
  getTranscriptionEngineStatus: engineStatus,
  setupTranscriptionEngine: setup,
  removeTranscriptionEngine: removeEngine,
  onTranscriptionEngineSetupProgress: (listener) => { listeners.setup.push(listener); return () => {}; },
  onTranscriptionQueueState: (listener) => { listeners.queue.push(listener); return () => {}; },
  getTranscriptionQueueState: async () => queueState(),
  getActiveDownloadsState: async () => ({ items: [] }),
  listMeetings: async () => [],
  getAudioDevices: async () => ({ inputs: [{ id: 'mic-1', name: 'Test microphone' }], loopbacks: [] }),
};
function queueState() {
  return { seq: live.seq, busyCount: live.queue, activeMeetingId: null, waitingForUser: [], jobs: live.queue ? [{ meetingId: 'm1', status: 'transcribing', title: 'Test' }] : [] };
}
window.electronAPI = new Proxy(api, {
  get(target, key) {
    if (key in target) return target[key];
    if (typeof key === 'string' && key.startsWith('on')) return () => () => {};
    return async () => ({});
  },
});
