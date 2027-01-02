'use strict';

// What an error, a lock or a busy moment may not do to an add-on that works.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { cancel, failWith, createSummaryFixture } = require('./summary-setup-fixture');
const store = require('../../src/ai-addon/manifest-store');
const { getDirectorySizeBytes, getFileSizeBytes } = require('../../src/ai-addon/manifest-paths');
const { validateDiarizationSetup } = require('../../src/ai-addon/diarization-setup');
const { validateSummaryModel } = require('../../src/ai-addon/summary-setup');
const { downloadFile } = require('../../src/ai-addon/download-helpers');
const { createAsyncActionQueue } = require('../../src/main/ai-compute-queue');
const { createAiAddonIpc } = require('../../src/main/ai-addon-ipc');

const READY_CUDA_13 = {
  statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda13',
};
const older = (f) => f.put(path.join(f.oldRuntimeDir, 'extract', f.runtime.executableName), 'old');

test('an error after ready is saved never takes the new runtime away', async (t) => {
  const install = (f) => { f.putWeights(0); older(f); f.saveRecord('ready'); };
  // The older runtime cannot be removed.
  const locked = createSummaryFixture(t);
  install(locked);
  const good = await locked.run({ on: { 'delete old runtime': failWith('in use') }, options: { runtimeOnlyRepair: true } });
  assert.equal(good.error, undefined);
  assert.equal(good.status.features.summary.status, 'ready');
  assert.deepEqual(good.files, { 'weights 0': 'weights', 'old runtime': 'old', runtime: 'new' });

  // The memory reading for the last status fails.
  const f = createSummaryFixture(t);
  install(f);
  const result = await f.run({ options: { runtimeOnlyRepair: true, getDeviceMemory: async () => failWith('no reading')() } });
  assert.equal(result.error.message, 'no reading');
  assert.equal(result.record.entry.status, 'ready');
  assert.equal(result.files.runtime, 'new');
});

test('a record file that cannot be read is never overwritten', async (t) => {
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    const f = createSummaryFixture(t);
    f.putWeights(0);
    f.installRuntime();
    f.saveRecord('ready');
    let reads = 0;
    // `from` skips the first reads, so the lock also comes in the middle of a setup.
    const lockedFrom = (from) => ({
      readFileSync: (target, ...rest) => {
        if (target === f.manifestPath && (reads += 1) > from) throw Object.assign(new Error(`${code}: ${target}`), { code });
        return fs.readFileSync(target, ...rest);
      },
    });
    for (const from of [0, 1, 2, 3]) {
      reads = 0;
      const { error } = await f.run({ fsMethods: lockedFrom(from) });
      assert.equal(error?.code, 'AI_ADDON_RECORD_UNREADABLE', `${code} ${from}`);
      assert.ok(!error.message.includes(f.userDataDir));
      const saved = JSON.parse(fs.readFileSync(f.manifestPath, 'utf8'));
      assert.equal(saved.summaryLibrary.models[f.modelId].status, 'ready');
      assert.equal(saved.summaryLibrary.defaultModelId, f.modelId);
    }
    assert.throws(
      () => store.saveAiAddonManifest({ userDataDir: f.userDataDir, catalog: f.catalog, manifest: {}, fsModule: { ...fs, ...lockedFrom(0) } }),
      { code: 'AI_ADDON_RECORD_UNREADABLE' },
    );
    reads = 0;
    const status = await store.checkAiAddonSetupStatus({
      userDataDir: f.userDataDir, platform: 'win32', arch: 'x64', catalog: f.catalog, fsModule: { ...fs, ...lockedFrom(0) },
    });
    assert.equal(status.readError, 'AI add-on setup state could not be read.');
  }
});

test('a damaged record file is copied aside and does not block a setup', async (t) => {
  for (const damaged of ['{"features": {', '', 'null']) {
    const f = createSummaryFixture(t);
    f.putWeights(0);
    f.installRuntime();
    f.put(f.manifestPath, damaged);
    const { status, record } = await f.run();
    assert.equal(status.features.summary.status, 'ready');
    assert.equal(record.entry.status, 'ready');
    const copies = fs.readdirSync(path.dirname(f.manifestPath)).filter((name) => name.startsWith('manifest.damaged-'));
    assert.equal(copies.length, 1, JSON.stringify(damaged));
    assert.equal(fs.readFileSync(path.join(path.dirname(f.manifestPath), copies[0]), 'utf8'), damaged);

    // Without a copy, nothing is written.
    const full = createSummaryFixture(t);
    full.put(full.manifestPath, damaged);
    assert.throws(() => store.saveAiAddonManifest({
      userDataDir: full.userDataDir, catalog: full.catalog, manifest: {}, fsModule: { ...fs, copyFileSync: failWith('disk full') },
    }), /disk full/);
    assert.equal(fs.readFileSync(full.manifestPath, 'utf8'), damaged);
  }
});

