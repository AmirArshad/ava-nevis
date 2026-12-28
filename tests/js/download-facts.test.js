'use strict';

// The facts of a download that the page shows before it starts: bytes, sources and licences.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { describeDownload } = require('../../src/ai-addon/download-facts');
const { MODEL_MIRRORS, huggingFaceFileUrl, modelFileUrls } = require('../../src/ai-addon/model-mirrors');
const { downloadPlan, getStatus, storeDeviceRecordPath } = require('../../src/main/parakeet-setup');
const { AI_MODEL_CATALOG, getSummaryArtifactForPlatform } = require('../../src/ai-addon-state');
const { buildHuggingFaceModelSource } = require('../../src/ai-addon/catalog/catalog-helpers');
const { checkAiAddonSetupStatus, getNativeSpeakrsModelDir, getSummaryArtifactFiles, saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
const { createAiAddonIpc } = require('../../src/main/ai-addon-ipc');
const qwen = require('../../src/main/qwen3-asr-setup');
const { getQwen3AsrModelDir, getQwen3AsrRuntimeDir, getQwen3AsrRuntimeExecutablePath } = require('../../src/main/qwen3-asr-runtime');
const { DIRECT, STORE, TARGETS, install, makeLock, placesOf, tempRoot, write } = require('./parakeet-install-fixture');
const { createSummaryFixture } = require('./summary-setup-fixture');

const [MIRROR] = MODEL_MIRRORS;
const PIN = { repository: MIRROR.upstreamRepository, revision: MIRROR.upstreamRevision };
const COPY = { role: 'copy', host: 'huggingface.co', repository: MIRROR.repository, revision: MIRROR.revision, version: null };
const ORIGINAL = { role: 'original', host: 'huggingface.co', ...PIN, version: null };
const model = (name, sizeBytes, extra = {}) => ({
  kind: 'model', sizeBytes, urls: modelFileUrls(PIN.repository, PIN.revision, name), ...PIN, license: 'CC-BY-4.0', ...extra,
});
const wheel = (name, version, sizeBytes, license = 'MIT') => ({
  kind: 'wheel', sizeBytes, urls: [`https://files.pythonhosted.org/packages/aa/${name}.whl`], version, license,
});
const facts = (files, options) => describeDownload(() => files, options);

test('files of one kind from the same sources are one part, with both sources in the order they are asked', () => {
  assert.deepEqual(facts([model('a.onnx', 100), model('sub/b.onnx', 23)]), {
    totalBytes: 123,
    upperBound: false,
    parts: [{ kind: 'model', bytes: 123, fileCount: 2, sources: [COPY, ORIGINAL], licenses: ['CC-BY-4.0'], licensesConfirmed: true }],
  });
});

test('the sources follow the addresses, also when only the original is asked or the order is another', () => {
  const url = huggingFaceFileUrl(PIN.repository, PIN.revision, 'a.onnx');
  assert.deepEqual(facts([model('a.onnx', 1, { urls: [url] })]).parts[0].sources, [ORIGINAL]);
  const reversed = modelFileUrls(PIN.repository, PIN.revision, 'a.onnx').reverse();
  assert.deepEqual(facts([model('a.onnx', 1, { urls: reversed })]).parts[0].sources, [ORIGINAL, COPY]);
});

test('parts come in the order model, vad, runtime, and packages from one host are one part without a version', () => {
  const result = facts([wheel('one', '1.0', 5), model('a.onnx', 100), wheel('two', '2.0', 6, 'BSD'), wheel('three', '3.0', 7),
    { kind: 'vad', sizeBytes: 9, urls: ['https://huggingface.co/x/vad/resolve/pin/v.onnx'], repository: 'x/vad', revision: 'pin', license: 'MIT' }]);
  assert.deepEqual(result.parts.map((part) => part.kind), ['model', 'vad', 'runtime']);
  assert.equal(result.totalBytes, 127);
  assert.deepEqual(result.parts[2], {
    kind: 'runtime', bytes: 18, fileCount: 3, licenses: ['MIT', 'BSD'], licensesConfirmed: true,
    sources: [{ role: 'original', host: 'files.pythonhosted.org', repository: null, revision: null, version: null }],
  });
  assert.equal(facts([wheel('one', '1.0', 5)]).parts[0].sources[0].version, '1.0', 'a single package keeps its version');
});

test('an archive from a release and a package from elsewhere are two runtime parts', () => {
  const release = { kind: 'runtime', repository: 'owner/tool', version: 'v1' };
  const result = facts([
    { ...release, sizeBytes: 10, urls: ['https://github.com/owner/tool/releases/download/v1/tool.zip'], license: 'MIT' },
    { ...release, sizeBytes: 20, urls: ['https://files.pythonhosted.org/packages/bb/lib.whl'], license: 'NVIDIA proprietary' },
    { ...release, sizeBytes: 30, urls: ['https://github.com/owner/tool/releases/download/v1/extra.zip'] },
  ]);
  assert.deepEqual(result.parts, [
    { kind: 'runtime', bytes: 40, fileCount: 2, licenses: ['MIT'], licensesConfirmed: true,
      sources: [{ role: 'original', host: 'github.com', repository: 'owner/tool', revision: null, version: 'v1' }] },
    { kind: 'runtime', bytes: 20, fileCount: 1, licenses: ['NVIDIA proprietary'], licensesConfirmed: true,
      sources: [{ role: 'original', host: 'files.pythonhosted.org', repository: null, revision: null, version: null }] },
  ], 'a repository is named only for an address that leads to it');
});

test('an unknown size makes the part and the total unknown, never a partial sum', () => {
  for (const size of [undefined, null, 0, -1, 1.5, '12', NaN]) {
    const result = facts([model('a.onnx', 100), model('b.onnx', size), wheel('one', '1.0', 5)], { upperBound: true });
    assert.deepEqual([result.totalBytes, result.upperBound, ...result.parts.map((part) => part.bytes)], [null, false, null, 5], String(size));
  }
});

test('nothing left to download is a real zero, and an upper bound needs something to bound', () => {
  assert.deepEqual(facts([], { upperBound: true }), { totalBytes: 0, upperBound: false, parts: [] });
  assert.equal(facts([model('a.onnx', 100)], { upperBound: true }).upperBound, true);
});

test('a licence that is not recorded leaves the list empty', () => {
  for (const license of [undefined, null, '', ' ']) assert.deepEqual(facts([model('a.onnx', 1, { license })]).parts[0].licenses, []);
});

test('the licences of a part are confirmed only when those of every file in it are', () => {
  const open = { licenseConfirmed: false };
  for (const files of [[model('a.onnx', 1), model('b.onnx', 1, open)], [model('a.onnx', 1, open), model('b.onnx', 1)]]) {
    const [part, other] = facts([...files, wheel('one', '1.0', 5)]).parts;
    assert.deepEqual([part.licenses, part.licensesConfirmed, other.licensesConfirmed], [['CC-BY-4.0'], false, true], 'the text stays');
  }
});

test('every archive and model of Summaries & Chat has its own licence, and none can be added without one', () => {
  for (const [platform, runtime] of Object.entries(AI_MODEL_CATALOG.summary.currentRuntimeArtifacts)) {
    for (const archive of runtime.artifacts) {
      const expected = archive.fileName.startsWith('cudart-') ? 'NVIDIA proprietary'
        : platform === 'win32-x64' ? 'MIT; LLVM OpenMP Apache-2.0 WITH LLVM-exception' : 'MIT';
      assert.equal(archive.license, expected, archive.fileName);
      assert.match(archive.licenseUrl, /^https:\/\//, archive.fileName);
    }
  }
  assert.throws(() => buildHuggingFaceModelSource({ repo: 'owner/model', revision: 'pin', fileName: 'm.gguf' }), /licen/i);
});

test('a fault gives no facts instead of breaking the status', () => {
  assert.equal(describeDownload(() => { throw new Error('damaged lock'); }), null);
  assert.equal(facts([model('a.onnx', 1, { urls: ['not an address'] })]), null);
  assert.equal(facts([model('a.onnx', 1, { urls: [] })]), null, 'a source is never unknown');
  assert.equal(facts([model('a.onnx', 1, { kind: 'other' })]), null);
});

// The payloads, with the pins of the real lock and catalog files.

const readLock = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'build', name), 'utf8'));
const sumOf = (files) => files.reduce((sum, file) => sum + file.sizeBytes, 0);
const unique = (values) => [...new Set(values)];

