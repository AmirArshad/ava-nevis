'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const { STORE_RUNTIME_DOWNLOADS, STORE_RUNTIME_PINS, assertStoreRuntimePinsInDir } = require('../../build/store-runtime-pins');
const { writeStoreManifestVersion } = require('../../build/store-version');
const { isBuildDownloadUrl } = require('../../build/build-download');
const { stageStoreRuntimes } = require('../../scripts/stage-store-runtimes');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-store-runtimes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pin(text) {
  return { sha256: crypto.createHash('sha256').update(text).digest('hex'), sizeBytes: Buffer.byteLength(text) };
}

test('the Store runtimes hold what the app runs and nothing of NVIDIA', () => {
  const llama = [...STORE_RUNTIME_PINS['llama-cpp'].keys()];
  for (const file of ['llama-cli.exe', 'llama-server.exe', 'ggml-cuda.dll', 'ggml-cpu-x64.dll', 'LICENSE-LLVM-OpenMP']) {
    assert.ok(llama.includes(file), file);
  }
  assert.equal(llama.some((file) => /bench|quantize|perplexity|cublas|cudart/i.test(file)), false);
  const parakeet = [...STORE_RUNTIME_PINS.parakeet.keys()];
  assert.ok(parakeet.includes('onnx_asr/__init__.py'));
  assert.ok(parakeet.some((file) => file.startsWith('onnxruntime/')));
  assert.equal(parakeet.some((file) => /^nvidia|\/tests\//i.test(file)), false);
  for (const archive of Object.values(STORE_RUNTIME_DOWNLOADS).flat()) {
    assert.ok(isBuildDownloadUrl(archive.url), archive.url);
    assert.match(archive.sha256, /^[a-f0-9]{64}$/);
  }
});

test('staging keeps the pinned files only, and a wrong file leaves no folder', async (t) => {
  const dir = tempDir(t);
  const archive = new AdmZip();
  archive.addFile('pkg/run.dll', Buffer.from('engine'));
  archive.addFile('pkg/tests/check.py', Buffer.from('not needed'));
  const options = (text) => ({
    download: async (_archive, destination) => fs.writeFileSync(destination, archive.toBuffer()),
    downloads: { parakeet: [{}] },
    pins: { parakeet: new Map([['pkg/run.dll', pin(text)]]) },
  });

  const target = await stageStoreRuntimes(path.join(dir, 'good'), options('engine'));
  assert.deepEqual(fs.readdirSync(path.join(target, 'parakeet', 'pkg')), ['run.dll']);

  await assert.rejects(stageStoreRuntimes(path.join(dir, 'bad'), options('older')), { code: 'MSIX_RUNTIME_PIN_MISMATCH' });
  await assert.rejects(stageStoreRuntimes(target, options('engine')), /does not exist yet/);
  assert.deepEqual(fs.readdirSync(dir), ['good']);
});

test('a changed, missing or additional runtime file is named; the C++ runtime beside llama.cpp is allowed', (t) => {
  const dir = tempDir(t);
  const pins = { 'llama-cpp': new Map([['llama.dll', pin('new')], ['mtmd.dll', pin('m')]]) };
  const root = path.join(dir, 'llama-cpp');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'llama.dll'), 'new');
  fs.writeFileSync(path.join(root, 'mtmd.dll'), 'm');
  fs.writeFileSync(path.join(root, 'msvcp140.dll'), 'crt');
  assertStoreRuntimePinsInDir(dir, pins);

  fs.writeFileSync(path.join(root, 'llama.dll'), 'old');
  fs.rmSync(path.join(root, 'mtmd.dll'));
  fs.writeFileSync(path.join(root, 'extra.dll'), 'x');
  assert.throws(() => assertStoreRuntimePinsInDir(dir, pins), (error) => {
    assert.deepEqual(error.problems.toSorted(), [
      'differs from its pin: llama-cpp/llama.dll', 'missing: llama-cpp/mtmd.dll', 'not pinned: llama-cpp/extra.dll',
    ]);
    return true;
  });
});

test('the Store number goes into the package identity and nowhere else', (t) => {
  const file = path.join(tempDir(t), 'AppxManifest.xml');
  const xml = (version) => `<?xml version="1.0" encoding="utf-8"?>
<Package><Identity Name="A.B" ProcessorArchitecture="x64" Publisher='CN=X'
  Version="${version}" /><TargetDeviceFamily MinVersion="10.0.22000.0" /></Package>`;
  fs.writeFileSync(file, xml('0.5.7.0'));
  writeStoreManifestVersion(file, '1.5.7.0');
  assert.equal(fs.readFileSync(file, 'utf8'), xml('1.5.7.0'));

  fs.writeFileSync(file, '<Package />');
  assert.throws(() => writeStoreManifestVersion(file, '1.5.7.0'), { code: 'MSIX_MANIFEST_VERSION_INVALID' });
});