test('a short driver problem leaves the saved state, a GPU that is too old does not', async (t) => {
  const none = { deviceAvailable: false, driverVersion: null, computeCapability: null };
  const old = { ...none, deviceAvailable: true, gpuName: 'GTX 1080', driverVersion: '620.1', computeCapability: '6.1' };
  const storeBuild = { platform: 'win32', distributionMode: { isStoreBuild: true, distributionMode: 'store', allowsRuntimeCodeDownload: false } };
  const backends = (code) => ({
    windowsCudaMode: 'system',
    systemCuda: { backends: { speakrs: { ready: false, code, reason: code }, llamaCpp: { ready: false, code, reason: code } } },
  });
  for (const [name, device, saved] of [
    ['nvidia-smi timed out', { platform: 'linux', summaryCudaStatus: { ...none, statusCode: 'probeError', error: 'nvidia-smi timed out.' } }, 'ready'],
    ['no reading', { platform: 'linux', summaryCudaStatus: null }, 'ready'],
    ['the driver shows no GPU', { platform: 'linux', summaryCudaStatus: { ...none, statusCode: 'noDevice', error: 'No NVIDIA GPU was found.' } }, 'ready'],
    ['an old GPU', { platform: 'linux', summaryCudaStatus: { ...old, statusCode: 'unsupportedGpu', error: 'Too old.' } }, 'unsupported'],
    ['Store, not scanned yet', { ...storeBuild, cudaStatus: { windowsCudaMode: 'system' } }, 'ready'],
    ['Store, no driver', { ...storeBuild, cudaStatus: backends('NO_NVIDIA_DRIVER') }, 'ready'],
    ['Store, an old GPU', { ...storeBuild, cudaStatus: backends('UNSUPPORTED_GPU') }, 'unsupported'],
  ]) {
    const f = createSummaryFixture(t, { platform: device.platform });
    f.putWeights(0);
    f.installRuntime();
    f.saveRecord('ready');
    store.updateManifestFeature({
      userDataDir: f.userDataDir, feature: 'diarization', catalog: f.catalog, updates: { status: 'ready', engine: 'speakrs', error: null },
    });
    for (const [feature, validate] of [['summary', validateSummaryModel], ['diarization', validateDiarizationSetup]]) {
      const events = [];
      const status = await validate({
        userDataDir: f.userDataDir,
        arch: 'x64',
        catalog: f.catalog,
        emitProgress: (event) => events.push(event),
        cudaStatus: device.summaryCudaStatus, // The Linux runtime of the fixture is a CUDA 12 one.
        ...device,
      });
      const { features } = JSON.parse(fs.readFileSync(f.manifestPath, 'utf8'));
      assert.equal(features[feature].status, saved, `${name}: ${feature}`);
      assert.equal(status.features[feature].status, 'unsupported', `${name}: ${feature} cannot run now`);
      assert.equal(events.at(-1).status, saved === 'ready' ? 'error' : 'unsupported', `${name}: ${feature}`);
      assert.ok(events.at(-1).message);
    }
  }
});

test('a cancel that drops the default model hands the default to another ready one', async (t) => {
  const f = createSummaryFixture(t, { kind: 'sharded' });
  f.installRuntime();
  f.putWeights(0, 'damaged');
  const other = 'qwen3.5-9b-q4-k-m';
  store.saveAiAddonManifest({
    userDataDir: f.userDataDir,
    catalog: f.catalog,
    manifest: {
      summaryLibrary: {
        defaultModelId: f.modelId,
        models: {
          [f.modelId]: { status: 'error', modelId: f.modelId, error: 'Earlier.' },
          'qwen3.5-4b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-4b-q4-k-m' },
          'gemma-4-12b': { status: 'error', modelId: 'gemma-4-12b' },
          [other]: { status: 'ready', modelId: other },
        },
      },
    },
  });
  await f.run({ downloads: { 'weights 0': cancel } });
  const saved = JSON.parse(fs.readFileSync(f.manifestPath, 'utf8'));
  assert.equal(saved.summaryLibrary.models[f.modelId], undefined);
  assert.equal(saved.summaryLibrary.defaultModelId, other);
  assert.equal(saved.features.summary.modelId, other);
});