/** What the page relies on for every download: all keys, whole numbers, and parts that add up. */
function assertFacts(value, label) {
  assert.ok(value, label);
  assert.deepEqual(Object.keys(value), ['totalBytes', 'upperBound', 'parts', ...(value.rulesUrl ? ['rulesUrl'] : [])], label);
  assert.equal(typeof value.upperBound, 'boolean', label);
  assert.equal(value.totalBytes, value.parts.reduce((sum, part) => sum + part.bytes, 0), label);
  for (const part of value.parts) {
    assert.deepEqual(Object.keys(part).sort(), ['bytes', 'fileCount', 'kind', 'licenses', 'licensesConfirmed', 'sources'], label);
    assert.equal(part.licensesConfirmed, true, label);
    assert.ok(Number.isSafeInteger(part.bytes) && part.bytes > 0 && part.fileCount >= 1, label);
    assert.ok(part.sources.length >= 1 && part.sources.at(-1).role === 'original', label);
    for (const source of part.sources) {
      assert.deepEqual(Object.keys(source), ['role', 'host', 'repository', 'revision', 'version'], label);
      assert.ok(source.host && Object.values(source).every((entry) => entry === null || typeof entry === 'string'), label);
    }
  }
}

/** The addresses that the named sources stand for are the ones that the set-up asks, in that order. */
function assertAsked(part, files, label) {
  assert.equal(part.fileCount, files.length, label);
  for (const file of files) {
    assert.equal(part.sources.length, file.urls.length, label);
    part.sources.forEach((source, index) => {
      const url = new URL(file.urls[index]);
      assert.equal(source.host, url.hostname, label);
      if (source.repository) assert.ok(url.pathname.startsWith(`/${source.repository}/resolve/${source.revision}/`), label);
    });
  }
}

