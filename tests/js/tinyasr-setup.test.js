'use strict';

// Set-up, Repair, status and removal of the TinyASR models, with made-up files and the real folders.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { listParts, serveFiles } = require('./fixtures/range-source');
const { FILES, LOCK, createDownloader, createTinyAsrHome } = require('./tinyasr-install-fixture');
const { downloadPlan, getStatus, removeTinyAsrModel, setupTinyAsr, verifyTinyAsrForJob } = require('../../src/main/tinyasr-setup');
const { cleanupEngineSetupLeftovers } = require('../../src/main/transcription/engine-setup-leftovers');
const { modelFileUrls } = require('../../src/ai-addon/model-mirrors');
const { isAllowedDownloadUrl } = require('../../src/ai-addon/download-helpers');

const OPERATION = '2f0d6b1e-9a4c-4f21-8b77-1c3d5e7f9a01';
const noLeftovers = (home) => assert.equal(fs.existsSync(path.join(home.userDataDir, 'ai-addons', 'staging', 'tinyasr', OPERATION)), false);

function setUp(home, modelId, options = {}) {
  const { userDataDir, resourcesPath } = home;
  return setupTinyAsr({
    userDataDir, resourcesPath, modelId, operationId: OPERATION, downloader: createDownloader(), runSmokeValidation: async () => {}, ...options,
  });
}
const statusOf = (home) => getStatus(home);
const modelOf = (home, id) => statusOf(home).models.find((model) => model.id === id);
const verify = (home, modelId, options) => verifyTinyAsrForJob({ ...home, modelId, ...options });

test('a set-up downloads the model and the detector, tries them, and puts each in its folder', async (t) => {
  const home = createTinyAsrHome(t);
  const downloader = createDownloader();
  const tried = [];
  const progress = [];
  await setUp(home, 'tinyasr-fa', {
    downloader,
    onProgress: (event) => progress.push(event),
    runSmokeValidation: async (options) => {
      tried.push(options);
      assert.deepEqual(fs.existsSync(home.modelsRoot), false, 'a model that was not tried is in place');
      for (const file of [options.modelPath, options.detectorPath]) assert.ok(fs.readFileSync(file).equals(FILES.get(path.basename(file)).bytes));
    },
  });
  assert.deepEqual(downloader.asked, ['fa.tzf', 'silero_vad.onnx'].map((name) => modelFileUrls(LOCK.repository, LOCK.revision, `models/${name}.gz`)[0]));
  assert.deepEqual([tried.length, tried[0].programPath, tried[0].modelId], [1, home.cliPath, 'tinyasr-fa']);
  assert.deepEqual(fs.readdirSync(home.modelsRoot).sort(), ['silero-vad', 'tinyasr-fa']);
  assert.deepEqual(fs.readdirSync(path.join(home.modelsRoot, 'tinyasr-fa')).sort(), ['fa.tzf', 'install.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(home.fileOf('tinyasr-fa', 'install.json'))), {
    schemaVersion: 1, modelId: 'tinyasr-fa', revision: LOCK.revision,
    files: [{ path: 'fa.tzf', sizeBytes: 64, sha256: LOCK.models.find(({ id }) => id === 'tinyasr-fa').file.sha256 }],
  });
  noLeftovers(home);
  assert.deepEqual([...new Set(progress.map(({ phase }) => phase))], ['downloading-model', 'validating']);
  assert.ok(progress.every(({ percent, modelId }) => percent <= 100 && modelId === 'tinyasr-fa'));
  const { programPath, modelPath, detectorPath } = await verify(home, 'tinyasr-fa');
  assert.deepEqual([programPath, modelPath, detectorPath], [home.cliPath, home.fileOf('tinyasr-fa', 'fa.tzf'), home.fileOf('silero-vad', 'silero_vad.onnx')]);
});

