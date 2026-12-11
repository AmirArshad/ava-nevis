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
  getSpeakrsSetupProgressCopy,
  getSpeakrsSourceFiles,
  getSpeakrsSourceTotalBytes,
  getSpeakrsExtractedRuntimeDllPins,
  getSpeakrsRequiredRuntimeLibraryNames,
  normalizeSpeakrsRelativePath,
  resolveContainedSpeakrsPath,
} = require('../../src/ai-addon/speakrs-pack-spec');
const {
  BINDING_REVISION,
  REQUIRED_MODEL_PACK_LEGAL_FILES,
  assertBindingPins,
  createPackArchive,
  selectPackFiles,
  stagePackFiles,
  stageLegalFiles,
  validateSourceTree,
} = require('../../scripts/build-speakrs-model-pack');

test('speakrs pack spec keeps the binding revision and source file counts', () => {
  assert.equal(SPEAKRS_MODELS_REPO, 'avencera/speakrs-models');
  assert.equal(SPEAKRS_MODEL_PACK_REVISION, '67f963b6a1d94fcd4678948237b3cc8bd69bf1d8');
  assert.equal(SPEAKRS_MODEL_PACK_REVISION_SHORT, '67f963b');
  assert.equal(BINDING_REVISION, SPEAKRS_MODEL_PACK_REVISION);
  assert.doesNotThrow(() => assertBindingPins());

  const cudaFiles = selectPackFiles('win32-x64');
  const linuxCudaFiles = selectPackFiles('linux-x64');
  const coremlFiles = selectPackFiles('darwin-arm64');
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
  ]) {
    assert.equal(spec[retired], undefined, `${retired} must stay removed`);
  }
  // Linux Speakrs is driver-only: no private runtime libraries at all.
  assert.deepEqual(getSpeakrsRequiredRuntimeLibraryNames('linux-x64'), []);
  assert.equal(getSpeakrsExtractedRuntimeDllPins([], 'linux-x64'), null);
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

test('Speakrs setup progress copy names each legacy Windows runtime artifact kind', () => {
  const modelCopy = getSpeakrsSetupProgressCopy({ kind: 'model-pack', sizeBytes: 208765985 });
  const ortCopy = getSpeakrsSetupProgressCopy({ kind: 'ort-archive', sizeBytes: 325895374 });
  const cudartCopy = getSpeakrsSetupProgressCopy({ kind: 'cuda-runtime-wheel', sizeBytes: 3528000 });
  const cufftCopy = getSpeakrsSetupProgressCopy({ kind: 'cufft-wheel', sizeBytes: 200000000 });

  assert.match(modelCopy.downloading, /speaker model \(199 MB\)/);
  assert.equal(modelCopy.installing, 'Installing Speakrs speaker model.');
  assert.match(ortCopy.downloading, /ONNX Runtime for Speakrs CUDA \(311 MB\)/);
  assert.equal(ortCopy.installing, 'Installing ONNX Runtime for Speakrs CUDA.');
  assert.match(cudartCopy.downloading, /CUDA runtime library \(cudart\) \(3\.4 MB\)/);
  assert.equal(cudartCopy.installing, 'Installing CUDA runtime library (cudart).');
  assert.match(cufftCopy.downloading, /CUDA FFT library \(cufft\) \(191 MB\)/);
  assert.equal(cufftCopy.installing, 'Installing CUDA FFT library (cufft).');
  assert.notEqual(ortCopy.downloading, modelCopy.downloading);
  assert.notEqual(cudartCopy.downloading, ortCopy.downloading);
});

test('speakrs pack script refuses a source tree that does not match pinned checksums', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-pack-'));
  try {
    const files = getSpeakrsSourceFiles('win32-x64').slice(0, 1);
    fs.writeFileSync(path.join(tempDir, files[0].path), Buffer.alloc(files[0].sizeBytes, 7));
    const mismatches = validateSourceTree(tempDir, files);
    assert.equal(mismatches.length, 1);
    assert.equal(mismatches[0].reason, 'sha256');
    assert.notEqual(mismatches[0].actual, files[0].sha256);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-paths-'));
  const sourceDir = path.join(tempDir, 'source');
  const stagingDir = path.join(tempDir, 'staging');
  const relativePath = 'speaker.mlmodelc/weights/weight.bin';
  const sourcePath = resolveContainedSpeakrsPath(sourceDir, relativePath);
  try {
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, 'weights');
    stagePackFiles(sourceDir, stagingDir, [{ path: relativePath }]);
    assert.equal(
      fs.readFileSync(resolveContainedSpeakrsPath(stagingDir, relativePath), 'utf8'),
      'weights',
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('speakrs source validation rejects unsafe catalog paths before filesystem access', () => {
  assert.throws(
    () => validateSourceTree('/tmp/source', [{
      path: '../escape.bin',
      sizeBytes: 1,
      sha256: '0'.repeat(64),
    }]),
    /Unsafe Speakrs model-pack path/,
  );
});

test('speakrs pack staging injects complete attribution and license files', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-legal-'));
  try {
    stageLegalFiles(tempDir);
    for (const relativePath of REQUIRED_MODEL_PACK_LEGAL_FILES) {
      const filePath = resolveContainedSpeakrsPath(tempDir, relativePath);
      assert.ok(fs.statSync(filePath).size > 0, `${relativePath} should be staged`);
    }
    assert.match(fs.readFileSync(path.join(tempDir, 'ATTRIBUTION.md'), 'utf8'), /weights are unmodified by AvaNevis/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('speakrs pack archive bytes are reproducible across creation times', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakrs-reproducible-'));
  const stagingDir = path.join(tempDir, 'staging');
  try {
    fs.mkdirSync(stagingDir);
    fs.writeFileSync(path.join(stagingDir, 'model.bin'), 'model');
    fs.utimesSync(path.join(stagingDir, 'model.bin'), 0, 0);

    const firstPath = path.join(tempDir, 'first.tar.gz');
    const secondPath = path.join(tempDir, 'second.tar.gz');
    createPackArchive({
      stagingDir,
      archivePath: firstPath,
      files: [{ path: 'model.bin' }],
      legalFiles: [],
    });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    createPackArchive({
      stagingDir,
      archivePath: secondPath,
      files: [{ path: 'model.bin' }],
      legalFiles: [],
    });

    const digest = (filePath) => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    assert.equal(digest(firstPath), digest(secondPath));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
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