const PARAKEET_LOCKS = {
  'parakeet-onnx-win-cpu-v1': 'windows-cpu', 'parakeet-onnx-win-cuda-v1': 'windows-cuda',
  'parakeet-onnx-linux-cpu-v1': 'linux-cpu', 'parakeet-onnx-linux-cuda-v1': 'linux-cuda', 'parakeet-mlx-metal-v1': 'macos-metal',
};

test('Parakeet states the pinned bytes, sources and licences of every adapter', (t) => {
  for (const { platform, arch, osRelease, base, gpu } of TARGETS) {
    const { userDataDir, resourcesPath } = tempRoot(t);
    for (const adapterId of [base, gpu].filter(Boolean)) {
      for (const [distributionMode, withRuntime] of [[DIRECT, true], [STORE, false]]) {
        const label = `${adapterId} ${distributionMode.distributionMode}`;
        const lock = readLock(`parakeet/${PARAKEET_LOCKS[adapterId]}.lock.json`);
        const status = getStatus({ userDataDir, resourcesPath, platform, arch, osRelease, adapterId, distributionMode });
        const entry = status.availableAdapters.find((adapter) => adapter.adapterId === adapterId);
        const { downloadFacts } = entry;
        assertFacts(downloadFacts, label);
        const pinned = [lock.model.files, lock.vad ? lock.vad.files : [], withRuntime ? lock.wheels : []];
        assert.deepEqual([downloadFacts.totalBytes, downloadFacts.upperBound], [sumOf(pinned.flat()), false], label);
        assert.equal(entry.downloadBytes, downloadFacts.totalBytes, label);
        const kinds = ['model', lock.vad && 'vad', withRuntime && 'runtime'].filter(Boolean);
        assert.deepEqual(downloadFacts.parts.map((part) => part.kind), kinds, label);
        const plan = downloadPlan(lock);
        const [model, ...others] = downloadFacts.parts;
        assertAsked(model, plan.filter((file) => file.kind === 'model'), label);
        assert.deepEqual(model.licenses, [lock.model.license], label);
        for (const part of others) {
          const isVad = part.kind === 'vad';
          assertAsked(part, plan.filter((file) => file.kind === (isVad ? 'vad' : 'wheel')), label);
          assert.deepEqual(part.licenses, unique((isVad ? [lock.vad] : lock.wheels).map((item) => item.license)), label);
        }
        // This folder has no shipped runtime, so a Store build cannot start a set-up.
        assert.deepEqual(status.downloadFacts, withRuntime ? downloadFacts : null, label);
      }
    }
  }
  const windows = readLock('parakeet/windows-cuda.lock.json');
  assert.equal(windows.model.license, 'CC-BY-4.0');
});