test('the second model shares the detector, and its size counts for every model', async (t) => {
  const home = createTinyAsrHome(t);
  const packedBytes = (...names) => names.reduce((sum, name) => sum + FILES.get(name).packed.length, 0);
  const before = modelOf(home, 'tinyasr-lt-lv');
  assert.deepEqual([before.status, before.languages, before.modelBytes, before.downloadBytes], ['not-installed', ['lt', 'lv'], 128, packedBytes('lt-lv.tzf', 'silero_vad.onnx')]);
  assert.equal(before.downloadFacts.totalBytes, before.downloadBytes);
  await setUp(home, 'tinyasr-fa');
  assert.deepEqual([modelOf(home, 'tinyasr-lt-lv').downloadBytes, modelOf(home, 'tinyasr-lt-lv').modelBytes], [packedBytes('lt-lv.tzf'), 128]);
  const downloader = createDownloader();
  await setUp(home, 'tinyasr-lt-lv', { downloader });
  assert.deepEqual(downloader.asked.map((url) => path.basename(url)), ['lt-lv.tzf.gz']);
  const status = statusOf(home);
  assert.deepEqual([status.status, status.installedModels, status.needsRepair], ['ready', ['tinyasr-fa', 'tinyasr-lt-lv'], false]);
  assert.ok(status.storageBytes > 3 * 64);
});

test('the detector goes with the last model only', async (t) => {
  const home = createTinyAsrHome(t);
  await setUp(home, 'tinyasr-fa');
  await setUp(home, 'tinyasr-ja');
  assert.deepEqual(removeTinyAsrModel({ ...home, modelId: 'tinyasr-fa' }), { ok: true, removedModels: ['tinyasr-fa'], removedShared: [] });
  await verify(home, 'tinyasr-ja');
  assert.deepEqual(removeTinyAsrModel({ ...home, modelId: 'tinyasr-ja' }), { ok: true, removedModels: ['tinyasr-ja'], removedShared: ['silero-vad'] });
  assert.equal(fs.existsSync(home.modelsRoot), false);
  assert.deepEqual(removeTinyAsrModel({ ...home, modelId: 'tinyasr-ja' }), { ok: true, removedModels: [], removedShared: [] });
  assert.throws(() => removeTinyAsrModel({ ...home, modelId: '../..' }), { code: 'TINYASR_SELECTION_UNAVAILABLE' });
});

test('a damaged download is refused, and what was installed stays', async (t) => {
  const home = createTinyAsrHome(t);
  const flip = (bytes) => { const copy = Buffer.from(bytes); copy[20] ^= 1; return copy; };
  await assert.rejects(setUp(home, 'tinyasr-fa', { downloader: createDownloader({ change: flip }) }), { code: 'TINYASR_ARTIFACT_INVALID' });
  assert.equal(fs.existsSync(home.modelsRoot), false);
  noLeftovers(home);
  await setUp(home, 'tinyasr-fa');
  await assert.rejects(setUp(home, 'tinyasr-ja', { downloader: createDownloader({ change: flip }) }), { code: 'TINYASR_ARTIFACT_INVALID' });
  await verify(home, 'tinyasr-fa');
});

test('a damaged model of the right size is refused before a job, needs repair from then on, and is repaired alone', async (t) => {
  for (const [id, name, repaired] of [['tinyasr-fa', 'fa.tzf', 'fa.tzf.gz'], ['silero-vad', 'silero_vad.onnx', 'silero_vad.onnx.gz']]) {
    const home = createTinyAsrHome(t);
    await setUp(home, 'tinyasr-fa');
    await verify(home, 'tinyasr-fa', { reuseVerifiedHashes: true });
    fs.writeFileSync(home.fileOf(id, name), Buffer.alloc(64));
    await assert.rejects(verify(home, 'tinyasr-fa', { reuseVerifiedHashes: true }), (error) => {
      assert.equal(error.code, 'TINYASR_ARTIFACT_INVALID');
      assert.doesNotMatch(error.message, /Qwen/);
      return true;
    });
    assert.deepEqual([statusOf(home).status, modelOf(home, 'tinyasr-fa').needsRepair], ['repair-required', true]);
    const downloader = createDownloader();
    await setUp(home, 'tinyasr-fa', { downloader });
    assert.deepEqual(downloader.asked.map((url) => path.basename(url)), [repaired]);
    assert.equal(statusOf(home).status, 'ready');
    await verify(home, 'tinyasr-fa');
  }
});

test('a missing or short file needs repair without reading any file', async (t) => {
  const home = createTinyAsrHome(t);
  await setUp(home, 'tinyasr-fa');
  fs.truncateSync(home.fileOf('tinyasr-fa', 'fa.tzf'), 10);
  assert.equal(modelOf(home, 'tinyasr-fa').status, 'repair-required');
  fs.rmSync(home.fileOf('tinyasr-fa', 'fa.tzf'));
  assert.equal(modelOf(home, 'tinyasr-fa').status, 'repair-required');
  await assert.rejects(verify(home, 'tinyasr-fa'), { code: 'TINYASR_ARTIFACT_INVALID' });
});

