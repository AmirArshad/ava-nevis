'use strict';

// What the add-on status says about the models, runtimes and files on disk.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { GIB, sha256, createSummaryFixture, withLinuxLibraries } = require('./summary-setup-fixture');
const store = require('../../src/ai-addon/manifest-store');
const { getSummaryLanguagePolicy } = require('../../src/summary-language-policy');

const MEMORY = { totalBytes: 64 * GIB, availableBytes: 60 * GIB };
const STORE = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };

function statusOf(f, options = {}) {
  return store.checkAiAddonSetupStatus({
    userDataDir: f.userDataDir, platform: f.platform, arch: f.arch, catalog: f.catalog, env: {},
    cudaStatus: {}, summaryCudaStatus: { statusCode: 'ready', ready: true }, deviceMemory: MEMORY, ...options,
  });
}

const rowOf = (status, modelId) => status.summaryLibrary.models.find((row) => row.modelId === modelId);
const saveLibrary = (f, defaultModelId, models, features = {}) => store.saveAiAddonManifest({
  userDataDir: f.userDataDir,
  catalog: f.catalog,
  manifest: {
    features: { ...features, summary: models[defaultModelId] || {} },
    summaryLibrary: {
      defaultModelId,
      models: Object.fromEntries(Object.entries(models).map(([modelId, entry]) => [modelId, { modelId, ...entry }])),
    },
  },
});

// A file system that remembers what was hashed and which folders were listed.
function watchedFs(extra = {}) {
  const hashed = [];
  const listed = [];
  return {
    hashed,
    listed,
    fsModule: {
      ...fs,
      createReadStream: (target, ...rest) => {
        hashed.push(path.basename(target));
        return fs.createReadStream(target, ...rest);
      },
      readdirSync: (target, ...rest) => {
        listed.push(String(target));
        return fs.readdirSync(target, ...rest);
      },
      ...extra,
    },
  };
}

test('an unknown model is refused, and a model without a record gets the empty one', async (t) => {
  const f = createSummaryFixture(t, { kind: 'sharded' });
  await assert.rejects(statusOf(f, { summaryModelId: 'no-such-model' }), { message: 'Unknown summary model.' });

  saveLibrary(f, 'gemma-4-12b', { 'gemma-4-12b': { status: 'error', error: 'Earlier.', artifactId: 'gemma-artifact' } });
  const status = await statusOf(f, { summaryModelId: f.modelId });
  const { summary } = status.features;
  assert.deepEqual(
    [summary.status, summary.modelId, summary.error, summary.lastValidation], ['notConfigured', f.modelId, null, null],
  );
  assert.deepEqual(summary.languagePolicy, getSummaryLanguagePolicy(f.modelId, f.platform, f.arch));
  assert.equal(summary.artifact.modelId, f.modelId);
  assert.equal(status.summaryLibrary.defaultModelId, 'gemma-4-12b');
  const byDefault = await statusOf(f);
  assert.equal(byDefault.features.summary.modelId, 'gemma-4-12b', 'the default model when none is asked for');
  const row = rowOf(byDefault, f.modelId);
  assert.deepEqual([row.status, row.error], ['notConfigured', null], 'the default model lends no status to another row');
});

test('a manifest that cannot be read is reported', async (t) => {
  const f = createSummaryFixture(t);
  f.put(f.manifestPath, 'not json');
  const status = await statusOf(f);
  assert.ok(status.readError);
  assert.equal(status.manifestPath, f.manifestPath);
});