test('a file that vanishes while sizes are read does not fail the status', (t) => {
  const f = createSummaryFixture(t);
  f.putWeights(0);
  const { filePath } = f.modelFiles[0];
  const folder = path.dirname(filePath);
  f.put(path.join(folder, 'gone.download'), 'part');
  f.put(path.join(folder, 'gone folder', 'file'), 'part');
  const gone = (method) => (target, ...rest) => {
    if (String(target).includes('gone')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return fs[method](target, ...rest);
  };
  assert.equal(getDirectorySizeBytes(folder, { ...fs, statSync: gone('statSync') }), 'weights'.length);
  assert.equal(getDirectorySizeBytes(folder, { ...fs, readdirSync: gone('readdirSync') }), 'weights'.length + 'part'.length);
  assert.equal(getFileSizeBytes(path.join(folder, 'gone.download'), { ...fs, statSync: gone('statSync') }), 0);
  assert.throws(() => getFileSizeBytes(filePath, { ...fs, statSync: failWith('denied', { code: 'EPERM' }) }), /denied/);
});

function fakeResponses(t, respond) {
  const original = https.get;
  t.after(() => { https.get = original; });
  https.get = (_url, options, callback) => {
    const request = Object.assign(new EventEmitter(), { setTimeout: () => {}, destroy: () => {} });
    const response = Object.assign(new PassThrough(), { headers: {} });
    process.nextTick(() => {
      respond(response);
      (typeof options === 'function' ? options : callback)(response);
    });
    return request;
  };
}

function tempFolder(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-record-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('a cancelled download does not delete the file of the next one', async (t) => {
  const destinationPath = path.join(tempFolder(t), 'model.download');
  const controller = new AbortController();
  fakeResponses(t, (response) => {
    Object.assign(response, { statusCode: 200, headers: { 'content-length': '20' } });
    response.write('part');
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await assert.rejects(downloadFile({
    url: 'https://huggingface.co/test/model.bin',
    destinationPath,
    cancelSignal: controller.signal,
    onProgress: () => setImmediate(() => controller.abort()),
  }), { code: 'AI_ADDON_SETUP_CANCELLED' });
  assert.equal(fs.existsSync(destinationPath), false);
  fs.writeFileSync(destinationPath, 'the next download');
  t.mock.timers.tick(1200);
  await new Promise(setImmediate);
  assert.equal(fs.readFileSync(destinationPath, 'utf8'), 'the next download');
});

test('a redirect to an address that is not valid ends the download with an error', async (t) => {
  const uncaught = [];
  const remember = (error) => uncaught.push(error);
  const listeners = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', remember);
  t.after(() => {
    process.off('uncaughtException', remember);
    listeners.forEach((listener) => process.on('uncaughtException', listener));
  });
  fakeResponses(t, (response) => Object.assign(response, { statusCode: 302, headers: { location: 'https://[' } }));
  const ended = await Promise.race([
    downloadFile({ url: 'https://huggingface.co/test/model.bin', destinationPath: path.join(tempFolder(t), 'model.download') })
      .then(() => 'done', (error) => error.message),
    new Promise((resolve) => { setTimeout(() => resolve('never ended'), 300); }),
  ]);
  assert.deepEqual(uncaught, []);
  assert.match(ended, /^Download failed: /);
});

function speakerService() {
  const compute = createAsyncActionQueue();
  const gpu = createAsyncActionQueue();
  const events = [];
  const service = createAiAddonIpc({
    app: { getPath: () => 'profile' },
    path,
    fs,
    pythonConfig: {},
    sendToRenderer: (_channel, event) => events.push(event),
    assertTrustedRendererSender: () => {},
    hasPendingAiComputeWork: compute.hasPendingWork,
    hasPendingGpuResourceWork: gpu.hasPendingWork,
    enqueueGpuResourceAction: gpu.enqueue,
    enqueueGpuExclusiveRemovalAction: gpu.enqueue,
  });
  return { service, gpu, events };
}

test('a finished speaker download waits for other local work instead of being thrown away', async () => {
  const { service, gpu, events } = speakerService();
  const steps = [];
  let finish;
  const work = gpu.enqueue(() => new Promise((resolve) => { finish = resolve; })).then(() => steps.push('work'));
  const change = service.runSpeakerDiskChange(() => steps.push('activated'), { waitForWork: true });
  await new Promise(setImmediate);
  assert.deepEqual(steps, []);
  assert.match(events.at(-1).message, /Waiting for other work/);
  finish();
  await Promise.all([work, change]);
  assert.deepEqual(steps, ['work', 'activated']);

  // Before the download a busy moment still refuses at once.
  let release;
  const busy = gpu.enqueue(() => new Promise((resolve) => { release = resolve; }));
  assert.throws(() => service.runSpeakerDiskChange(() => {}), { code: 'AI_ADDON_SETUP_COMPUTE_BUSY' });
  // A cancel does not wait for the other work, and nothing is activated later.
  const controller = new AbortController();
  const cancelled = service.runSpeakerDiskChange(() => steps.push('late'), { waitForWork: true, cancelSignal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { code: 'AI_ADDON_SETUP_CANCELLED' });
  release();
  await busy;
  await gpu.drain();
  assert.deepEqual(steps, ['work', 'activated']);
});
