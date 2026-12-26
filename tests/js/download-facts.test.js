'use strict';

// The facts of a download that the page shows before it starts: bytes, sources and licences.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { describeDownload } = require('../../src/ai-addon/download-facts');
const { MODEL_MIRRORS, huggingFaceFileUrl, modelFileUrls } = require('../../src/ai-addon/model-mirrors');
const { downloadPlan, getStatus } = require('../../src/main/parakeet-setup');
const { DIRECT, STORE, TARGETS, install, makeLock, placesOf, tempRoot, write } = require('./parakeet-install-fixture');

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
    parts: [{ kind: 'model', bytes: 123, fileCount: 2, sources: [COPY, ORIGINAL], licenses: ['CC-BY-4.0'] }],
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
    kind: 'runtime', bytes: 18, fileCount: 3, licenses: ['MIT', 'BSD'],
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
    { kind: 'runtime', bytes: 40, fileCount: 2, licenses: ['MIT'],
      sources: [{ role: 'original', host: 'github.com', repository: 'owner/tool', revision: null, version: 'v1' }] },
    { kind: 'runtime', bytes: 20, fileCount: 1, licenses: ['NVIDIA proprietary'],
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
  assert.deepEqual(Object.keys(value), ['totalBytes', 'upperBound', 'parts'], label);
  assert.equal(typeof value.upperBound, 'boolean', label);
  assert.equal(value.totalBytes, value.parts.reduce((sum, part) => sum + part.bytes, 0), label);
  for (const part of value.parts) {
    assert.deepEqual(Object.keys(part).sort(), ['bytes', 'fileCount', 'kind', 'licenses', 'sources'], label);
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
        assert.deepEqual([read().status, read().downloadFacts], ['ready', null]);
      }
    }
  }
  assert.equal(getStatus({ platform: 'sunos', arch: 'x64' }).downloadFacts, null);
});

test('a Parakeet lock that cannot be described leaves the status as it was', (t) => {
  const [target] = TARGETS;
  const lock = makeLock('cpu', { wheels: [{ fileName: 'demo.whl', url: '', sizeBytes: 5 }] });
  const { status, downloadBytes, downloadFacts } = getStatus({ ...tempRoot(t), ...target, lock, adapterId: target.base, distributionMode: DIRECT });
  assert.deepEqual([status, downloadBytes, downloadFacts], ['not-installed', sumOf([...lock.model.files, ...lock.vad.files, ...lock.wheels]), null]);
});
