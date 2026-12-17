'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { collectPinnedFiles, describeMismatch } = require('../../scripts/check-pinned-downloads');

test('the pinned download check covers both model sources, GGUF models, llama.cpp and wheels', () => {
  const urls = collectPinnedFiles().map((file) => file.url);
  for (const part of [
    '/avanevis/parakeet-tdt-0.6b-v3-onnx/', '/istupakov/parakeet-tdt-0.6b-v3-onnx/',
    '/avanevis/parakeet-tdt-0.6b-v3-mlx/', '/mlx-community/parakeet-tdt-0.6b-v3/',
    '/avanevis/silero-vad-onnx/', '/istupakov/silero-vad-onnx/',
    '/avanevis/speakrs-models/', '/avencera/speakrs-models/',
    '.gguf', 'ggml-org/llama.cpp', 'files.pythonhosted.org',
  ]) {
    assert.ok(urls.some((url) => url.includes(part)), part);
  }
  assert.equal(new Set(urls).size, urls.length);
});

test('missing or changed downloads are reported, and unreported checksums are not', () => {
  const file = { sizeBytes: 10, sha256: 'a'.repeat(64) };
  assert.equal(describeMismatch(file, { status: 200, size: 10, sha256: file.sha256 }), null);
  assert.equal(describeMismatch(file, { status: 200, size: 10 }), null);
  assert.match(describeMismatch(file, { status: 404 }), /HTTP 404/);
  assert.match(describeMismatch(file, { status: 200, size: 11 }), /size 11/);
  assert.match(describeMismatch(file, { status: 200, size: 10, sha256: 'b'.repeat(64) }), /SHA-256/);
});
