'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  SUPPORTED_PYTHON_ABI_TAG,
  buildPythonAbiMismatchMessage,
  extractPythonExtensionAbiTag,
  findForeignPythonAbiExtensions,
  pythonVersionToAbiTag,
} = require('../../src/main-process/python-abi-helpers');
const {
  getLinuxCuda12RuntimeCatalog,
} = require('../../src/main-process/linux-cuda-runtime-catalog');
const {
  verifyLinuxCudaRuntimeIntegrity,
} = require('../../src/main-process/linux-cuda-runtime-helpers');
const parakeetSetup = require('../../src/main/parakeet-setup');
const catalog = require('../../src/main/transcription-engine-catalog');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('extractPythonExtensionAbiTag detects cp3xx extensions and ignores abi3 or plain C shared libraries', () => {
  assert.equal(pythonVersionToAbiTag('3.14.11'), 'cp314');
  assert.equal(pythonVersionToAbiTag('3.11'), 'cp311');
  assert.equal(extractPythonExtensionAbiTag('_C.cp311-win_amd64.pyd'), 'cp311');
  assert.equal(extractPythonExtensionAbiTag('onnxruntime_pybind11_state.cpython-311-x86_64-linux-gnu.so'), 'cp311');
  assert.equal(extractPythonExtensionAbiTag('core.cpython-314-darwin.so'), 'cp314');
  assert.equal(extractPythonExtensionAbiTag('av.abi3.so'), null);
  assert.equal(extractPythonExtensionAbiTag('libcublas.so.12'), null);
  assert.equal(extractPythonExtensionAbiTag('cudnn64_9.dll'), null);
});

test('cp313 extensions from an earlier release are foreign to the Python 3.14 runtime', () => {
  const root = makeTempDir('avanevis-abi-scan-313-');
  try {
    fs.writeFileSync(path.join(root, 'a.cp313-win_amd64.pyd'), 'old');
    fs.writeFileSync(path.join(root, 'b.cpython-313-darwin.so'), 'old');
    assert.equal(SUPPORTED_PYTHON_ABI_TAG, 'cp314');
    assert.deepEqual(findForeignPythonAbiExtensions(root, {}).foundAbis, ['cp313']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('findForeignPythonAbiExtensions flags cp311 extensions and ignores cp314, abi3, and symlinks', () => {
  const root = makeTempDir('avanevis-abi-scan-');
  try {
    fs.mkdirSync(path.join(root, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'pkg', 'ok.cpython-314-x86_64-linux-gnu.so'), 'ok');
    fs.writeFileSync(path.join(root, 'pkg', 'ok_abi3.abi3.so'), 'ok');
    fs.writeFileSync(path.join(root, 'pkg', 'legacy.cpython-311-x86_64-linux-gnu.so'), 'bad');
    fs.writeFileSync(path.join(root, 'pkg', 'win_legacy.cp311-win_amd64.pyd'), 'bad');

    const scan = findForeignPythonAbiExtensions(root, { expectedAbiTag: SUPPORTED_PYTHON_ABI_TAG });
    assert.equal(scan.hasMismatch, true);
    assert.deepEqual(scan.foundAbis, ['cp311']);
    assert.equal(scan.sampleFiles.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verifyLinuxCudaRuntimeIntegrity fails closed when foreign cp311 extension sits in managed CUDA root', async () => {
  const root = makeTempDir('avanevis-cuda-abi-');
  try {
    const managedRoot = path.join(root, 'ai-addons', 'cuda', 'python');
    fs.mkdirSync(managedRoot, { recursive: true });
    const fakeCatalog = {
      ...getLinuxCuda12RuntimeCatalog(),
      requiredLibraries: [],
      libraryRelativeDirs: [],
    };
    fs.writeFileSync(path.join(managedRoot, 'legacy_ext.cpython-311-x86_64-linux-gnu.so'), 'legacy');

    const result = await verifyLinuxCudaRuntimeIntegrity({
      managedRoot,
      catalog: fakeCatalog,
    });
    assert.equal(result.ok, false);
    assert.equal(result.statusCode, 'runtimeIntegrityFailed');
    assert.equal(result.pythonAbiMismatch, true);
    assert.deepEqual(result.foundPythonAbis, ['cp311']);
    assert.match(result.error, /Python 3\.11 \(cp311\)/);
    assert.match(result.error, /Repair or Uninstall/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Parakeet setup reports repair-required with ABI guidance for legacy cp311 runtime directories', () => {
  const userDataDir = makeTempDir('avanevis-parakeet-abi-');
  try {
    const adapterId = catalog.ADAPTERS.LINUX_CUDA;
    const legacyRuntimeDir = path.join(userDataDir, 'ai-addons', 'runtimes', 'parakeet', adapterId, 'legacy-cp311-digest');
    fs.mkdirSync(path.join(legacyRuntimeDir, 'onnxruntime', 'capi'), { recursive: true });
    fs.writeFileSync(
      path.join(legacyRuntimeDir, 'onnxruntime', 'capi', 'onnxruntime_pybind11_state.cpython-311-x86_64-linux-gnu.so'),
      'cp311',
    );

    const status = parakeetSetup.getStatus({
      userDataDir,
      platform: 'linux',
      arch: 'x64',
      expectedPythonVersion: '3.14',
    });
    assert.equal(status.status, 'repair-required');
    assert.equal(status.code, 'PARAKEET_ARTIFACT_INVALID');
    assert.equal(status.abiMismatch, true);
    assert.deepEqual(status.foundPythonAbis, ['cp311']);
    assert.equal(status.runtimeOutdated, true);
    assert.match(status.message, /Repair/);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('buildPythonAbiMismatchMessage formats user-facing guidance', () => {
  const message = buildPythonAbiMismatchMessage({
    addonName: 'Parakeet transcription runtime',
    foundAbis: ['cp311'],
    expectedAbiTag: 'cp314',
    repairGuidance: 'Use Repair in Settings.',
  });
  assert.equal(
    message,
    'Parakeet transcription runtime was built for Python 3.11 (cp311) and is incompatible with Python 3.14 (cp314). Use Repair in Settings.',
  );
});
