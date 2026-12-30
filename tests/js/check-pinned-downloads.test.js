'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { checkFile, collectPinnedFiles, describeMismatch } = require('../../scripts/check-pinned-downloads');
const { isAllowedDownloadUrl } = require('../../src/ai-addon/download-helpers');

const COREML_LIST = path.resolve(__dirname, '..', '..', 'scripts', 'model-mirrors', 'parakeet-tdt-0.6b-v3-coreml.files.json');

test('the pinned download check covers both model sources, GGUF models, llama.cpp and wheels', () => {
  const urls = collectPinnedFiles().map((file) => file.url);
  for (const part of [
    '/avanevis/parakeet-tdt-0.6b-v3-onnx/', '/istupakov/parakeet-tdt-0.6b-v3-onnx/',
    '/avanevis/parakeet-tdt-0.6b-v3-mlx/', '/mlx-community/parakeet-tdt-0.6b-v3/',
    '/avanevis/silero-vad-onnx/', '/istupakov/silero-vad-onnx/',
    '/avanevis/speakrs-models/', '/avencera/speakrs-models/',
    '/avanevis/parakeet-tdt-0.6b-v3-coreml/', '/FluidInference/parakeet-tdt-0.6b-v3-coreml/',
    '.gguf', 'ggml-org/llama.cpp', 'files.pythonhosted.org',
  ]) {
    assert.ok(urls.some((url) => url.includes(part)), part);
  }
  assert.equal(new Set(urls).size, urls.length);
});

test('the Core ML copy of the iPhone and iPad app adds 40 addresses that nothing else collects', () => {
  const list = JSON.parse(fs.readFileSync(COREML_LIST, 'utf8'));
  assert.match(list.repository, /^avanevis\//);
  assert.match(list.revision, /^[0-9a-f]{40}$/);
  assert.match(list.upstreamRevision, /^[0-9a-f]{40}$/);
  assert.equal(list.files.length, 20);
  assert.equal(new Set(list.files.map((file) => file.path)).size, 20);
  assert.equal(list.files.reduce((sum, file) => sum + file.sizeBytes, 0), 632169729);
  // The set the phone installs has the second encoder; the first one is not on our copy.
  assert.equal(list.files.filter((file) => file.path.startsWith('Encoder_v2.mlmodelc/')).length, 4);
  assert.equal(list.files.filter((file) => file.path.startsWith('Encoder.mlmodelc/')).length, 0);

  const collected = collectPinnedFiles();
  const added = collected.filter((file) => file.url.includes('/parakeet-tdt-0.6b-v3-coreml/'));
  assert.equal(added.length, 40);
  assert.ok(added.every((file) => isAllowedDownloadUrl(file.url)));
  assert.equal(new Set(collected.map((file) => file.url)).size, collected.length);
  // Each file in both repositories, with the size and SHA-256 of the list.
  for (const { path: filePath, sizeBytes, sha256 } of list.files) {
    for (const [repository, revision] of [[list.repository, list.revision], [list.upstreamRepository, list.upstreamRevision]]) {
      const url = `https://huggingface.co/${repository}/resolve/${revision}/${filePath}`;
      assert.deepEqual(added.find((file) => file.url === url), { url, sizeBytes, sha256 });
    }
  }
});

test('the other copies of the iPhone and iPad app are checked in both repositories', () => {
  const urls = collectPinnedFiles().map((file) => file.url);
  for (const [name, original, count] of [
    ['nemotron-3-diarization-coreml', 'FluidInference/nemotron-3-diarization-coreml', 6],
    ['speaker-diarization-coreml', 'FluidInference/speaker-diarization-coreml', 21],
    ['gemma-4-e4b-it-gguf', 'ggml-org/gemma-4-E4B-it-GGUF', 1],
    ['ternary-bonsai-2-9b-gguf', 'prism-ml/Ternary-Bonsai-2-9B-gguf', 1],
  ]) {
    const list = JSON.parse(fs.readFileSync(path.join(path.dirname(COREML_LIST), `${name}.files.json`), 'utf8'));
    assert.deepEqual([list.repository, list.upstreamRepository, list.files.length], [`avanevis/${name}`, original, count]);
    for (const { path: filePath } of list.files) {
      assert.ok(urls.includes(`https://huggingface.co/${list.repository}/resolve/${list.revision}/${filePath}`), filePath);
      assert.ok(urls.includes(`https://huggingface.co/${original}/resolve/${list.upstreamRevision}/${filePath}`), filePath);
    }
  }
});

test('a fault in the Core ML list stops the check instead of being left out', (t) => {
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => (
    file === COREML_LIST ? '{ "files": [] }' : readFileSync(file, ...rest)
  ));
  assert.throws(() => collectPinnedFiles(), /parakeet-tdt-0\.6b-v3-coreml\.files\.json: /);
});

test('missing or changed downloads are reported, and unreported checksums are not', () => {
  const file = { sizeBytes: 10, sha256: 'a'.repeat(64) };
  assert.equal(describeMismatch(file, { status: 200, size: 10, sha256: file.sha256 }), null);
  assert.equal(describeMismatch(file, { status: 200, size: 10 }), null);
  assert.match(describeMismatch(file, { status: 404 }), /HTTP 404/);
  assert.match(describeMismatch(file, { status: 200, size: 11 }), /size 11/);
  assert.match(describeMismatch(file, { status: 200, size: 10, sha256: 'b'.repeat(64) }), /SHA-256/);
});

test('a reply with nothing to compare, or with an empty file, is not counted as unchanged', async (t) => {
  const url = 'https://huggingface.co/avanevis/silero-vad-onnx/resolve/main/model.onnx';
  const answer = (headers) => t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200, headers }));
  const file = { url, sizeBytes: 10, sha256: null };

  answer({ 'content-length': '10' });
  assert.equal(await checkFile(file), null);
  answer({ 'content-length': '0' });
  assert.match(await checkFile(file), /size 0, expected 10/);
  answer({});
  assert.match(await checkFile(file), /neither a size nor a checksum/);
  // A summary model is pinned by its SHA-256 only, which the host gives in a header of its own.
  const model = { url, sizeBytes: null, sha256: 'a'.repeat(64) };
  answer({ 'content-length': '10' });
  assert.match(await checkFile(model), /neither a size nor a checksum/);
  answer({ 'x-linked-etag': `"${model.sha256}"` });
  assert.equal(await checkFile(model), null);
});
