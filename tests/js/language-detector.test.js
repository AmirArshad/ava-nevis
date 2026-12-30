'use strict';

// The two files of the language check: they come with every set-up and Repair, count in every size, go with the last
// model, and never decide whether a model is ready. The files are made up, the folders and the handlers are real.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { FILES, LOCK, createDownloader, createTinyAsrHome } = require('./tinyasr-install-fixture');
const { setupTinyAsr } = require('../../src/main/tinyasr-setup');
const { createLanguageDetector } = require('../../src/main/language-detector');
const { cleanupEngineSetupLeftovers } = require('../../src/main/transcription/engine-setup-leftovers');
const { describeDownloadFacts } = require('../../src/renderer/download-facts-helpers');
const { describeModelRow } = require('../../src/renderer/language-model-row-helpers');
const { listRemaining, neededBytes } = require('../../src/renderer/onboarding-downloads-helpers');
const { createTinyAsrApp, spawnFakeTranscriber } = require('./tinyasr-app-harness');

const NAMES = ['tinylid.bin', 'silero_vad.onnx'];
const PACKED = NAMES.reduce((sum, name) => sum + FILES.get(name).packed.length, 0);
const UNPACKED = NAMES.reduce((sum, name) => sum + FILES.get(name).bytes.length, 0);
const namesOf = (urls) => urls.map((url) => path.basename(url, '.gz'));
const flip = (bytes) => { const copy = Buffer.from(bytes); copy[20] ^= 1; return copy; };
const READY_FACTS = { totalBytes: 1000, upperBound: false, parts: [{ kind: 'model', bytes: 1000, fileCount: 1, sources: [], licenses: [], licensesConfirmed: true }] };

/** The real handlers. Parakeet and Qwen3-ASR write one file where their models are. */
function openApp(t, { downloader = createDownloader(), home = createTinyAsrHome(t), ...deps } = {}) {
  const models = path.join(home.userDataDir, 'ai-addons', 'models', 'transcription');
  const put = (...parts) => {
    const dir = path.join(models, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'model.bin'), 'model');
  };
  const qwenReady = () => fs.existsSync(path.join(models, 'qwen3-asr'));
  const app = createTinyAsrApp(home, {
    spawnTranscriber: spawnFakeTranscriber,
    detectQwen3AsrCuda13: async () => false,
    detectCpuAvx2SupportImplementation: async () => true,
    setupTinyAsrImplementation: (options) => setupTinyAsr({ ...options, downloader: createDownloader() }),
    setupParakeetImplementation: async () => { put('parakeet', 'revision', 'int8'); return { ok: true, engine: 'parakeet', status: 'ready', storageBytes: 5 }; },
    setupQwen3AsrImplementation: async ({ modelId }) => { put('qwen3-asr', modelId, 'revision'); return { modelId, device: 'cpu' }; },
    removeQwen3AsrImplementation: async () => { fs.rmSync(path.join(models, 'qwen3-asr'), { recursive: true }); return { removedModels: ['qwen3-asr-0.6b'] }; },
    getQwen3AsrStatusImplementation: async () => {
      const ready = qwenReady();
      const status = ready ? 'ready' : 'not-installed';
      const facts = ready ? null : READY_FACTS;
      return { status, supported: true, downloadFacts: facts, models: [{ id: 'qwen3-asr-0.6b', status, ready, modelBytes: 2000, downloadBytes: 1000, requiredFreeBytes: 3000, downloadFacts: facts }] };
    },
    languageDetectorDownloader: downloader,
    ...deps,
  });
  const files = path.join(home.modelsRoot, 'language-detector');
  return {
    ...app, home, models, downloader, files,
    setUp: (engine, more) => app.invoke('setup-transcription-engine', { engine, ...more }),
    status: (engine) => app.invoke('get-transcription-engine-status', { engine }),
    remove: (engine, more) => app.invoke('remove-transcription-engine', { engine, ...more }),
    hasFiles: () => NAMES.every((name) => fs.existsSync(path.join(files, name)) && fs.readFileSync(path.join(files, name)).equals(FILES.get(name).bytes)),
    detector: createLanguageDetector({ getUserDataDir: () => home.userDataDir, getResourcesPath: () => home.resourcesPath, fsModule: fs, downloader }),
  };
}
const ENGINES = [['parakeet', {}], ['qwen3-asr', { modelId: 'qwen3-asr-0.6b' }], ['tinyasr', { modelId: 'tinyasr-fa' }]];