test('Parakeet says nothing when it is ready and names the most that a repair can download', (t) => {
  for (const target of TARGETS) {
    for (const kind of ['base', 'store', 'runtime']) {
      const paths = tempRoot(t);
      const lock = makeLock(target.baseDevice);
      const places = placesOf(paths, lock, target.base);
      const seed = (...parts) => install(places, parts, { device: target.baseDevice });
      const read = () => getStatus({
        ...paths, platform: target.platform, arch: target.arch, osRelease: target.osRelease, lock, adapterId: target.base,
        distributionMode: kind === 'store' ? STORE : DIRECT, packaged: kind === 'base',
      });
      const files = sumOf([...lock.model.files, ...lock.vad.files, ...(kind === 'runtime' ? lock.wheels : [])]);
      const expectFacts = (status, upperBound) => {
        const answer = read();
        assertFacts(answer.downloadFacts, `${target.platform} ${kind} ${status}`);
        assert.deepEqual([answer.status, answer.downloadFacts.totalBytes, answer.downloadFacts.upperBound], [status, files, upperBound]);
      };
      if (kind !== 'runtime') seed(kind);
      expectFacts('not-installed', false);
      seed('vad');
      expectFacts('not-installed', true); // The other adapter's set-up brought the speech detector.
      const shown = read().availableAdapters.find((adapter) => adapter.adapterId === target.base);
      assert.equal(shown.downloadFacts.upperBound, target.platform !== 'darwin');
      seed('model');
      write(path.join(places.model, 'config.json'), 'short');
      expectFacts('repair-required', true);
      seed('model', kind);
      if (kind === 'runtime') write(path.join(places.runtime, 'device.json'), { deviceAvailable: false, device: target.baseDevice });
      expectFacts('device-unavailable', true);
      if (kind === 'runtime') {
        seed('runtime');
        const ready = read();
        assert.deepEqual([ready.status, ready.downloadFacts], ['ready', null]);
        assertFacts(ready.repairFacts, target.platform);
        assert.deepEqual([ready.repairFacts.totalBytes, ready.repairFacts.upperBound], [sumOf(lock.wheels), false]);
        assert.deepEqual(ready.repairFacts.parts.map((part) => part.kind), ['runtime'], 'a repair keeps the model and the speech detector');
      } else {
        write(storeDeviceRecordPath(paths.userDataDir, target.base), { deviceAvailable: true, device: target.baseDevice });
        assert.deepEqual([read().status, read().repairFacts], ['ready', null], 'a shipped runtime is never downloaded');
      }
    }
  }
  assert.equal(getStatus({ platform: 'sunos', arch: 'x64' }).downloadFacts, null);
  const [windows] = TARGETS;
  const paths = tempRoot(t);
  install(placesOf(paths, makeLock('cpu'), windows.base), ['model']);
  const installed = getStatus({ ...paths, ...windows, adapterId: windows.base }).availableAdapters.find((adapter) => adapter.adapterId === windows.base);
  assert.deepEqual([installed.installed, installed.downloadFacts.upperBound], [true, true], 'a model that is there may be kept');
});

test('a Parakeet lock that cannot be described leaves the status as it was', (t) => {
  const [target] = TARGETS;
  const lock = makeLock('cpu', { wheels: [{ fileName: 'demo.whl', url: '', sizeBytes: 5 }] });
  const { status, downloadBytes, downloadFacts } = getStatus({ ...tempRoot(t), ...target, lock, adapterId: target.base, distributionMode: DIRECT });
  assert.deepEqual([status, downloadBytes, downloadFacts], ['not-installed', sumOf([...lock.model.files, ...lock.vad.files, ...lock.wheels]), null]);
});

