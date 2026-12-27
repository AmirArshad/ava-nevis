const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SPEAKRS_DIARIZATION_ENGINES,
  SPEAKRS_DIARIZATION_MODEL_ID,
  SPEAKRS_MODEL_PACK_REVISION,
  SPEAKRS_MODEL_PACK_REVISION_SHORT,
  SPEAKRS_MODELS_REPO,
  buildSpeakrsSourceDownloadUrl,
  buildSpeakrsSourceArtifacts,
  getSpeakrsModelPackArtifact,
  getSpeakrsSourceFiles,
  getSpeakrsSourceTotalBytes,
  normalizeSpeakrsRelativePath,
  resolveContainedSpeakrsPath,
} = require('../../src/ai-addon/speakrs-pack-spec');

test('speakrs pack spec keeps the binding revision and source file counts', () => {
  assert.equal(SPEAKRS_MODELS_REPO, 'avencera/speakrs-models');
  assert.equal(SPEAKRS_MODEL_PACK_REVISION, '67f963b6a1d94fcd4678948237b3cc8bd69bf1d8');
  assert.equal(SPEAKRS_MODEL_PACK_REVISION_SHORT, '67f963b');

  const cudaFiles = getSpeakrsSourceFiles('win32-x64');
  const linuxCudaFiles = getSpeakrsSourceFiles('linux-x64');
  const coremlFiles = getSpeakrsSourceFiles('darwin-arm64');
  assert.equal(cudaFiles.length, 9);
  assert.equal(linuxCudaFiles.length, 9);
  assert.deepEqual(linuxCudaFiles.map((file) => file.path), cudaFiles.map((file) => file.path));
  assert.equal(coremlFiles.length, 67);
  assert.equal(getSpeakrsSourceTotalBytes('win32-x64'), 32692756);
  assert.equal(getSpeakrsSourceTotalBytes('linux-x64'), 32692756);
  assert.equal(getSpeakrsSourceTotalBytes('darwin-arm64'), 272600614);
  assert.ok(cudaFiles.every((file) => /^[a-f0-9]{64}$/.test(file.sha256)));
  assert.ok(coremlFiles.every((file) => /^[a-f0-9]{64}$/.test(file.sha256)));
  assert.ok(cudaFiles.some((file) => file.path === 'wespeaker-multimask-tail.safetensors'));
  assert.ok(coremlFiles.some((file) => file.path === 'wespeaker-chunk-emb-p1s-w111.mlmodelc/weights/weight.bin'));
});

test('speakrs pack spec carries no ONNX Runtime or CUDA runtime artifacts (H-7)', () => {
  const spec = require('../../src/ai-addon/speakrs-pack-spec');
  for (const retired of [
    'SPEAKRS_ORT_RUNTIME_ARTIFACTS',
    'SPEAKRS_ORT_SO_NAMES',
    'SPEAKRS_CUDA_RUNTIME_SO_NAMES',
    'SPEAKRS_LINUX_REQUIRED_DYNAMIC_LIBRARIES',
    'assertSpeakrsLinuxRequiredDynamicLibraryClosure',
    'getSpeakrsRuntimeArtifacts',
    'getSpeakrsSetupTimeArtifactBasenames',
    'SPEAKRS_ORT_DLL_NAMES',
    'SPEAKRS_CUDA_RUNTIME_DLL_NAMES',
    'getSpeakrsExtractedRuntimeDllPins',
    'getSpeakrsRequiredRuntimeDllNames',
    'getSpeakrsRequiredRuntimeLibraryNames',
    'getSpeakrsSetupProgressCopy',
  ]) {
    assert.equal(spec[retired], undefined, `${retired} must stay removed`);
  }
  // Linux Speakrs is driver-only: no private runtime libraries at all.
  for (const platformKey of ['win32-x64', 'darwin-arm64', 'linux-x64']) {
    const catalogEntries = require('../../src/ai-addon-state').AI_MODEL_CATALOG.diarization.models[0].packArtifacts[platformKey];
    assert.deepEqual(catalogEntries.map((entry) => entry.kind), ['model-pack'], platformKey);
  }
  const linuxPack = getSpeakrsModelPackArtifact('linux-x64');
  assert.equal(linuxPack.architecture, 'x64');
  assert.equal(linuxPack.cudaMajor, undefined);
  assert.equal(linuxPack.transport, 'files');
  assert.equal(linuxPack.sha256, undefined);
  assert.equal(linuxPack.downloadUrl, undefined);
  assert.equal(linuxPack.sizeBytes, 32692756);
  assert.deepEqual(linuxPack.files, buildSpeakrsSourceArtifacts('linux-x64'));
  assert.equal(linuxPack.files.length, 9);
  assert.match(buildSpeakrsSourceDownloadUrl('segmentation-3.0.safetensors'),
    /huggingface\.co\/avencera\/speakrs-models\/resolve\/67f963b6a1d94fcd4678948237b3cc8bd69bf1d8\/segmentation-3\.0\.safetensors$/);
  assert.throws(() => buildSpeakrsSourceDownloadUrl('../escape'), /Unsafe Speakrs/);
});

