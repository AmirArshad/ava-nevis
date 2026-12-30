'use strict';

// Every answer of the passive Parakeet status, for real folders, on each supported computer.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const catalog = require('../../src/main/transcription-engine-catalog');
const { getStatus, invalidateStatusCache, modelDir, runtimeDir, storeDeviceRecordPath } = require('../../src/main/parakeet-setup');
const { LINUX, STORE, DIRECT, TARGETS, install, makeLock, placesOf, tempRoot, write } = require('./parakeet-install-fixture');

const INVALID = 'PARAKEET_ARTIFACT_INVALID';
const OUTDATED_MODEL = 'An earlier Parakeet model is installed. Use Repair in Settings to download the one this version of AvaNevis needs.';
const OUTDATED_RUNTIME = 'An earlier Parakeet runtime is installed. Use Repair in Settings to download the one this version of AvaNevis needs.';
const NO_CUDA = 'Parakeet GPU requires NVIDIA CUDA 13 Toolkit and cuDNN 9 (for CUDA 13).';
const deviceCode = (device) => (device === 'cpu' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_GPU_UNAVAILABLE');

/** An install of `kind`: 'base' and 'store' ship their runtime, 'download' keeps it in the user data. */
function createInstall(t, target, { kind = 'download', device = target.baseDevice, lock: extra } = {}) {
  const paths = tempRoot(t);
  const lock = makeLock(device, extra);
  const adapterId = device === 'cuda' ? target.gpu : target.base;
  const places = placesOf(paths, lock, adapterId);
  const { platform, arch, osRelease } = target;
  const status = (options = {}) => getStatus({
    userDataDir: paths.userDataDir, platform, arch, osRelease, lock, adapterId, resourcesPath: paths.resourcesPath,
    distributionMode: kind === 'store' ? STORE : DIRECT, packaged: kind === 'base', ...options,
  });
  /** The status without the fields that every answer of this install shares. */
  const answer = (options = {}) => {
    const { ok, engine, adapterId: adapter, device: shown, executionPrecision, modelId, downloadFacts, repairFacts, modelFacts, ...rest } = status({ _skipMetadata: true, includeStorage: false, ...options });
    // A shipped runtime that is broken stops a set-up before it downloads anything.
    const nothingToDownload = rest.status === 'ready' || (kind !== 'download' && !rest.runtimeDir);
    assert.equal(downloadFacts === null, nothingToDownload, JSON.stringify(rest));
    // A repair of a ready install downloads the runtime again, unless it ships inside the app.
    assert.equal(repairFacts?.totalBytes ?? null, rest.status === 'ready' && kind === 'download' ? lock.wheels[0].sizeBytes : null);
    assert.ok(!kind || modelFacts.totalBytes > 0, 'every answer names the files of the model');
    if (downloadFacts) assert.deepEqual([downloadFacts.totalBytes, downloadFacts.upperBound], [rest.downloadBytes || downloadFacts.totalBytes, rest.status !== 'not-installed']);
    assert.deepEqual([ok, engine, adapter, shown, executionPrecision, modelId],
      [true, 'parakeet', adapterId, device, lock.executionPrecision, 'parakeet-tdt-0.6b-v3']);
    return rest;
  };
  return { ...paths, lock, adapterId, places, status, answer, device, seed: (...parts) => install(places, parts, { device }) };
}

test('a shipped runtime that is missing or built for another Python asks for a repair', (t) => {
  for (const target of TARGETS) {
    for (const [kind, message, code] of [
      ['base', 'The Parakeet runtime that ships with AvaNevis is missing or empty. Reinstall AvaNevis.', 'PARAKEET_RUNTIME_INVALID'],
      ['store', 'Bundled Parakeet runtime directory is missing.', 'STORE_BUNDLED_RUNTIME_MISSING'],
    ]) {
      const { answer, seed, places } = createInstall(t, target, { kind });
      const missing = { status: 'repair-required', code, bundledRuntime: true, message };
      assert.deepEqual(answer(), { ...missing, installed: false }, `${target.platform} ${kind}`);
      seed('vad');
      assert.deepEqual(answer(), { ...missing, installed: true });
      fs.rmSync(places.vad, { recursive: true });
      seed('model');
      assert.deepEqual(answer(), { ...missing, installed: true });

      seed(kind);
      write(path.join(places[kind], 'pkg', 'fast.cpython-313-x86_64-linux-gnu.so'), 'native');
      const { message: text, ...rest } = answer();
      assert.match(text, /cp313/);
      assert.deepEqual(rest, { status: 'repair-required', code: rest.code, bundledRuntime: true, installed: true,
        abiMismatch: true, expectedPythonAbi: 'cp314', foundPythonAbis: ['cp313'] });
      assert.ok(rest.code);
    }
  }
});

test('with a shipped runtime only the model, the speech detector and the device can be missing', (t) => {
  for (const target of TARGETS) {
    for (const kind of ['base', 'store']) {
      const { answer, seed, places, userDataDir, lock, adapterId, device } = createInstall(t, target, { kind });
      const bundled = { bundledRuntime: true, runtimeDir: places[kind] };
      const damaged = { status: 'repair-required', code: INVALID, installed: true, ...bundled };
      const files = lock.model.files[0].sizeBytes + lock.vad.files[0].sizeBytes;
      const absent = { downloadBytes: files, requiredFreeBytes: Math.ceil(files * 1.15), ...bundled };
      seed(kind);
      assert.deepEqual(answer(), { status: 'not-installed', ...absent }, `${target.platform} ${kind}`);
      const previous = modelDir(userDataDir, catalog.PREVIOUS_ONNX_MODEL_REVISION, lock.executionPrecision);
      fs.mkdirSync(previous, { recursive: true });
      assert.deepEqual(answer(), { status: 'repair-required', code: INVALID, installed: true, modelOutdated: true, message: OUTDATED_MODEL, ...absent });

      seed('model');
      assert.deepEqual(answer(), damaged, 'no speech detector');
      seed('vad');
      write(path.join(places.vad, 'silero_vad.onnx'), 'short');
      assert.deepEqual(answer(), damaged, 'damaged speech detector');
      seed('vad');
      write(path.join(places.model, 'config.json'), 'short');
      assert.deepEqual(answer(), damaged, 'damaged model');
      seed('model');
      const unavailable = { status: 'device-unavailable', code: deviceCode(device), installed: true, ...bundled };
      assert.deepEqual(answer(), unavailable, 'device never tried');
      const deviceRecord = storeDeviceRecordPath(userDataDir, adapterId);
      write(deviceRecord, { deviceAvailable: false, device });
      assert.deepEqual(answer(), unavailable, 'device refused');
      write(deviceRecord, { deviceAvailable: true, device });
      assert.deepEqual(answer(), { status: 'ready', artifactRevision: lock.model.revision, runtimeLockId: lock.lockDigest, installed: true, ...bundled });
    }
  }
});

test('a device record from before the runtime was shipped still counts, in Direct builds only', (t) => {
  for (const target of TARGETS) {
    const aliases = catalog.COMPATIBLE_RUNTIME_LOCK_ALIASES[target.base];
    for (const [kind, digest, expected] of [
      ['base', 'ab'.repeat(32), 'ready'], ...aliases.map((alias) => ['base', alias, 'ready']),
      ['base', 'cd'.repeat(32), 'device-unavailable'], ['store', 'ab'.repeat(32), 'device-unavailable'],
    ]) {
      const { answer, seed, userDataDir, adapterId, device } = createInstall(t, target, { kind });
      seed(kind, 'model', 'vad');
      const file = path.join(runtimeDir(userDataDir, adapterId, digest), 'device.json');
      write(file, { deviceAvailable: true, device });
      assert.equal(answer().status, expected, `${target.platform} ${kind} ${digest}`);
      write(file, { deviceAvailable: true, device: 'other' });
      assert.equal(answer().status, 'device-unavailable');
    }
  }
  const store = createInstall(t, LINUX, { kind: 'store', device: 'cuda' });
  store.seed('store', 'model', 'vad');
  assert.equal(store.answer().code, 'PARAKEET_GPU_UNAVAILABLE');
});

test('a Store build on Windows follows the CUDA check of now, not the device record', (t) => {
  const [windows] = TARGETS;
  const gpu = (parakeetGpu) => ({ backends: { parakeetGpu } });
  const { answer, seed, userDataDir, adapterId, places } = createInstall(t, windows, { kind: 'store', device: 'cuda' });
  seed('store', 'model', 'vad');
  write(storeDeviceRecordPath(userDataDir, adapterId), { deviceAvailable: true, device: 'cuda' });
  const refused = (message) => ({ status: 'device-unavailable', code: 'PARAKEET_GPU_UNAVAILABLE', installed: true, bundledRuntime: true, runtimeDir: places.store, message });
  for (const [systemCuda, message] of [
    [null, NO_CUDA], [{}, NO_CUDA], [{ backends: {} }, NO_CUDA], [gpu({ ready: false }), NO_CUDA],
    [gpu({ ready: false, reason: 'No cuDNN.' }), 'No cuDNN.'], [gpu({ ready: 'yes', reason: 'No cuDNN.', guidance: 'Install cuDNN.' }), 'Install cuDNN.'],
  ]) assert.deepEqual(answer({ systemCuda }), refused(message));
  assert.equal(answer().status, 'ready');
  assert.equal(answer({ systemCuda: gpu({ ready: true }) }).status, 'ready');
  // Only the Windows Store GPU adapter reads it.
  assert.equal(answer({ systemCuda: null, platform: 'linux' }).status, 'ready');
  for (const [target, options] of [[windows, { kind: 'store' }], [windows, { kind: 'base' }]]) {
    const other = createInstall(t, target, options);
    other.seed(options.kind, 'model', 'vad');
    write(storeDeviceRecordPath(other.userDataDir, other.adapterId), { deviceAvailable: true, device: 'cpu' });
    assert.equal(other.answer({ systemCuda: null }).status, 'ready');
  }
  const direct = createInstall(t, windows, { device: 'cuda' });
  direct.seed('runtime', 'model', 'vad');
  assert.equal(direct.answer({ systemCuda: null }).status, 'ready');
});

test('a downloaded install is ready only when every part and the device are', (t) => {
  for (const target of TARGETS) {
    for (const device of target.gpu ? [target.baseDevice, 'cuda'] : [target.baseDevice]) {
      const damaged = { status: 'repair-required', code: INVALID, installed: true };
      const setUp = () => createInstall(t, target, { device });
      const empty = setUp();
      const files = [...empty.lock.model.files, ...empty.lock.vad.files, ...empty.lock.wheels].reduce((sum, file) => sum + file.sizeBytes, 0);
      const extracted = empty.lock.wheels[0].extractedFiles[0].sizeBytes;
      const name = `${target.platform} ${device}`;
      assert.deepEqual(empty.answer(), { status: 'not-installed', downloadBytes: files, requiredFreeBytes: Math.ceil((files + extracted) * 1.15) }, name);
      for (const [label, parts, damage] of [
        ['model only', ['model', 'vad']], ['runtime only', ['runtime', 'vad']], ['no speech detector', ['runtime', 'model']],
        ['damaged model', ['runtime', 'model', 'vad'], ['model', 'config.json']],
        ['damaged runtime', ['runtime', 'model', 'vad'], ['runtime', 'pkg', 'data.bin']],
        ['damaged speech detector', ['runtime', 'model', 'vad'], ['vad', 'silero_vad.onnx']],
      ]) {
        const { seed, answer, places } = setUp();
        seed(...parts);
        if (damage) write(path.join(places[damage[0]], ...damage.slice(1)), 'short');
        assert.deepEqual(answer(), damaged, `${name}: ${label}`);
      }
      const { seed, answer, places, lock } = setUp();
      seed('runtime', 'model', 'vad');
      const ready = { status: 'ready', artifactRevision: lock.model.revision, runtimeLockId: lock.lockDigest, installed: true };
      assert.deepEqual(answer(), ready, name);
      write(path.join(places.runtime, 'extra.txt'), 'not pinned');
      assert.deepEqual(answer(), damaged, `${name}: extra file`);
      assert.deepEqual(answer({ _skipRuntimeTreeCheck: true }), ready, `${name}: extra file, folder not read`);
      fs.rmSync(path.join(places.runtime, 'extra.txt'));
      write(path.join(places.runtime, 'device.json'), { deviceAvailable: false, device });
      assert.deepEqual(answer(), { status: 'device-unavailable', code: deviceCode(device), installed: true }, `${name}: device refused`);
    }
  }
  const plain = createInstall(t, LINUX, { lock: { vad: false } });
  plain.seed('runtime', 'model');
  assert.equal(plain.answer().status, 'ready');
});

test('a downloaded runtime for another Python asks for a repair', (t) => {
  for (const target of TARGETS) {
    const { seed, answer, places } = createInstall(t, target);
    seed('runtime', 'model', 'vad');
    write(path.join(places.runtime, 'pkg', 'fast.cp313-win_amd64.pyd'), 'native');
    const { message, ...rest } = answer();
    assert.match(message, /Use Repair in Settings to reinstall Parakeet for Python 3\.14\./);
    assert.deepEqual(rest, { status: 'repair-required', code: INVALID, installed: true, abiMismatch: true, expectedPythonAbi: 'cp314', foundPythonAbis: ['cp313'] });
    assert.equal(answer({ _skipRuntimeTreeCheck: true }).status, 'ready');
    // A matching Python leaves the file itself, which the lock does not list.
    assert.deepEqual(answer({ expectedPythonVersion: '3.13' }), { status: 'repair-required', code: INVALID, installed: true });
  }
  for (const [python, expectedPythonVersion, mismatch] of [['3.13', null, undefined], ['3.13', '3.14', true], [undefined, null, true]]) {
    const { seed, answer, places } = createInstall(t, LINUX, { lock: { python } });
    seed('runtime', 'model', 'vad');
    write(path.join(places.runtime, 'pkg', 'fast.cp313-win_amd64.pyd'), 'native');
    assert.equal(answer({ expectedPythonVersion }).abiMismatch, mismatch);
  }
});

test('an earlier runtime generation is named only while the current one is missing', (t) => {
  const earlier = { status: 'repair-required', code: INVALID, installed: true, runtimeOutdated: true, message: OUTDATED_RUNTIME };
  for (const target of TARGETS) {
    const { seed, answer, userDataDir, adapterId } = createInstall(t, target);
    const old = runtimeDir(userDataDir, adapterId, 'cd'.repeat(32));
    write(path.join(old, 'pkg', 'data.bin'), 'old');
    assert.deepEqual(answer(), earlier, target.platform);
    write(path.join(old, 'pkg', 'fast.cp313-win_amd64.pyd'), 'native');
    fs.mkdirSync(path.join(old, 'nvidia_cublas_cu12-12.8.dist-info'));
    const abi = { abiMismatch: true, expectedPythonAbi: 'cp314', foundPythonAbis: ['cp313'] };
    assert.deepEqual(answer(), { ...earlier, legacyCudaMajor: 12, ...abi });
    seed('runtime', 'vad');
    assert.deepEqual(answer(), { status: 'repair-required', code: INVALID, installed: true });
    seed('model');
    assert.equal(answer().status, 'ready');
  }
});

test('an unsupported computer is refused with its reason', () => {
  const options = { platform: 'sunos', arch: 'x64', _skipMetadata: true };
  const refused = { ok: true, engine: 'parakeet', status: 'unsupported', downloadFacts: null, repairFacts: null, message: 'Parakeet is not available on sunos x64.', code: 'PARAKEET_UNSUPPORTED_TARGET' };
  assert.deepEqual(getStatus(options), refused);
  assert.deepEqual(getStatus({ ...options, distributionMode: STORE }), { ...refused, bundledRuntime: true });
  assert.deepEqual(getStatus({ ...options, _skipMetadata: false }), { ...refused, legacyV2Installed: false, legacyV2Bytes: 0 });
});

test('sizes, the other adapters and old models are added unless they are not wanted', (t) => {
  for (const target of TARGETS) {
    const { status, seed, userDataDir, lock } = createInstall(t, target, { lock: { model: { ...makeLock('cpu').model, id: 'a-model' } } });
    seed('model');
    write(path.join(modelDir(userDataDir, catalog.LEGACY_PARAKEET_MODEL_REVISIONS[0]), 'old.bin'), '12345');
    const full = status();
    assert.equal(full.modelId, 'a-model');
    assert.deepEqual([full.legacyV2Installed, full.legacyV2Bytes, full.storageBytes], [true, 5, 5 + lock.model.files[0].sizeBytes]);
    assert.deepEqual(full.availableAdapters.map((adapter) => adapter.adapterId), target.gpu ? [target.gpu, target.base] : [target.base]);
    const { storageBytes, ...rest } = full;
    assert.ok(storageBytes);
    assert.deepEqual(status({ includeStorage: false }), rest);
    const { availableAdapters, legacyV2Installed, legacyV2Bytes, ...bare } = rest;
    assert.deepEqual(status({ includeStorage: false, _skipMetadata: true }), bare);

    // Without a lock the installed adapter is found first, and its answer is used.
    const found = status({ lock: null, adapterId: null });
    assert.deepEqual([found.device, found.status, found.storageBytes, found.legacyV2Bytes, found.availableAdapters.length],
      [target.baseDevice, target.gpu ? 'repair-required' : 'not-installed', storageBytes, 5, availableAdapters.length]);
    const light = status({ lock: null, adapterId: null, includeStorage: false });
    assert.equal('storageBytes' in light, false);
    assert.deepEqual({ ...light, storageBytes }, found);
    assert.equal('availableAdapters' in status({ lock: null, adapterId: null, _skipMetadata: true }), false);
  }
});

test('passive answers are kept apart by request and the oldest of 32 is dropped', (t) => {
  t.after(invalidateStatusCache);
  invalidateStatusCache();
  const { status, seed } = createInstall(t, LINUX);
  const ask = (preferred, options = {}) => status({ useCache: true, includeStorage: false, osRelease: `release ${preferred}`, ...options }).status;
  const before = 'not-installed';
  const now = 'ready';
  for (let index = 0; index < 32; index += 1) assert.equal(ask(index), before);
  seed('runtime', 'model', 'vad');
  assert.deepEqual([ask(0), ask(1), ask(31)], [before, before, before], 'all 32 are kept');
  assert.equal(status().status, now, 'a request that does not ask for the cache reads the disk');
  assert.equal(ask(32), now);
  assert.deepEqual([ask(1), ask(31)], [before, before], 'only the oldest was dropped');
  assert.equal(ask(0), now);

  invalidateStatusCache();
  const light = status({ useCache: true, _skipMetadata: true });
  assert.equal('availableAdapters' in light, false);
  assert.ok(status({ useCache: true }).availableAdapters, 'an answer without them is not kept');
  const kept = status({ useCache: true });
  kept.availableAdapters.length = 0;
  assert.ok(status({ useCache: true }).availableAdapters.length > 0, 'the caller gets a copy');
});