/** Folders for a Qwen3-ASR install. A model file counts as large as it is pinned, unless it holds 'short'. */
function qwenInstall(t, runtimeId) {
  const { userDataDir } = tempRoot(t);
  const lock = readLock('qwen3-asr/qwen3-asr-models.lock.json');
  const runtime = lock.runtimes[runtimeId];
  const sizes = new Map(Object.values(lock.models).flatMap((model) => model.files).map((file) => [file.path, file.sizeBytes]));
  const pinned = (file, stat) => {
    const size = sizes.get(path.basename(file));
    if (size && stat.size !== 'short'.length) stat.size = size;
    return stat;
  };
  const fsModule = { ...fs, lstatSync: (file, options) => pinned(file, fs.lstatSync(file, options)) };
  const status = (options = {}) => qwen.getStatus({
    userDataDir, platform: runtime.platform, arch: runtime.arch, device: runtime.device, cpuSupportsAvx2: true, hasCuda13: true,
    totalRamBytes: 2 ** 35, freeRamBytes: 2 ** 34, fsModule, ...options,
  });
  const seedModel = (id, content = 'as large as pinned') => write(
    path.join(getQwen3AsrModelDir(userDataDir, id, lock.models[id].revision), lock.models[id].files[0].path), content);
  const seedRuntime = () => {
    write(getQwen3AsrRuntimeExecutablePath(userDataDir, runtime), 'program');
    write(path.join(getQwen3AsrRuntimeDir(userDataDir, runtimeId), 'install.json'),
      { schemaVersion: 1, runtimeId, archiveSha256: runtime.sha256, extractedFiles: [{ path: 'program' }] });
  };
  return { userDataDir, lock, runtime, status, seedModel, seedRuntime };
}
const FAST = 'qwen3-asr-0.6b';
const BEST = 'qwen3-asr-1.7b';

test('Qwen3-ASR states the model and the engine of this computer, with both model sources', async (t) => {
  const { runtimes } = readLock('qwen3-asr/qwen3-asr-models.lock.json');
  for (const runtimeId of Object.keys(runtimes)) {
    const { lock, runtime, status } = qwenInstall(t, runtimeId);
    const answer = await status({ cpuSupportsAvx2: runtime.cpuIsa !== 'legacy' });
    assert.equal(answer.runtimeId, runtimeId);
    for (const entry of answer.models) {
      const label = `${runtimeId} ${entry.id}`;
      const { downloadFacts } = entry;
      const pin = lock.models[entry.id];
      assertFacts(downloadFacts, label);
      assert.deepEqual([downloadFacts.totalBytes, downloadFacts.upperBound], [sumOf(pin.files) + runtime.sizeBytes, false], label);
      assert.equal(entry.downloadBytes, downloadFacts.totalBytes, label);
      const [model, engine, ...rest] = downloadFacts.parts;
      assert.deepEqual([model.kind, engine.kind, rest.length], ['model', 'runtime', 0], label);
      const plan = qwen.downloadPlan({ modelId: entry.id, runtimeSpec: runtime });
      assertAsked(model, plan.filter((file) => file.kind === 'model'), label);
      assert.deepEqual(model.sources.map((source) => source.role), ['copy', 'original'], label);
      assert.deepEqual([model.licenses, engine.licenses], [[pin.license], [runtime.license]], label);
      assert.deepEqual(engine.sources, [{
        role: 'original', host: new URL(runtime.url).hostname, repository: lock.runtimeProject, revision: null, version: lock.runtimeVersion,
      }], label);
    }
    const fast = answer.models.find((entry) => entry.id === FAST);
    assert.equal(fast.downloadFacts.parts[0].bytes, 1_006_809_760);
    assert.deepEqual([answer.downloadFacts, answer.downloadBytes], [fast.downloadFacts, fast.downloadBytes], 'the default model');
  }
});

