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
const {
  AI_MODEL_CATALOG,
  getDiarizationDependencyArtifactForPlatform,
} = require('../../src/ai-addon-state');
const {
  checkAiAddonSetupStatus,
  checkDiarizationDependencyCache,
  getDiarizationDependencyDir,
  getDiarizationDependencyMarkerPath,
  getDiarizationDependencySitePackagesDir,
  saveAiAddonManifest,
} = require('../../src/ai-addon/manifest-store');
const parakeetSetup = require('../../src/main/parakeet-setup');
const catalog = require('../../src/main/transcription-engine-catalog');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('extractPythonExtensionAbiTag detects cp3xx extensions and ignores abi3 or plain C shared libraries', () => {
  assert.equal(pythonVersionToAbiTag('3.13.18'), 'cp313');
  assert.equal(pythonVersionToAbiTag('3.11'), 'cp311');
  assert.equal(extractPythonExtensionAbiTag('_C.cp311-win_amd64.pyd'), 'cp311');
  assert.equal(extractPythonExtensionAbiTag('onnxruntime_pybind11_state.cpython-311-x86_64-linux-gnu.so'), 'cp311');
  assert.equal(extractPythonExtensionAbiTag('core.cpython-313-darwin.so'), 'cp313');
  assert.equal(extractPythonExtensionAbiTag('av.abi3.so'), null);
  assert.equal(extractPythonExtensionAbiTag('libcublas.so.12'), null);
  assert.equal(extractPythonExtensionAbiTag('cudnn64_9.dll'), null);
});

test('findForeignPythonAbiExtensions flags cp311 extensions and ignores cp313, abi3, and symlinks', () => {
  const root = makeTempDir('avanevis-abi-scan-');
  try {
    fs.mkdirSync(path.join(root, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'pkg', 'ok.cpython-313-x86_64-linux-gnu.so'), 'ok');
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

test('Pyannote cp311 userData dependency cache fails closed on Python 3.13 and exposes reinstall guidance', async () => {
  const userDataDir = makeTempDir('avanevis-pyannote-abi-');
  try {
    const artifact = getDiarizationDependencyArtifactForPlatform('win32', 'x64', AI_MODEL_CATALOG);
    assert.equal(artifact.pythonAbi, 'cp313');
    const depDir = getDiarizationDependencyDir(userDataDir, artifact);
    const sitePackagesDir = getDiarizationDependencySitePackagesDir(userDataDir, artifact);
    const markerPath = getDiarizationDependencyMarkerPath(userDataDir, artifact);
    fs.mkdirSync(path.join(sitePackagesDir, 'torch'), { recursive: true });
    fs.writeFileSync(path.join(sitePackagesDir, 'torch', '_C.cp311-win_amd64.pyd'), 'cp311');
    fs.writeFileSync(markerPath, JSON.stringify({
      artifactId: artifact.id,
      package: artifact.package,
      version: artifact.version,
      requirements: artifact.pip.requirements,
      sourceArtifacts: artifact.pip.sourceArtifacts.map((item) => ({
        package: item.package,
        version: item.version,
        fileName: item.fileName,
        sha256: item.sha256,
      })),
      installedAt: '2026-10-01T00:00:00.000Z',
    }, null, 2));

    saveAiAddonManifest({
      userDataDir,
      manifest: {
        schemaVersion: 2,
        features: {
          diarization: {
            engine: 'pyannote',
            status: 'ready',
            modelId: 'pyannote-speaker-diarization-community-1',
            error: null,
          },
        },
      },
    });

    const cache = checkDiarizationDependencyCache({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(cache.installed, false);
    assert.equal(cache.valid, false);
    assert.equal(cache.abiMismatch, true);
    assert.deepEqual(cache.foundPythonAbis, ['cp311']);
    assert.match(cache.reason, /Python 3\.11 \(cp311\)/);
    assert.match(cache.reason, /reinstall for Python 3\.13/i);

    const status = await checkAiAddonSetupStatus({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
      tokenStatusReader: async () => ({ hasToken: true, encryptionAvailable: true }),
    });
    assert.equal(status.features.diarization.status, 'error');
    assert.match(status.features.diarization.error, /Python 3\.11 \(cp311\)/);

    // Clean cp313 marker + extensions should pass.
    fs.rmSync(depDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(sitePackagesDir, 'torch'), { recursive: true });
    fs.writeFileSync(path.join(sitePackagesDir, 'torch', '_C.cp313-win_amd64.pyd'), 'cp313');
    fs.writeFileSync(markerPath, JSON.stringify({
      artifactId: artifact.id,
      package: artifact.package,
      version: artifact.version,
      pythonAbi: 'cp313',
      requirements: artifact.pip.requirements,
      sourceArtifacts: artifact.pip.sourceArtifacts.map((item) => ({
        package: item.package,
        version: item.version,
        fileName: item.fileName,
        sha256: item.sha256,
      })),
      installedAt: '2026-12-01T00:00:00.000Z',
    }, null, 2));
    const cleanCache = checkDiarizationDependencyCache({
      userDataDir,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(cleanCache.installed, true);
    assert.equal(cleanCache.valid, true);
    assert.equal(cleanCache.abiMismatch, false);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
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
      expectedPythonVersion: '3.13',
    });
    assert.equal(status.status, 'repair-required');
    assert.equal(status.code, 'PARAKEET_ARTIFACT_INVALID');
    assert.equal(status.abiMismatch, true);
    assert.deepEqual(status.foundPythonAbis, ['cp311']);
    assert.match(status.message, /Python 3\.11 \(cp311\)/);
    assert.match(status.message, /Repair/);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('buildPythonAbiMismatchMessage formats user-facing guidance', () => {
  const message = buildPythonAbiMismatchMessage({
    addonName: 'Parakeet transcription runtime',
    foundAbis: ['cp311'],
    expectedAbiTag: 'cp313',
    repairGuidance: 'Use Repair in Settings.',
  });
  assert.equal(
    message,
    'Parakeet transcription runtime was built for Python 3.11 (cp311) and is incompatible with Python 3.13 (cp313). Use Repair in Settings.',
  );
});