test('a missing or changed program refuses the job and the set-up, which downloads nothing', async (t) => {
  const home = createTinyAsrHome(t);
  await setUp(home, 'tinyasr-fa');
  fs.appendFileSync(home.cliPath, 'x');
  await assert.rejects(verify(home, 'tinyasr-fa'), { code: 'TINYASR_PROGRAM_INVALID' });
  const downloader = createDownloader();
  await assert.rejects(setUp(home, 'tinyasr-ja', { downloader }), { code: 'TINYASR_PROGRAM_INVALID' });
  assert.deepEqual(downloader.asked, []);
  const status = statusOf(home);
  assert.deepEqual([status.status, status.supported, status.code, status.installed, status.installedModels], ['unsupported', false, 'TINYASR_PROGRAM_INVALID', true, []]);
  assert.deepEqual(removeTinyAsrModel({ ...home, modelId: 'tinyasr-fa' }).removedShared, ['silero-vad']);
});

test('a model that the program cannot load is not put in place', async (t) => {
  const home = createTinyAsrHome(t);
  const refuse = async () => { throw Object.assign(new Error('It did not load.'), { code: 'TINYASR_RUNTIME_INVALID' }); };
  await assert.rejects(setUp(home, 'tinyasr-fa', { runSmokeValidation: refuse }), { code: 'TINYASR_RUNTIME_INVALID' });
  assert.equal(statusOf(home).status, 'not-installed');
  noLeftovers(home);
});

test('a Repair whose test fails keeps the older files, and one that works leaves no copy of them', async (t) => {
  const home = createTinyAsrHome(t);
  await setUp(home, 'tinyasr-fa');
  fs.writeFileSync(home.fileOf('tinyasr-fa', 'fa.tzf'), 'older');
  await assert.rejects(setUp(home, 'tinyasr-fa', { runSmokeValidation: async () => { throw new Error('no'); } }), /no/);
  assert.equal(fs.readFileSync(home.fileOf('tinyasr-fa', 'fa.tzf'), 'utf8'), 'older');
  await setUp(home, 'tinyasr-fa');
  assert.deepEqual(fs.readdirSync(home.modelsRoot).sort(), ['silero-vad', 'tinyasr-fa']);
  await verify(home, 'tinyasr-fa');
});

test('the test of a second model uses the detector that is installed', async (t) => {
  const home = createTinyAsrHome(t);
  await setUp(home, 'tinyasr-fa');
  let tried;
  await setUp(home, 'tinyasr-ja', { runSmokeValidation: async (options) => { tried = options; assert.ok(fs.existsSync(options.modelPath)); } });
  assert.equal(tried.detectorPath, home.fileOf('silero-vad', 'silero_vad.onnx'));
});

test('the model of another version of the app keeps the detector', async (t) => {
  const home = createTinyAsrHome(t);
  await setUp(home, 'tinyasr-fa');
  fs.mkdirSync(path.join(home.modelsRoot, 'tinyasr-later'));
  assert.deepEqual(removeTinyAsrModel({ ...home, modelId: 'tinyasr-fa' }).removedShared, []);
  assert.ok(fs.existsSync(home.fileOf('silero-vad', 'silero_vad.onnx')));
});

test('what goes wrong after the files are in place does not take them away', async (t) => {
  const home = createTinyAsrHome(t);
  await assert.rejects(setUp(home, 'tinyasr-fa', { runPromotion: async ({ action }) => { await action(); throw new Error('later'); } }), /later/);
  await verify(home, 'tinyasr-fa');
});

test('a Quit during the test puts nothing in place', async (t) => {
  const home = createTinyAsrHome(t);
  let quits = false;
  await assert.rejects(setUp(home, 'tinyasr-fa', { isQuitCommitted: () => quits, runSmokeValidation: async () => { quits = true; } }), { code: 'QUIT_IN_PROGRESS' });
  assert.equal(fs.existsSync(home.modelsRoot), false);
});