test('a set-up of any engine brings both files, a second one nothing, and a Repair a damaged one', async (t) => {
  for (const [engine, more] of ENGINES) {
    const app = openApp(t);
    assert.equal((await app.setUp(engine, more)).ok, true, engine);
    assert.deepEqual([namesOf(app.downloader.asked), app.hasFiles()], [NAMES, true], engine);
    assert.deepEqual((await app.detector.verify()).sha256, LOCK.languageDetector.sha256);
    await app.setUp(engine, { ...more, operation: 'repair' });
    assert.equal(app.downloader.asked.length, 2, engine);
    fs.writeFileSync(path.join(app.files, 'tinylid.bin'), Buffer.alloc(64));
    await assert.rejects(app.detector.verify());
    await app.setUp(engine, { ...more, operation: 'repair' });
    assert.deepEqual([app.downloader.asked.length, app.hasFiles()], [4, true], engine);
    await app.detector.verify();
    assert.deepEqual(fs.readdirSync(app.home.modelsRoot).filter((name) => name.includes('backup')), []);
    assert.deepEqual(fs.readdirSync(path.join(app.home.userDataDir, 'ai-addons', 'staging', 'tinyasr')), []);
  }
});

test('the last part of every engine says 99 %, so it does not look like a new download', async (t) => {
  for (const [engine, more] of ENGINES) {
    const app = openApp(t, { downloader: createDownloader() });
    await app.setUp(engine, more);
    const last = app.events.filter(([channel]) => channel === 'transcription-engine-setup-progress').map(([, event]) => event)
      .filter(({ phase }) => phase === 'downloading').at(-1);
    assert.equal(last.percent, 99, engine);
    if (engine !== 'parakeet') continue;
    const facts = { totalBytes: 669e6 };
    const row = describeModelRow({
      modelId: 'parakeet-tdt-0.6b-v3', status: { status: 'not-installed', downloadFacts: facts, requiredFreeBytes: 1169e6 },
      setup: { state: 'running', operation: 'install', progress: last },
    });
    assert.equal(row.text, 'Downloading Parakeet v3 · 99%');
    assert.ok(neededBytes(listRemaining([{ row, facts }])) < 520e6, 'the space check counts only what is left');
  }
});

test('the model is ready although this part could not be downloaded, was damaged, or was cancelled', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const broken = {
    offline: () => Object.assign(async () => { throw new Error('offline'); }, { asked: [] }),
    damaged: () => createDownloader({ change: flip }),
  };
  for (const [engine, more] of ENGINES) {
    for (const [word, make] of Object.entries(broken)) {
      const app = openApp(t, { downloader: make() });
      const done = await app.setUp(engine, more);
      const phases = app.events.filter(([channel]) => channel === 'transcription-engine-setup-progress').map(([, { phase }]) => phase);
      assert.deepEqual([done.ok, phases.at(-1), app.hasFiles()], [true, 'completed', false], `${engine} ${word}`);
      assert.equal(fs.existsSync(app.files), false);
    }
    const app = openApp(t, { downloader: async () => { await app.invoke('cancel-transcription-engine-setup', { engine }); throw new Error('cancelled'); } });
    assert.equal((await app.setUp(engine, more)).ok, true, `${engine} cancelled`);
    assert.equal(app.hasFiles(), false);
  }
});