test('speakrs is the sole configured diarization engine and model id', () => {
  assert.equal(SPEAKRS_DIARIZATION_MODEL_ID, 'speakrs-community1-vbx');
  assert.deepEqual(SPEAKRS_DIARIZATION_ENGINES, ['speakrs']);
});

test('speakrs model-pack paths reject absolute traversal and separator tricks', () => {
  for (const unsafePath of [
    '',
    '/absolute/model.bin',
    'C:/absolute/model.bin',
    '../model.bin',
    'models/../model.bin',
    'models//model.bin',
    './model.bin',
    'models\\model.bin',
    'models/model.bin/',
    'models/file:stream',
  ]) {
    assert.throws(() => normalizeSpeakrsRelativePath(unsafePath), /Speakrs model-pack path|Unsafe Speakrs/);
  }
});

test('speakrs model-pack paths preserve nested mlmodelc files within their root', () => {
  const root = path.join(os.tmpdir(), 'speakrs-paths');
  assert.equal(resolveContainedSpeakrsPath(root, 'speaker.mlmodelc/weights/weight.bin'),
    path.join(root, 'speaker.mlmodelc', 'weights', 'weight.bin'));
  assert.throws(() => resolveContainedSpeakrsPath(root, '../escape.bin'), /Unsafe Speakrs model-pack path/);
});

test('CPU smoke rehashes corrupt cached files and identity includes every pin', async () => {
  const { ensurePinnedFile, getCpuSmokeCacheIdentity } = require('../../scripts/run-speakrs-cpu-smoke');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-smoke-'));
  const bytes = Buffer.from('pinned smoke fixture');
  const pin = { path: 'nested/model.bin', sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), downloadUrl: 'https://example.test/model' };
  let downloads = 0;
  const download = async (_url, dest) => { downloads += 1; fs.writeFileSync(dest, bytes); };
  try {
    const dest = await ensurePinnedFile(pin, tempDir, download);
    await ensurePinnedFile(pin, tempDir, download);
    assert.equal(downloads, 1);
    fs.writeFileSync(dest, Buffer.alloc(bytes.length));
    await ensurePinnedFile(pin, tempDir, download);
    assert.equal(downloads, 2);
    assert.deepEqual(fs.readFileSync(dest), bytes);
    const identity = getCpuSmokeCacheIdentity([pin]);
    for (const change of [{ path: 'other' }, { sizeBytes: 2 }, { sha256: '0'.repeat(64) }, { downloadUrl: 'https://example.test/other' }]) {
      assert.notEqual(identity, getCpuSmokeCacheIdentity([{ ...pin, ...change }]));
    }
  } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
});
