'use strict';

// The facts of a download that the page shows before it starts: bytes, sources and licences.

const test = require('node:test');
const assert = require('node:assert/strict');

const { describeDownload } = require('../../src/ai-addon/download-facts');
const { MODEL_MIRRORS, huggingFaceFileUrl, modelFileUrls } = require('../../src/ai-addon/model-mirrors');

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