test('a set-up that fails brings nothing, and neither does a check or a status', async (t) => {
  const refuse = async () => { throw new Error('no'); };
  const app = openApp(t, { setupParakeetImplementation: refuse, setupQwen3AsrImplementation: refuse, setupTinyAsrImplementation: refuse });
  for (const [engine, more] of ENGINES) {
    assert.equal((await app.setUp(engine, more)).ok, false);
    await app.status(engine);
    await app.invoke('validate-transcription-engine', { engine, ...more });
  }
  assert.deepEqual([app.downloader.asked, fs.existsSync(app.files)], [[], false]);
});

test('somebody who already has a model is asked for no Repair, and sees what a Repair would fetch', async (t) => {
  const app = openApp(t);
  await app.setUp('qwen3-asr', { modelId: 'qwen3-asr-0.6b' });
  await setupTinyAsr({ ...app.home, modelId: 'tinyasr-fa', downloader: createDownloader(), runSmokeValidation: async () => {} });
  fs.rmSync(app.files, { recursive: true });
  for (const engine of ['qwen3-asr', 'tinyasr']) {
    const { status, models: [first], ...rest } = await app.status(engine);
    const model = engine === 'tinyasr' ? (await app.status(engine)).models.find(({ ready }) => ready) : first;
    assert.deepEqual([status, model.ready, Boolean(model.needsRepair), model.downloadFacts], ['ready', true, false, null], engine);
    assert.deepEqual([model.repairFacts.totalBytes, rest.repairFacts.totalBytes], [PACKED, PACKED], engine);
    assert.equal(model.modelBytes, engine === 'tinyasr' ? 128 : 2000, 'files that are not there were counted');
  }
  const ready = app.detector.addTo({ engine: 'parakeet', status: 'ready', downloadFacts: null, repairFacts: READY_FACTS, storageBytes: 9 });
  assert.deepEqual([ready.status, ready.downloadFacts, ready.repairFacts.totalBytes, ready.storageBytes], ['ready', null, 1000 + PACKED, 9]);
  assert.deepEqual(app.downloader.asked.length, 2);
});

test('the files count in the size of every model, before and after its download', async (t) => {
  const app = openApp(t);
  const before = (await app.status('tinyasr')).models.find(({ id }) => id === 'tinyasr-lt-lv');
  const own = FILES.get('lt-lv.tzf').packed.length + FILES.get('silero_vad.onnx').packed.length;
  assert.deepEqual([before.downloadBytes, before.downloadFacts.totalBytes, before.modelBytes], [own + PACKED, own + PACKED, 128 + UNPACKED]);
  const { models: [qwen], downloadFacts } = await app.status('qwen3-asr');
  assert.deepEqual([qwen.downloadBytes, qwen.downloadFacts.totalBytes, downloadFacts.totalBytes, qwen.modelBytes], [1000 + PACKED, 1000 + PACKED, 1000 + PACKED, 2000 + UNPACKED]);
  assert.ok(qwen.requiredFreeBytes > 3000 + PACKED);
  const parakeet = await app.status('parakeet');
  for (const entry of [parakeet, ...parakeet.availableAdapters]) {
    if (entry.downloadFacts) assert.ok(entry.downloadFacts.parts.some(({ kind }) => kind === 'language'), entry.adapterId);
  }
  assert.ok(parakeet.availableAdapters.length > 0);
  assert.deepEqual(describeDownloadFacts(before.downloadFacts).parts.map(({ heading }) => heading.split(':')[0]), ['Model', 'Voice detection', 'Language check']);
  await app.setUp('qwen3-asr', { modelId: 'qwen3-asr-0.6b' });
  const after = await app.status('qwen3-asr');
  assert.deepEqual([after.models[0].modelBytes, after.models[0].downloadFacts, after.repairFacts], [2000 + UNPACKED, null, undefined]);
  // Only the first model brings them.
  assert.equal((await app.status('tinyasr')).models.find(({ id }) => id === 'tinyasr-lt-lv').downloadBytes, own);
});