test('a set-up that fails while it moves its folders brings the older ones back', async (t) => {
  const home = createTinyAsrHome(t);
  await setUp(home, 'tinyasr-fa');
  fs.writeFileSync(home.fileOf('tinyasr-fa', 'fa.tzf'), 'older');
  fs.writeFileSync(home.fileOf('silero-vad', 'silero_vad.onnx'), 'older');
  const fsModule = { ...fs, promises: fs.promises, renameSync: (from, to) => {
    if (to === path.join(home.modelsRoot, 'silero-vad') && from.includes('staging')) throw new Error('no');
    fs.renameSync(from, to);
  } };
  fsModule.promises = { ...fs.promises, rename: async (from, to) => fsModule.renameSync(from, to) };
  await assert.rejects(setUp(home, 'tinyasr-fa', { fsModule }), /no/);
  assert.deepEqual([home.fileOf('tinyasr-fa', 'fa.tzf'), home.fileOf('silero-vad', 'silero_vad.onnx')].map((file) => fs.readFileSync(file, 'utf8')), ['older', 'older']);
  assert.deepEqual(fs.readdirSync(home.modelsRoot).sort(), ['silero-vad', 'tinyasr-fa']);
});

test('a Repair that was rolled back leaves the model known as damaged, also when the detector is good again', async (t) => {
  const home = createTinyAsrHome(t);
  await setUp(home, 'tinyasr-fa');
  for (const file of [home.fileOf('tinyasr-fa', 'fa.tzf'), home.fileOf('silero-vad', 'silero_vad.onnx')]) fs.writeFileSync(file, Buffer.alloc(64));
  await assert.rejects(verify(home, 'tinyasr-fa'), { code: 'TINYASR_ARTIFACT_INVALID' });
  const renameSync = (from, to) => {
    if (to === path.join(home.modelsRoot, 'silero-vad') && from.includes('staging')) throw new Error('no');
    fs.renameSync(from, to);
  };
  const fsModule = { ...fs, renameSync, promises: { ...fs.promises, rename: async (from, to) => renameSync(from, to) } };
  await assert.rejects(setUp(home, 'tinyasr-fa', { fsModule }), /no/);
  await setUp(home, 'tinyasr-ja');
  assert.deepEqual([modelOf(home, 'tinyasr-ja').status, modelOf(home, 'tinyasr-fa').status], ['ready', 'repair-required']);
});

test('a cancel at every step ends as a cancel and leaves nothing', async (t) => {
  const steps = {
    before: (controller) => { controller.abort(); return {}; },
    download: (controller) => ({ downloader: createDownloader({ change: (bytes) => { controller.abort(); return bytes; } }) }),
    waiting: (controller) => ({ runPromotion: async ({ onWaiting, action }) => { onWaiting(); controller.abort(); return action(); } }),
    trial: (controller) => ({ runSmokeValidation: async () => { controller.abort(); } }),
  };
  for (const [name, step] of Object.entries(steps)) {
    const home = createTinyAsrHome(t);
    const controller = new AbortController();
    await assert.rejects(setUp(home, 'tinyasr-fa', { ...step(controller), cancelSignal: controller.signal }), { code: 'AI_ADDON_SETUP_CANCELLED' }, name);
    assert.equal(fs.existsSync(home.modelsRoot), false, name);
    noLeftovers(home);
  }
});

test('a full disk, Quit and an unknown model are refused before a download', async (t) => {
  const home = createTinyAsrHome(t);
  const downloader = createDownloader();
  const fullDisk = { ...fs, statfsSync: () => ({ bsize: 1, bavail: 10 }) };
  await assert.rejects(setUp(home, 'tinyasr-fa', { downloader, fsModule: fullDisk }), { code: 'INSUFFICIENT_DISK_SPACE' });
  await assert.rejects(setUp(home, 'tinyasr-fa', { downloader, isQuitCommitted: () => true }), { code: 'QUIT_IN_PROGRESS' });
  await assert.rejects(setUp(home, 'tinyasr-xx', { downloader }), { code: 'TINYASR_SELECTION_UNAVAILABLE' });
  assert.deepEqual(downloader.asked, []);
});

test('a link in place of the folder of the models is neither followed nor removed', { skip: process.platform === 'win32' }, async (t) => {
  const home = createTinyAsrHome(t);
  const outside = path.join(home.root, 'outside');
  fs.mkdirSync(path.join(outside, 'tinyasr-fa'), { recursive: true });
  fs.mkdirSync(path.dirname(home.modelsRoot), { recursive: true });
  fs.symlinkSync(outside, home.modelsRoot);
  await assert.rejects(setUp(home, 'tinyasr-fa'), { code: 'TINYASR_SETUP_INVALID' });
  await assert.rejects(verify(home, 'tinyasr-fa'), { code: 'TINYASR_ARTIFACT_INVALID' });
  assert.throws(() => removeTinyAsrModel({ ...home, modelId: 'tinyasr-fa' }), { code: 'TINYASR_REMOVE_REFUSED' });
  assert.deepEqual(fs.readdirSync(outside), ['tinyasr-fa']);
});