test('Qwen3-ASR leaves out a model or an engine that is already there', async (t) => {
  const { lock, runtime, status, seedModel, seedRuntime } = qwenInstall(t, 'crispasr-win-x64-cuda13-v0.8.61');
  const modelBytes = sumOf(lock.models[FAST].files);
  const read = async (id = FAST) => {
    const entry = (await status()).models.find((model) => model.id === id);
    if (entry.downloadFacts) {
      assertFacts(entry.downloadFacts, entry.status);
      assert.deepEqual([entry.downloadFacts.totalBytes, entry.downloadFacts.upperBound], [entry.downloadBytes, false]);
    }
    return [entry.status, entry.downloadFacts && entry.downloadFacts.parts.map((part) => [part.kind, part.bytes])];
  };
  const engine = ['runtime', runtime.sizeBytes];
  assert.deepEqual(await read(), ['not-installed', [['model', modelBytes], engine]]);
  seedModel(FAST, 'short');
  assert.deepEqual(await read(), ['repair-required', [['model', modelBytes], engine]]);
  seedModel(FAST);
  assert.deepEqual(await read(), ['repair-required', [engine]]);
  seedRuntime();
  assert.deepEqual(await read(), ['ready', null]);
  assert.deepEqual(await read(BEST), ['not-installed', [['model', sumOf(lock.models[BEST].files)]]]);
  seedModel(FAST, 'short');
  assert.deepEqual(await read(), ['repair-required', [['model', modelBytes]]]);
  for (const refused of [{ distributionMode: STORE }, { hasCuda13: false }, { platform: 'sunos' }]) {
    const answer = await status(refused);
    assert.equal(answer.status, 'unsupported');
    assert.deepEqual([answer.downloadFacts, ...answer.models.map((model) => model.downloadFacts)], [null, null, null]);
  }
});

const SPEAKER_TARGETS = [['win32', 'x64'], ['darwin', 'arm64'], ['linux', 'x64']];
const GPU_READY = {
  cudaStatus: { installed: true },
  summaryCudaStatus: {
    statusCode: 'ready', ready: true, installed: true, deviceAvailable: true, runtimeLoadable: true, missingLibraries: [],
    matchedProfile: 'cuda13', driverVersion: '620.85.02', computeCapability: '8.9',
  },
};

test('Speaker identification is one part: every pinned model file, from our copy or the original', async (t) => {
  const [model] = AI_MODEL_CATALOG.diarization.models;
  for (const [platform, arch] of SPEAKER_TARGETS) {
    const { userDataDir } = tempRoot(t);
    const pack = model.packArtifacts[`${platform}-${arch}`].find((entry) => entry.kind === 'model-pack');
    const { diarization } = (await checkAiAddonSetupStatus({ userDataDir, platform, arch, env: {}, ...GPU_READY })).features;
    const { downloadFacts, estimatedDownloadBytes } = diarization.storage;
    assertFacts(downloadFacts, platform);
    assert.deepEqual([downloadFacts.totalBytes, downloadFacts.upperBound], [sumOf(pack.files), false], platform);
    assert.equal(estimatedDownloadBytes, downloadFacts.totalBytes, platform);
    const [part, ...rest] = downloadFacts.parts;
    assert.deepEqual([part.kind, part.licenses, rest], ['model', [model.license], []], platform);
    assertAsked(part, pack.files.map((file) => ({ urls: file.downloadUrls })), platform);
    assert.deepEqual(part.sources.map((source) => source.role), ['copy', 'original'], platform);
  }
});