test('without the program that reads them the files are neither offered nor fetched', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const app = openApp(t, { home: createTinyAsrHome(t, { withProgram: false }) });
  assert.equal((await app.setUp('qwen3-asr', { modelId: 'qwen3-asr-0.6b' })).ok, true);
  assert.deepEqual([app.downloader.asked, (await app.status('qwen3-asr')).repairFacts], [[], undefined]);
});

test('the files go with the last model of any engine', async (t) => {
  const app = openApp(t);
  for (const [engine, more] of ENGINES) await app.setUp(engine, more);
  assert.equal((await app.remove('tinyasr', { modelId: 'tinyasr-fa' })).ok, true);
  assert.equal(app.hasFiles(), true);
  assert.equal((await app.remove('qwen3-asr')).ok, true);
  assert.equal(app.hasFiles(), true);
  // The speech detector and the note about the device are no model.
  fs.rmSync(path.join(app.models, 'parakeet', 'revision'), { recursive: true });
  for (const name of ['vad', 'device']) { fs.mkdirSync(path.join(app.models, 'parakeet', name)); fs.writeFileSync(path.join(app.models, 'parakeet', name, 'x'), 'x'); }
  await app.remove('parakeet');
  assert.equal(fs.existsSync(app.home.modelsRoot), false);
  assert.equal(fs.existsSync(path.join(app.models, 'parakeet', 'vad', 'x')), true);
});

test('the next start puts back an only copy of the files', async (t) => {
  const app = openApp(t);
  await app.setUp('parakeet');
  fs.renameSync(app.files, `${app.files}.backup-2f0d6b1e-9a4c-4f21-8b77-1c3d5e7f9a01`);
  await cleanupEngineSetupLeftovers({ userDataDir: app.home.userDataDir });
  assert.equal(app.hasFiles(), true);
});

const CHECK = { engine: 'tinyasr', modelId: 'language-detector' };
/** A person with a model of an earlier version: the files are not there. */
async function openWithoutFiles(t, options) {
  const app = openApp(t, options);
  await app.setUp('qwen3-asr', { modelId: 'qwen3-asr-0.6b' });
  fs.rmSync(app.files, { recursive: true, force: true });
  app.downloader.asked?.splice(0);
  app.events.splice(0);
  return app;
}
const stateOf = async (app) => (await app.status('tinyasr')).languageCheck;

test('the status of TinyASR says what the files need, with their size', async (t) => {
  const app = await openWithoutFiles(t);
  const missing = await stateOf(app);
  assert.deepEqual([missing.status, missing.downloadFacts.totalBytes, missing.requiredFreeBytes], ['not-installed', PACKED, Math.ceil((PACKED + UNPACKED) * 1.15)]);
  assert.equal((await app.status('qwen3-asr')).languageCheck, undefined, 'one status has it');
  await app.setUp('qwen3-asr', { modelId: 'qwen3-asr-0.6b' });
  assert.deepEqual(await stateOf(app), { status: 'ready', downloadFacts: null, requiredFreeBytes: 0 });
  fs.writeFileSync(path.join(app.files, 'tinylid.bin'), 'cut');
  assert.equal((await stateOf(app)).status, 'repair-required');
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (target, ...more) => {
    if (String(target).endsWith('language-detector')) throw Object.assign(new Error('no'), { code: 'EACCES' });
    return lstat(target, ...more);
  });
  assert.equal((await stateOf(app)).status, 'unknown', 'what cannot be read is not missing');
  const without = openApp(t, { home: createTinyAsrHome(t, { withProgram: false }) });
  assert.equal((await stateOf(without)).status, 'unsupported');
});