test('the row of a half-downloaded model has every field', async (t) => {
  const f = createSummaryFixture(t, { kind: 'sharded' });
  f.putWeights(0);
  const status = await statusOf(f);
  const [first, second] = f.weights.map((text) => text.length);
  const runtimeBytes = f.runtime.artifacts.reduce((sum, archive) => sum + archive.sizeBytes, 0);
  const row = rowOf(status, f.modelId);
  const storageFit = store.getSummaryStorageFit({
    userDataDir: f.userDataDir,
    artifact: f.artifact,
    runtimeArtifact: f.runtime,
    cache: await store.checkSummaryModelCache({ userDataDir: f.userDataDir, platform: f.platform, arch: f.arch, modelId: f.modelId, catalog: f.catalog }),
    runtimeCache: null,
    catalog: f.catalog,
  });
  assert.ok(storageFit.requiredBytes > 0);
  assert.equal(row.storageFit.requiredBytes, storageFit.requiredBytes);
  assert.equal(row.fit.status, 'likely_fits');
  assert.equal(row.fit.totalMemoryBytes, MEMORY.totalBytes);
  const { fit, storageFit: _storageFit, downloadFacts, ...rest } = row;
  assert.equal(downloadFacts.totalBytes, row.additionalDownloadBytes);
  assert.deepEqual(rest, {
    modelId: f.modelId, modelName: f.model.label, tier: f.model.tier, description: f.model.description,
    languagePolicy: getSummaryLanguagePolicy(f.modelId, f.platform, f.arch),
    languageSupport: f.model.languageSupport, makerUrl: f.model.makerUrl,
    installed: true, removalPending: false, residualBytes: 0, setupComplete: false, status: 'notConfigured', error: null,
    downloadBytes: first + second, modelWeightsValid: false, remainingModelDownloadBytes: second,
    runtimeDownloadBytes: runtimeBytes, runtimeBundled: false, additionalDownloadBytes: second + runtimeBytes,
    runtimeOutdated: false, estimatedInstalledBytes: first + second, installedBytes: first,
    peakFreeBytes: storageFit.requiredBytes, reclaimableBytes: first,
  });
});

test('the shared runtime counts as removable only for the last model that uses it', async (t) => {
  const f = createSummaryFixture(t);
  f.putWeights(0);
  f.installRuntime();
  for (const suffix of ['.staging', '.backup', '.adopting']) f.put(path.join(`${f.runtimeDir}${suffix}`, 'file'), 'four');
  f.put(path.join(f.oldRuntimeDir, 'file'), 'five5');
  const installed = fs.readFileSync(path.join(f.runtimeDir, 'extract', f.runtime.executableName)).length;
  const weights = f.weights[0].length;
  saveLibrary(f, f.modelId, { [f.modelId]: { status: 'ready' } });

  const status = await statusOf(f, { includeStorageSizes: true });
  const row = rowOf(status, f.modelId);
  assert.deepEqual(
    [row.status, row.setupComplete, row.modelWeightsValid, row.additionalDownloadBytes, row.remainingModelDownloadBytes],
    ['ready', true, true, 0, 0],
  );
  assert.equal(row.reclaimableBytes, weights + installed + 12);
  assert.equal(rowOf(status, 'gemma-4-12b').reclaimableBytes, 0, 'a model that is not installed frees nothing');
  assert.equal(status.summaryLibrary.sharedRuntimeBytes, installed + 12 + 5);
  assert.equal(status.summaryLibrary.installedBytes, installed + 12 + 5 + weights);
  assert.deepEqual(status.features.summary.fit, row.fit);
  assert.equal(status.features.summary.setupComplete, true);
  assert.equal(status.features.summary.storage.installedBytes, weights);
  assert.equal(status.footprint.totalInstalledBytes, weights);
  assert.equal(status.footprint.platform, 'win32');
  assert.equal(status.footprint.estimatedTotalInstalledBytes,
    status.features.summary.storage.estimatedInstalledBytes + status.features.diarization.storage.estimatedInstalledBytes);
  const quick = await statusOf(f);
  assert.equal(quick.features.summary.storage.installedBytes, null, 'sizes are read only when asked for');
  assert.equal(quick.features.diarization.storage.installedBytes, null);

  saveLibrary(f, f.modelId, { [f.modelId]: { status: 'ready' }, 'gemma-4-12b': { status: 'ready' } });
  const shared = await statusOf(f);
  assert.equal(rowOf(shared, f.modelId).reclaimableBytes, weights);
  const broken = rowOf(shared, 'gemma-4-12b');
  assert.deepEqual([broken.status, broken.error, broken.installed], ['error', 'Summary model cache is missing.', false]);
});

test('a waiting removal keeps its row and says how much is left', async (t) => {
  const f = createSummaryFixture(t);
  f.installRuntime();
  const runtimeBytes = fs.readFileSync(path.join(f.runtimeDir, 'extract', f.runtime.executableName)).length;
  saveLibrary(f, null, { [f.modelId]: { status: 'notConfigured', removalPending: true } });
  const row = rowOf(await statusOf(f), f.modelId);
  assert.deepEqual(
    [row.installed, row.removalPending, row.installedBytes, row.residualBytes, row.reclaimableBytes],
    [true, true, 0, runtimeBytes, runtimeBytes],
  );
});

