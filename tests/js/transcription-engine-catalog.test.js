'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const catalog = require('../../src/main/transcription-engine-catalog');
const qwen3Catalog = require('../../src/main/qwen3-asr-catalog');

test('transcription-engine-catalog re-exports Qwen3-ASR constants without altering Parakeet exports', () => {
  assert.equal(catalog.ENGINE_PARAKEET, 'parakeet');
  assert.equal(catalog.ENGINE_WHISPER, 'whisper');
  assert.equal(catalog.ENGINE_QWEN3_ASR, 'qwen3-asr');
  assert.deepEqual(catalog.QWEN3_ASR_MODELS, ['qwen3-asr-0.6b', 'qwen3-asr-1.7b']);
  assert.equal(catalog.QWEN3_ASR_DEFAULT_MODEL_ID, 'qwen3-asr-0.6b');
  assert.equal(catalog.QWEN3_ASR_SUPPORTED_LANGUAGES.length, 30);
  assert.equal(catalog.QWEN3_ASR_SUPPORTED_LANGUAGES.includes('fa'), true);
  assert.equal(catalog.PARAKEET_SUPPORTED_LANGUAGES.length, 25);
});

test('qwen3-asr-catalog loads and freezes pinned lock with strict SHA-256 and HTTPS validation', () => {
  const lock = qwen3Catalog.loadQwen3AsrLock();
  assert.equal(Object.isFrozen(lock), true);
  assert.equal(Object.isFrozen(lock.models), true);
  assert.equal(Object.isFrozen(lock.runtimes), true);

  const specs = qwen3Catalog.listQwen3AsrModelSpecs();
  assert.deepEqual(specs.map((s) => s.id), ['qwen3-asr-0.6b', 'qwen3-asr-1.7b']);
  assert.equal(qwen3Catalog.getQwen3AsrModelSpec('0.6b').id, 'qwen3-asr-0.6b');
  assert.equal(qwen3Catalog.getQwen3AsrModelSpec('1.7b').id, 'qwen3-asr-1.7b');
  assert.equal(qwen3Catalog.getQwen3AsrModelSpec('qwen3-asr-1.7b').variant, '1.7b');
  assert.equal(qwen3Catalog.getQwen3AsrModelSpec('unknown'), null);

  // Fail closed on missing SHA-256 or non-HTTPS URL.
  const badHashLock = structuredClone(lock);
  badHashLock.models['qwen3-asr-0.6b'].files[0].sha256 = 'not-a-sha256';
  assert.throws(
    () => qwen3Catalog.assertQwen3AsrLockIntegrity(badHashLock),
    (err) => err && err.code === 'QWEN3_ASR_LOCK_HASH',
  );

  const badUrlLock = structuredClone(lock);
  badUrlLock.runtimes['crispasr-win-x64-cpu-legacy-v0.8.60'].url = 'http://example.com/crispasr.zip';
  assert.throws(
    () => qwen3Catalog.assertQwen3AsrLockIntegrity(badUrlLock),
    (err) => err && err.code === 'QWEN3_ASR_LOCK_URL',
  );
});

test('resolveQwen3AsrRuntimeSpec selects AVX2 vs legacy CPU, CUDA 13, and macOS Metal', () => {
  assert.equal(
    qwen3Catalog.resolveQwen3AsrRuntimeSpec({ platform: 'win32', arch: 'x64', device: 'cpu', cpuSupportsAvx2: false }).runtimeId,
    'crispasr-win-x64-cpu-legacy-v0.8.60',
  );
  assert.equal(
    qwen3Catalog.resolveQwen3AsrRuntimeSpec({ platform: 'win32', arch: 'x64', device: 'cpu', cpuSupportsAvx2: true }).runtimeId,
    'crispasr-win-x64-cpu-avx2-v0.8.60',
  );
  assert.equal(
    qwen3Catalog.resolveQwen3AsrRuntimeSpec({ platform: 'win32', arch: 'x64', device: 'cuda' }).runtimeId,
    'crispasr-win-x64-cuda13-v0.8.60',
  );
  assert.equal(
    qwen3Catalog.resolveQwen3AsrRuntimeSpec({ platform: 'linux', arch: 'x64', device: 'cpu' }).runtimeId,
    'crispasr-linux-x64-cpu-legacy-v0.8.60',
  );
  assert.equal(
    qwen3Catalog.resolveQwen3AsrRuntimeSpec({ platform: 'linux', arch: 'x64', device: 'cuda' }).runtimeId,
    'crispasr-linux-x64-cuda13-v0.8.60',
  );
  assert.equal(
    qwen3Catalog.resolveQwen3AsrRuntimeSpec({ platform: 'darwin', arch: 'arm64' }).runtimeId,
    'crispasr-macos-arm64-metal-v0.8.60',
  );
  assert.equal(
    qwen3Catalog.resolveQwen3AsrRuntimeSpec({ platform: 'darwin', arch: 'x64' }).ok,
    false,
  );
});

test('sanitizeContextTerms strips control chars and newlines, trims, and caps at QWEN3_ASR_MAX_CONTEXT_CHARS', () => {
  assert.equal(qwen3Catalog.sanitizeContextTerms(null), '');
  assert.equal(qwen3Catalog.sanitizeContextTerms('  \x00Metformin\r\n  Atorvastatin\t\x07  HbA1c  '), 'Metformin Atorvastatin HbA1c');
  const longText = 'پ'.repeat(1500);
  const capped = qwen3Catalog.sanitizeContextTerms(longText);
  assert.equal(Array.from(capped).length, qwen3Catalog.QWEN3_ASR_MAX_CONTEXT_CHARS);
});

test('package.json bundles build/qwen3-asr/*.lock.json and loadQwen3AsrLock loads both models', () => {
  const pkg = require('../../package.json');
  const files = pkg && pkg.build && Array.isArray(pkg.build.files) ? pkg.build.files : [];
  assert.equal(
    files.includes('build/qwen3-asr/*.lock.json'),
    true,
    'package.json build.files must include build/qwen3-asr/*.lock.json',
  );
  const lock = qwen3Catalog.loadQwen3AsrLock();
  assert.ok(lock.models['qwen3-asr-0.6b']);
  assert.ok(lock.models['qwen3-asr-1.7b']);
});