test('a set-up of the files alone brings a missing and a damaged one, and says how far it is', async (t) => {
  const app = await openWithoutFiles(t);
  const done = await app.setUp('tinyasr', CHECK);
  assert.deepEqual([done.ok, done.languageCheck.status, app.hasFiles(), namesOf(app.downloader.asked)], [true, 'ready', true, NAMES]);
  const events = app.events.filter(([channel]) => channel === 'transcription-engine-setup-progress').map(([, event]) => event);
  assert.ok(events.every((event) => event.modelId === 'language-detector' && event.label === 'Language check'));
  assert.ok(events.some((event) => event.phase === 'downloading-model' && event.totalBytes === PACKED && event.downloadedBytes > 0));
  assert.equal(events.at(-1).phase, 'completed');
  fs.writeFileSync(path.join(app.files, 'tinylid.bin'), 'cut');
  assert.deepEqual([(await app.setUp('tinyasr', { ...CHECK, operation: 'repair' })).ok, app.hasFiles(), app.downloader.asked.length], [true, true, 4]);
  await app.setUp('tinyasr', CHECK);
  assert.equal(app.downloader.asked.length, 4, 'what is good is not downloaded again');
});

test('a set-up of the files alone fails when they do not come, and leaves nothing behind', async (t) => {
  const offline = Object.assign(async () => { throw new Error('offline'); }, { asked: [] });
  for (const downloader of [offline, createDownloader({ change: flip })]) {
    const app = await openWithoutFiles(t, { downloader });
    const answer = await app.setUp('tinyasr', CHECK);
    assert.deepEqual([answer.ok, answer.modelId, app.hasFiles(), fs.existsSync(app.files)], [false, 'language-detector', false, false]);
    assert.deepEqual(fs.readdirSync(path.join(app.home.userDataDir, 'ai-addons', 'staging', 'tinyasr')), []);
    assert.equal(app.events.at(-1)[1].phase, 'error');
  }
  const app = await openWithoutFiles(t, { downloader: async ({ cancelSignal }) => {
    if (app) await app.invoke('cancel-transcription-engine-setup', { engine: 'tinyasr' });
    cancelSignal.throwIfAborted();
    throw new Error('offline');
  } });
  assert.deepEqual([(await app.setUp('tinyasr', CHECK)).code, fs.existsSync(app.files)], ['AI_ADDON_SETUP_CANCELLED', false]);
});

test('a set-up of the files alone says what space it needs, waits for a running model, and is one of the set-ups', async (t) => {
  const app = await openWithoutFiles(t);
  t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 1 }));
  const short = await app.setUp('tinyasr', CHECK);
  assert.deepEqual([short.code, short.availableBytes, short.requiredBytes > 0, app.downloader.asked], ['INSUFFICIENT_DISK_SPACE', 1, true, []]);
  t.mock.restoreAll();

  let finishJob;
  const job = app.gpuQueue.enqueue(() => new Promise((resolve) => { finishJob = resolve; }));
  const running = app.setUp('tinyasr', CHECK);
  while (!app.events.some(([, event]) => event?.phase === 'waiting-for-validation')) await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.equal(fs.existsSync(app.files), false, 'nothing changes while a model runs');
  const second = await app.setUp('tinyasr', { modelId: 'tinyasr-fa' });
  assert.equal(second.code, 'TINYASR_SETUP_BUSY');
  assert.equal((await app.remove('tinyasr', { modelId: 'tinyasr-fa' })).ok, false);
  finishJob();
  await job;
  assert.deepEqual([(await running).ok, app.hasFiles()], [true, true]);
});

test('the files alone can be set up, but are no model to remove or check', async (t) => {
  const app = await openWithoutFiles(t);
  await app.setUp('tinyasr', CHECK);
  assert.equal((await app.remove('tinyasr', CHECK)).code, 'TINYASR_SELECTION_UNAVAILABLE');
  assert.equal((await app.invoke('validate-transcription-engine', CHECK)).code, 'TINYASR_SELECTION_UNAVAILABLE');
  assert.equal(app.hasFiles(), true);
  const empty = openApp(t);
  assert.equal((await empty.setUp('tinyasr', CHECK)).ok, false, 'without a transcription model nobody needs them');
  assert.deepEqual(empty.downloader.asked, []);
});