test('a retired model is listed only while it has files, a ready record or a waiting removal', async (t) => {
  const f = createSummaryFixture(t, { kind: 'retired' });
  assert.equal(rowOf(await statusOf(f), f.modelId), undefined);
  f.putWeights(0);
  const row = rowOf(await statusOf(f), f.modelId);
  assert.deepEqual(
    [row.retired, row.replacedByModelId, row.replacedByModelName], [true, f.model.replacedByModelId, f.model.replacedByLabel],
  );
  f.model.replacedByModelId = undefined;
  f.model.replacedByLabel = undefined;
  const unnamed = rowOf(await statusOf(f), f.modelId);
  assert.deepEqual([unnamed.replacedByModelId, unnamed.replacedByModelName], [null, null]);
  fs.rmSync(f.modelFiles[0].filePath);
  for (const entry of [{ status: 'ready' }, { status: 'error', removalPending: true }]) {
    saveLibrary(f, null, { [f.modelId]: entry });
    assert.ok(rowOf(await statusOf(f), f.modelId), JSON.stringify(entry));
  }
});

test('an older runtime offers Repair, or says why this device cannot do it', async (t) => {
  const f = createSummaryFixture(t);
  f.putWeights(0);
  f.put(path.join(f.oldRuntimeDir, 'extract', f.oldRuntime.executableName), 'old');
  saveLibrary(f, f.modelId, { [f.modelId]: { status: 'ready' } });
  const status = await statusOf(f);
  const row = rowOf(status, f.modelId);
  const runtimeBytes = f.runtime.artifacts.reduce((sum, archive) => sum + archive.sizeBytes, 0);
  assert.equal(status.features.summary.runtimeOutdated, true);
  assert.equal(row.runtimeOutdated, true);
  assert.equal(row.status, 'ready');
  assert.equal(row.repairAvailable, true);
  assert.ok(row.repairMessage);
  assert.equal(row.repairMessage, status.features.summary.runtimeCache.repairMessage);
  assert.equal('repairBlockedReason' in row, false);
  assert.equal(row.repairFit.totalMemoryBytes, MEMORY.totalBytes);
  assert.equal(row.repairFit.status, row.fit.status);
  assert.deepEqual([row.runtimeDownloadBytes, row.additionalDownloadBytes], [runtimeBytes, runtimeBytes]);
  assert.equal(row.reclaimableBytes, f.weights[0].length + 3, 'the older runtime is the one it would free');

  const blocked = rowOf(await statusOf(f, { deviceMemory: { totalBytes: 1, availableBytes: 1 } }), f.modelId);
  assert.equal(blocked.repairAvailable, false);
  assert.equal(blocked.repairBlockedReason, 'Needs more graphics memory than this GPU has. Choose a smaller model.');
  assert.equal(blocked.repairFit.blocked, true);
  const noCuda = rowOf(await statusOf(f, { platform: 'win32', deviceMemory: { ...MEMORY, gpuCompatibility: 'incompatible' } }), f.modelId);
  assert.equal(noCuda.repairBlockedReason, 'An NVIDIA GPU is required for this local model.');
});

test('a Store row never offers a runtime download and frees only the model', async (t) => {
  const f = createSummaryFixture(t);
  f.putWeights(0);
  f.installRuntime();
  const resourcesPath = path.join(path.dirname(f.userDataDir), 'resources');
  f.put(path.join(resourcesPath, 'runtimes', 'llama-cpp', f.runtime.executableName), 'bundled');
  saveLibrary(f, f.modelId, { [f.modelId]: { status: 'ready' } });
  const status = await statusOf(f, { distributionMode: STORE, resourcesPath, includeStorageSizes: true });
  const row = rowOf(status, f.modelId);
  assert.deepEqual(
    [row.runtimeBundled, row.runtimeDownloadBytes, row.additionalDownloadBytes, row.reclaimableBytes, row.runtimeOutdated],
    [true, 0, 0, f.weights[0].length, false],
  );
  assert.equal(status.summaryLibrary.sharedRuntimeBytes, 0);
  assert.equal(status.features.summary.storage.bundledRuntime, true);
  assert.equal(status.features.summary.storage.runtimeBytes, 0);
  const other = rowOf(status, 'gemma-4-12b');
  assert.deepEqual([other.runtimeBundled, other.runtimeDownloadBytes], [true, 0]);
  assert.equal(other.additionalDownloadBytes, other.remainingModelDownloadBytes);
});