test('Speaker identification says nothing when it is ready or cannot be set up', async (t) => {
  const { userDataDir } = tempRoot(t);
  const catalog = structuredClone(AI_MODEL_CATALOG);
  const [model] = catalog.diarization.models;
  const pack = model.packArtifacts['win32-x64'].find((entry) => entry.kind === 'model-pack');
  for (const file of [...pack.files, ...pack.requiredFiles]) file.sizeBytes = 5;
  const cli = path.join(userDataDir, 'speakrs-cli.exe');
  const read = async (options = {}) => {
    const status = await checkAiAddonSetupStatus({
      userDataDir, platform: 'win32', arch: 'x64', catalog, env: { SPEAKRS_CLI_PATH: cli }, ...GPU_READY, ...options,
    });
    const { status: state, storage: { downloadFacts } } = status.features.diarization;
    if (downloadFacts) assertFacts(downloadFacts, state);
    return [state, downloadFacts && downloadFacts.totalBytes, downloadFacts && downloadFacts.upperBound];
  };
  const all = 5 * pack.files.length;
  assert.deepEqual(await read(), ['notConfigured', all, false]);
  // The set-up refuses a packaged app without its program before it downloads anything.
  assert.deepEqual(await read({ env: { AVANEVIS_PACKAGED: '1' }, resourcesPath: userDataDir }), ['error', null, null]);
  assert.deepEqual(await read({ platform: 'win32', arch: 'arm64' }), ['unsupported', null, null]);

  write(cli, 'program');
  const installId = '0123456789abcdef0123456789abcdef';
  for (const file of pack.files) write(path.join(getNativeSpeakrsModelDir(userDataDir, model.packRevision, installId), ...file.path.split('/')), 'bytes');
  const save = (status) => saveAiAddonManifest({ userDataDir, catalog, manifest: {
    features: { diarization: { status, engine: 'speakrs', modelId: model.id, speakrsInstallId: installId } } } });
  save('error');
  assert.deepEqual(await read(), ['error', all, true], 'the files are there, and a repair keeps them if they match');
  save('ready');
  assert.deepEqual(await read(), ['ready', null, null]);
  fs.rmSync(path.join(getNativeSpeakrsModelDir(userDataDir, model.packRevision, installId), ...pack.files[0].path.split('/')));
  assert.deepEqual(await read(), ['error', all, false], 'one file is missing: the whole pack is downloaded again');
});

const licencesOf = (items) => unique(items.map((item) => item.license).filter(Boolean));

test('Summaries & Chat states the model files and the runtime of every model it offers', async (t) => {
  for (const [platform, arch] of SPEAKER_TARGETS) {
    const { userDataDir } = tempRoot(t);
    const runtime = AI_MODEL_CATALOG.summary.currentRuntimeArtifacts[`${platform}-${arch}`];
    const { summaryLibrary } = await checkAiAddonSetupStatus({ userDataDir, platform, arch, env: {}, ...GPU_READY });
    assert.equal(summaryLibrary.models.length, AI_MODEL_CATALOG.summary.models.length);
    for (const { modelId, downloadFacts, additionalDownloadBytes } of summaryLibrary.models) {
      const label = `${platform} ${modelId}`;
      const artifact = getSummaryArtifactForPlatform(modelId, platform, arch);
      const files = getSummaryArtifactFiles(artifact);
      assertFacts(downloadFacts, label);
      assert.equal(downloadFacts.rulesUrl, modelId === 'inkling-2-mini' ? 'https://avanevis.com/models.html#inkling-2-mini-rules' : undefined, label);
      assert.deepEqual([downloadFacts.totalBytes, downloadFacts.upperBound], [sumOf([...files, ...runtime.artifacts]), false], label);
      assert.equal(additionalDownloadBytes, downloadFacts.totalBytes, label);
      const [model, engine, ...rest] = downloadFacts.parts;
      assert.deepEqual([model.kind, engine.kind, rest.length], ['model', 'runtime', 0], label);
      assertAsked(model, files.map((file) => ({ urls: [file.downloadUrl] })), label);
      assert.deepEqual([model.licenses, engine.licenses], [[artifact.source.license], licencesOf(runtime.artifacts)], label);
      assert.deepEqual(engine.sources, [{
        role: 'original', host: new URL(runtime.artifacts[0].downloadUrl).hostname, repository: runtime.repository, revision: null, version: runtime.version,
      }], label);
    }
  }
  const noCard = await checkAiAddonSetupStatus({
    ...tempRoot(t), platform: 'linux', arch: 'x64', env: {}, summaryCudaStatus: { statusCode: 'noDevice' },
  });
  assert.deepEqual(unique(noCard.summaryLibrary.models.map((row) => row.downloadFacts)), [null], 'no graphics card that can run it');
  assert.equal(noCard.features.diarization.storage.downloadFacts, null);
});