test('the next start puts back an only copy, and removes what an interrupted set-up staged', async (t) => {
  const home = createTinyAsrHome(t);
  await setUp(home, 'tinyasr-fa');
  for (const id of ['tinyasr-fa', 'silero-vad']) fs.renameSync(path.join(home.modelsRoot, id), path.join(home.modelsRoot, `${id}.backup-${OPERATION}`));
  const staged = path.join(home.userDataDir, 'ai-addons', 'staging', 'tinyasr', OPERATION);
  fs.mkdirSync(staged, { recursive: true });
  const report = await cleanupEngineSetupLeftovers({ userDataDir: home.userDataDir });
  assert.deepEqual([report.errors, report.refused, report.restored.length], [[], [], 2]);
  assert.equal(fs.existsSync(staged), false);
  await verify(home, 'tinyasr-fa');
});

test('the check of the pinned downloads knows every file of the lock, each at an approved address', () => {
  const files = [...LOCK.models.map((model) => model.file), LOCK.voiceActivity, LOCK.languageDetector].filter(Boolean);
  const plan = downloadPlan();
  // From every source: our own copy, once there is one, and the original.
  assert.deepEqual(plan.map(({ urls }) => urls), files.map((file) => modelFileUrls(LOCK.repository, LOCK.revision, file.packed.path)));
  for (const { urls } of plan) assert.ok(urls.every((url) => isAllowedDownloadUrl(url)));
});

test('a paused set-up goes on in the file where it stopped, and says so in the status and the progress', async (t) => {
  const home = createTinyAsrHome(t);
  const { userDataDir } = home;
  const packed = (name) => FILES.get(name).packed;
  const server = await serveFiles(t, Object.fromEntries(['fa.tzf', 'silero_vad.onnx'].map((name) => [`${name}.gz`, packed(name)])));
  const before = modelOf(home, 'tinyasr-fa');
  assert.equal('savedBytes' in before.downloadFacts, false);
  await assert.rejects(setUp(home, 'tinyasr-fa', { downloader: undefined, cancelSignal: server.pauseAt('silero_vad.onnx.gz', 30) }), { code: 'AI_ADDON_SETUP_CANCELLED' });
  noLeftovers(home);
  assert.deepEqual(server.ask(), ['fa.tzf.gz', 'silero_vad.onnx.gz']);
  const savedBytes = packed('fa.tzf').length + 30;
  const paused = modelOf(home, 'tinyasr-fa');
  assert.deepEqual([paused.status, paused.downloadFacts.savedBytes, before.requiredFreeBytes - paused.requiredFreeBytes], ['not-installed', savedBytes, savedBytes]);

  const progress = [];
  await setUp(home, 'tinyasr-fa', { downloader: undefined, onProgress: (event) => progress.push(event) });
  assert.deepEqual(server.ask(), ['silero_vad.onnx.gz from 30'], 'a finished file is not fetched again');
  const downloading = progress.filter(({ phase }) => phase === 'downloading-model');
  assert.ok(downloading.length > 0 && downloading.every((event) => event.continuedFromBytes === savedBytes && event.downloadedBytes >= savedBytes));
  await verify(home, 'tinyasr-fa');
  assert.deepEqual(listParts(userDataDir), []);
});

test('Remove also takes the part of a model that was never finished, and leaves that of another', async (t) => {
  const home = createTinyAsrHome(t);
  const server = await serveFiles(t, Object.fromEntries(['fa.tzf', 'ja.tzf', 'silero_vad.onnx'].map((name) => [`${name}.gz`, FILES.get(name).packed])));
  for (const id of ['fa', 'ja']) {
    await assert.rejects(setUp(home, `tinyasr-${id}`, { downloader: undefined, cancelSignal: server.pauseAt(`${id}.tzf.gz`, 20) }));
    server.ask();
  }
  removeTinyAsrModel({ ...home, modelId: 'tinyasr-fa' });
  assert.deepEqual(['fa', 'ja'].map((id) => modelOf(home, `tinyasr-${id}`).downloadFacts.savedBytes), [undefined, 20]);
});