test('a checksum error of an earlier full check is remembered without hashing again', async (t) => {
  const cases = [
    [{ error: 'The checksum is wrong.' }, 'The checksum is wrong.'],
    [{ error: null, lastValidation: { status: 'error', message: 'Old Checksum text.' } }, 'Old Checksum text.'],
    [{ error: 'Get replacement model weights.' }, 'Get replacement model weights.'],
    [{ error: 'Other.', lastValidation: { status: 'error', message: 'A checksum failed.' } }, 'Other.'],
    [{ error: 'The disk is full.' }, null],
    [{ error: 'The checksum is wrong.', status: 'notConfigured' }, null],
  ];
  for (const [entry, reason] of cases) {
    const f = createSummaryFixture(t);
    f.putWeights(0);
    f.installRuntime();
    saveLibrary(f, f.modelId, { [f.modelId]: { status: 'error', ...entry } });
    const { cache } = (await statusOf(f)).features.summary;
    const expected = reason ? [false, 'mismatch', 'error', reason] : [true, 'notChecked', 'installed', null];
    assert.deepEqual([cache.valid, cache.checksumStatus, cache.validationStatus, cache.reason], expected, JSON.stringify(entry));
    assert.equal(cache.installed, true);
    // The same record on a model that is not the selected one.
    const row = rowOf(await statusOf(f, { summaryModelId: 'gemma-4-12b' }), f.modelId);
    assert.deepEqual([row.modelWeightsValid, row.installed], [!reason, true]);
    assert.equal(row.remainingModelDownloadBytes, reason ? f.weights[0].length : 0);
    const checked = await statusOf(f, { verifyChecksums: true });
    assert.equal(checked.features.summary.cache.checksumStatus, 'match', 'a full check wins over the record');
  }
});

test('a missing model is not called damaged because of an old checksum error', async (t) => {
  const f = createSummaryFixture(t);
  saveLibrary(f, f.modelId, { [f.modelId]: { status: 'error', error: 'The checksum is wrong.' } });
  const status = await statusOf(f);
  assert.equal(status.features.summary.cache.checksumStatus, 'notChecked');
  assert.equal(rowOf(await statusOf(f, { summaryModelId: 'gemma-4-12b' }), f.modelId).installed, false);
});

// One speaker model file, pinned to a few bytes.
function addSpeakerModel(f) {
  const text = 'speaker model';
  const file = { path: 'speakers.bin', fileName: 'speakers.bin', sha256: sha256(text), sizeBytes: text.length };
  const model = structuredClone(f.catalog.diarization.models[0]);
  const key = `${f.platform}-${f.arch}`;
  model.packArtifacts = {
    [key]: [{
      id: 'speakers-test', kind: 'model-pack', transport: 'files', sizeBytes: text.length, requiredFiles: [file],
      files: [{ ...file, downloadUrl: 'https://huggingface.co/example/models/resolve/pinned/speakers.bin' }],
    }],
  };
  model.packRevision = 'test-revision';
  f.catalog.diarization = { ...f.catalog.diarization, models: [model] };
  const installId = 'a'.repeat(32);
  const target = path.join(store.getSpeakrsModelRevisionDir(f.userDataDir, 'test-revision'), installId, 'speakers.bin');
  f.put(target, text);
  const cliPath = path.join(f.userDataDir, 'bin', store.getSpeakrsCliExecutableName(f.platform));
  f.put(cliPath, 'cli');
  return { target, cliPath, installId };
}