test('Summaries & Chat leaves out what is already there, and says nothing when no set-up can start', async (t) => {
  const read = async (f, options = {}) => {
    const { summaryLibrary } = await checkAiAddonSetupStatus({
      userDataDir: f.userDataDir, platform: f.platform, arch: f.arch, catalog: f.catalog, env: {}, ...GPU_READY, ...options,
    });
    const { downloadFacts, additionalDownloadBytes } = summaryLibrary.models.find((row) => row.modelId === f.modelId);
    if (!downloadFacts) return null;
    assertFacts(downloadFacts, f.modelId);
    assert.equal(downloadFacts.totalBytes, additionalDownloadBytes);
    return [downloadFacts.upperBound, ...downloadFacts.parts.map((part) => [part.kind, part.fileCount, part.bytes])];
  };
  const f = createSummaryFixture(t, { kind: 'sharded' });
  const [first, second] = f.weights.map((text) => text.length);
  const runtime = ['runtime', f.runtime.artifacts.length, sumOf(f.runtime.artifacts)];
  assert.deepEqual(await read(f), [false, ['model', 2, first + second], runtime]);
  f.putWeights(0);
  assert.deepEqual(await read(f), [false, ['model', 1, second], runtime], 'a finished file is kept');
  f.putWeights(1);
  assert.deepEqual(await read(f), [false, runtime]);
  f.installRuntime();
  assert.deepEqual(await read(f), [false], 'only the check is left: zero bytes');
  f.saveRecord('ready');
  assert.equal(await read(f), null);
  f.putWeights(1, 'x'.repeat(second));
  assert.deepEqual(await read(f, { verifyChecksums: true }), [true, ['model', 2, first + second]], 'a repair keeps the file that matches');
  assert.equal(await read(f, { platform: 'win32', arch: 'arm64' }), null);

  const outdated = createSummaryFixture(t);
  outdated.putWeights(0);
  outdated.put(path.join(outdated.oldRuntimeDir, 'extract', outdated.oldRuntime.executableName), 'old');
  outdated.saveRecord('ready');
  assert.deepEqual(await read(outdated), [false, ['runtime', outdated.runtime.artifacts.length, sumOf(outdated.runtime.artifacts)]]);

  const store = createSummaryFixture(t);
  const resourcesPath = path.join(path.dirname(store.userDataDir), 'resources');
  const inStore = (ready) => read(store, {
    distributionMode: STORE, resourcesPath, cudaStatus: { systemCuda: { backends: { llamaCpp: { ready } } } },
  });
  assert.equal(await inStore(true), null, 'the shipped runtime is missing');
  store.put(path.join(resourcesPath, 'runtimes', 'llama-cpp', store.runtime.executableName), 'bundled');
  assert.deepEqual(await inStore(true), [false, ['model', 1, store.weights[0].length]]);
  assert.equal(await inStore(false), null, 'the graphics card cannot run it');

  const retired = createSummaryFixture(t, { kind: 'retired' });
  retired.saveRecord('ready');
  assert.equal(await read(retired), null, 'a retired model is never downloaded again');
  retired.putWeights(0);
  assert.deepEqual(await read(retired), [false, ['runtime', retired.runtime.artifacts.length, sumOf(retired.runtime.artifacts)]]);
});

test('the facts of the add-ons reach the page as the status states them', async (t) => {
  const { userDataDir } = tempRoot(t);
  const { platform, arch } = process;
  const as = (target) => { for (const key of ['platform', 'arch']) Object.defineProperty(process, key, { value: target[key] }); };
  t.after(() => as({ platform, arch }));
  as({ platform: 'win32', arch: 'x64' });
  const handlers = {};
  createAiAddonIpc({
    app: { getPath: () => userDataDir }, path, fs, assertTrustedRendererSender: () => {},
    getSummaryDeviceMemory: async () => ({}), getResidentSummaryModelState: () => null,
  }).registerIpc({ handle: (channel, handler) => { handlers[channel] = handler; } });
  const shown = await handlers['get-ai-addon-status']({}, {});
  const stated = await checkAiAddonSetupStatus({ userDataDir });
  assertFacts(shown.features.diarization.storage.downloadFacts);
  assert.deepEqual(shown.features.diarization.storage.downloadFacts, stated.features.diarization.storage.downloadFacts);
  const factsOf = (status) => status.summaryLibrary.models.map((row) => row.downloadFacts);
  factsOf(shown).forEach((downloadFacts) => assertFacts(downloadFacts, 'summaries'));
  assert.deepEqual(factsOf(shown), factsOf(stated));
});