test('each option hashes only the files it asks for', async (t) => {
  const f = createSummaryFixture(t, { platform: 'darwin', arch: 'arm64' });
  const { installId } = addSpeakerModel(f);
  f.putWeights(0);
  f.installRuntime();
  const other = f.catalog.summary.models.find((model) => model.id === 'gemma-4-12b');
  for (const holder of [other.artifact, ...Object.values(other.artifact.platformArtifacts)]) {
    Object.assign(holder, { sha256: sha256('other'), estimatedSizeBytes: 5 });
  }
  const otherFile = other.artifact.fileName || other.artifact.platformArtifacts['darwin-arm64'].fileName;
  f.put(path.join(store.getSummaryModelCacheDir(f.userDataDir, other.id), otherFile), 'other');
  saveLibrary(f, f.modelId, { [f.modelId]: { status: 'ready' }, [other.id]: { status: 'ready' } }, { diarization: { speakrsInstallId: installId } });
  const own = path.basename(f.modelFiles[0].filePath);

  const cases = [
    [{}, []],
    [{ verifyChecksums: true }, ['speakers.bin', own, otherFile]],
    [{ verifyChecksums: true, verifySelectedSummaryOnly: true }, [own]],
    [{ verifyChecksums: true, summaryModelId: f.modelId }, ['speakers.bin', own]],
    [{ computeAdmission: true }, ['speakers.bin']],
    [{ computeAdmission: true }, []],
    [{ verifyChecksumsIfChanged: true }, []],
    [{ verifyChecksums: true, verifyChecksumsIfChanged: true }, ['speakers.bin', own, otherFile]],
    [{ verifyChecksums: true, verifyChecksumsIfChanged: true }, ['speakers.bin']],
  ];
  for (const [options, expected] of cases) {
    const watched = watchedFs();
    await statusOf(f, { ...options, fsModule: watched.fsModule });
    const files = watched.hashed.filter((name) => [own, otherFile, 'speakers.bin'].includes(name));
    assert.deepEqual(files.sort(), [...expected].sort(), JSON.stringify(options));
  }
});

test('a drive that keeps no change time gets the runtime files read at every check', async (t) => {
  // Linux checks its libraries a second time, from another memory than the other files.
  for (const platform of ['win32', 'linux']) {
    const f = createSummaryFixture(t, { platform });
    f.installRuntime();
    let ctimeMs;
    const base = platform === 'linux' ? withLinuxLibraries() : fs;
    const hashed = [];
    const fsModule = {
      ...base,
      createReadStream: (target, ...rest) => {
        hashed.push(path.basename(target));
        return fs.createReadStream(target, ...rest);
      },
      statSync: (target, ...rest) => {
        const stat = base.statSync(target, ...rest);
        return ctimeMs === 'real' ? stat : Object.assign(stat, { ctimeMs });
      },
    };
    const check = async () => {
      const cache = await store.checkSummaryRuntimeCache({
        userDataDir: f.userDataDir, platform, arch: f.arch, modelId: f.modelId, catalog: f.catalog, fsModule,
        verifyChecksum: true, verifyChecksumIfChanged: true,
      });
      return { valid: cache.valid, reason: cache.reason, hashed: hashed.splice(0) };
    };
    ctimeMs = 'real';
    const full = await check();
    assert.equal(full.valid, true, full.reason);
    assert.ok(full.hashed.length > 0);
    assert.deepEqual((await check()).hashed, [], `${platform}: a drive with change times reads each file once`);
    for (ctimeMs of [0, undefined]) {
      for (let i = 0; i < 2; i += 1) {
        assert.deepEqual(await check(), full, `${platform}, change time ${ctimeMs}, check ${i}`);
      }
    }
    ctimeMs = 0;
    const [first] = f.runtime.artifacts.flatMap((archive) => archive.requiredFiles);
    const target = path.join(f.runtimeDir, 'extract', ...first.path.split('/'));
    const { atime, mtime } = fs.statSync(target);
    fs.writeFileSync(target, 'x'.repeat(first.sizeBytes));
    fs.utimesSync(target, atime, mtime);
    assert.match((await check()).reason, /hash mismatch/, platform);
  }
});

test('Speaker ID is complete only with its models and its program', async (t) => {
  const f = createSummaryFixture(t, { platform: 'darwin', arch: 'arm64' });
  const { target, cliPath, installId } = addSpeakerModel(f);
  store.saveAiAddonManifest({
    userDataDir: f.userDataDir,
    catalog: f.catalog,
    manifest: { features: { diarization: { status: 'ready', engine: 'speakrs', speakrsInstallId: installId } } },
  });
  const speakers = async (env, options) => (await statusOf(f, { env, ...options })).features.diarization;
  const ready = await speakers({ SPEAKRS_CLI_PATH: cliPath }, { includeStorageSizes: true });
  assert.deepEqual(
    [ready.engine, ready.status, ready.setupComplete, ready.recommended, ready.cliPresent, ready.cliPath, ready.cliMissingMessage],
    ['speakrs', 'ready', true, true, true, cliPath, null],
  );
  assert.deepEqual(ready.cache, {
    cacheDir: store.getSpeakrsModelCacheDir(f.userDataDir), provider: 'huggingface', managedBy: 'speakrs',
  });
  assert.equal(ready.storage.installedBytes, 'speaker model'.length);
  assert.equal(ready.packCache.valid, true);

  const noProgram = await speakers({ AVANEVIS_PACKAGED: '1' }, { resourcesPath: path.join(f.userDataDir, 'nowhere') });
  assert.deepEqual([noProgram.setupComplete, noProgram.cliPresent, noProgram.cliPath], [false, false, null]);
  assert.equal(noProgram.cliMissingMessage, store.SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE);

  fs.writeFileSync(target, 'damaged model');
  const damaged = await speakers({ SPEAKRS_CLI_PATH: cliPath }, { verifyChecksums: true });
  assert.deepEqual([damaged.setupComplete, damaged.status, damaged.packCache.checksumStatus], [false, 'error', 'mismatch']);

  const windows = createSummaryFixture(t);
  assert.equal((await statusOf(windows)).features.diarization.recommended, false);
});

test('each model folder is measured once', async (t) => {
  const f = createSummaryFixture(t);
  f.putWeights(0);
  f.installRuntime();
  saveLibrary(f, f.modelId, { [f.modelId]: { status: 'ready' } });
  const watched = watchedFs();
  await statusOf(f, { fsModule: watched.fsModule });
  const modelDir = path.dirname(f.modelFiles[0].filePath);
  assert.equal(watched.listed.filter((dir) => dir === modelDir).length, 1);
});

test('free space comes from the add-on folder, or the profile when it does not exist yet', async (t) => {
  const f = createSummaryFixture(t);
  fs.mkdirSync(f.userDataDir, { recursive: true });
  const addonDir = path.dirname(f.manifestPath);
  const statfsSync = (target) => ({ bavail: target === addonDir ? 3 : 2, bsize: 10 });
  const available = async (method) => (
    (await statusOf(f, { fsModule: { ...fs, statfsSync: method } })).summaryLibrary.availableBytes
  );
  assert.equal(await available(statfsSync), 20);
  fs.mkdirSync(addonDir);
  assert.equal(await available(statfsSync), 30);
  assert.equal(await available(() => { throw new Error('no volume'); }), null);
});

test('Linux: an older CUDA 12 runtime keeps the admission it had, from the record of its own model', async (t) => {
  const f = createSummaryFixture(t, { platform: 'linux' });
  f.putWeights(0);
  f.installRuntime();
  const cuda12 = {
    statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda12',
  };
  const summaryCudaStatus = { statusCode: 'missing', ready: false };
  const fsModule = withLinuxLibraries();
  saveLibrary(f, f.modelId, { [f.modelId]: { status: 'ready' } });
  const admitted = await statusOf(f, { cudaStatus: cuda12, summaryCudaStatus, fsModule });
  assert.equal(admitted.features.summary.availability.supported, true);
  assert.equal(admitted.features.summary.status, 'ready');
  assert.equal(rowOf(admitted, f.modelId).status, 'ready');

  const refused = await statusOf(f, { cudaStatus: { ...cuda12, statusCode: 'missing', installed: false, runtimeLoadable: false }, summaryCudaStatus, fsModule });
  assert.equal(refused.features.summary.availability.supported, false);
  assert.equal(refused.features.summary.status, 'unsupported');
  assert.equal(rowOf(refused, f.modelId).status, 'unsupported');
  assert.equal(rowOf(refused, f.modelId).fit.blocked, true);

  saveLibrary(f, null, { 'gemma-4-12b': { status: 'ready' } });
  const noRecord = await statusOf(f, { cudaStatus: cuda12, summaryCudaStatus, summaryModelId: f.modelId, fsModule });
  assert.equal(noRecord.features.summary.status, 'notConfigured');
});
