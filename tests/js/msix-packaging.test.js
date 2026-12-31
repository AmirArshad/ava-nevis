'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const AdmZip = require('adm-zip');
const { makeStoreLlamaPe } = require('./fixtures/store-llama-pe');
const { createPackage } = require('@electron/asar');

const { getConfig, validateConfiguration } = require('app-builder-lib/out/util/config/config');
const { log: builderLog } = require('builder-util');
const packageJson = require('../../package.json');
const {
  DEFAULT_APPX_ASSETS_DIR,
  MSIX_DEFAULT_APPLICATION_ID,
  MSIX_DEFAULT_CAPABILITIES,
  MSIX_PRIVACY_POLICY_URL,
  MSIX_ALLOWED_FIRST_PARTY_PATHS,
  MSIX_PRUNED_PREPARED_RESOURCES,
  MSIX_REQUIRED_ASSETS,
  UNQUALIFIED_ASSET_CONFLICTS,
  assertNoForbiddenNvidiaPayload,
  buildMsixElectronBuilderConfig,
  createMsixAfterPackHook,
  inspectPngBuffer,
  resolveMsixIdentityConfig,
  runMsixBuild,
  stageStoreRuntimes,
  toMsixFourPartVersion,
  verifyMsixVisualAssets,
  verifyStagedParakeetRuntimeDir,
  writeStoreDistributionModeFile,
} = require('../../scripts/build-msix');
const {
  DISTRIBUTION_MODES,
  DISTRIBUTION_MODE_MARKER_FILENAME,
  STORE_CHANNELS,
  resolveDistributionMode,
} = require('../../src/main/distribution-mode');
const { checkSummaryRuntimeCache } = require('../../src/ai-addon/manifest-store');
const { verifyBundledParakeetRuntimeDir } = require('../../src/main/parakeet-runtime');
const { writeWindowsPythonTree } = require('./fixtures/windows-python-tree');
const {
  getSpeakrsCliBinaryName,
  SPEAKRS_VALIDATE_WAV_NAME,
  writeSpeakrsPackagedIntegrityManifest,
} = require('../../build/prepare-resources');
const { inspectPackagedSpeakrsLayout } = require('../../src/ai-addon/speakrs-cli-integrity');
const { stageTinyAsrFixture } = require('./tinyasr-cli-fixture');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function writeMinimalPeExecutable(filePath, trailingBytes = Buffer.from('unsigned')) {
  const header = Buffer.alloc(0x48, 0);
  header.write('MZ', 0, 'ascii');
  header.writeUInt32LE(0x40, 0x3c);
  header.write('PE\0\0', 0x40, 'ascii');
  header.writeUInt16LE(0x8664, 0x44);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([header, trailingBytes]));
}

function makeCleanRuntimeSources(rootDir) {
  const llamaSrc = path.join(rootDir, 'src-llama');
  const parakeetSrc = path.join(rootDir, 'src-parakeet');
  fs.mkdirSync(llamaSrc, { recursive: true });
  fs.mkdirSync(path.join(parakeetSrc, 'onnxruntime', 'capi'), { recursive: true });
  fs.mkdirSync(path.join(parakeetSrc, 'onnx_asr'), { recursive: true });

  // MIT-licensed llama.cpp binaries and ggml-cuda backend (no NVIDIA cudart/cublas DLLs).
  writeMinimalPeExecutable(path.join(llamaSrc, 'llama-cli.exe'), Buffer.from('llama-cli'));
  writeMinimalPeExecutable(path.join(llamaSrc, 'llama-server.exe'), Buffer.from('llama-server'));
  writeMinimalPeExecutable(path.join(llamaSrc, 'ggml.dll'), Buffer.from('ggml'));
  writeMinimalPeExecutable(path.join(llamaSrc, 'ggml-base.dll'), Buffer.from('ggml-base'));
  fs.writeFileSync(path.join(llamaSrc, 'ggml-cuda.dll'), makeStoreLlamaPe());
  writeMinimalPeExecutable(path.join(llamaSrc, 'llama.dll'), Buffer.from('llama'));

  // Non-NVIDIA Parakeet Python modules + ONNX Runtime CUDA EP (links user CUDA/cuDNN).
  fs.writeFileSync(path.join(parakeetSrc, 'onnx_asr', '__init__.py'), 'VERSION = "0.12.0"\n', 'utf8');
  fs.writeFileSync(path.join(parakeetSrc, 'onnxruntime', '__init__.py'), '');
  fs.writeFileSync(path.join(parakeetSrc, 'onnxruntime', 'capi', 'onnxruntime_providers_cuda.dll'), Buffer.from('ort-cuda'));
  fs.writeFileSync(path.join(parakeetSrc, 'onnxruntime', 'capi', 'onnxruntime_pybind11_state.cp314-win_amd64.pyd'), Buffer.from('ort-py'));
  return { llamaSrc, parakeetSrc };
}

test('build/appx contains all 45 stripped PNG assets with exact dimensions and zero makepri conflicts', () => {
  const report = verifyMsixVisualAssets(DEFAULT_APPX_ASSETS_DIR);
  assert.equal(report.ok, true);
  assert.equal(report.count, MSIX_REQUIRED_ASSETS.length);
  assert.equal(report.count, 45);

  const actualFiles = fs.readdirSync(DEFAULT_APPX_ASSETS_DIR).sort();
  const expectedFiles = MSIX_REQUIRED_ASSETS.map((item) => item.fileName).sort();
  assert.deepEqual(actualFiles, expectedFiles);

  // Confirm AppxTarget stem coverage and zero unqualified PRI252 conflicts.
  for (const conflictName of UNQUALIFIED_ASSET_CONFLICTS) {
    assert.equal(actualFiles.includes(conflictName), false, `unexpected duplicate unqualified asset ${conflictName}`);
    const stem = conflictName.slice(0, conflictName.indexOf('.'));
    assert.equal(
      actualFiles.some((name) => name.includes(stem)),
      true,
      `missing qualified asset family for ${stem}`,
    );
  }
  assert.equal(actualFiles.some((name) => name.includes('.scale-')), true);
  assert.equal(actualFiles.some((name) => name.includes('.targetsize-')), true);

  for (const spec of MSIX_REQUIRED_ASSETS) {
    const filePath = path.join(DEFAULT_APPX_ASSETS_DIR, spec.fileName);
    const info = inspectPngBuffer(fs.readFileSync(filePath), spec.fileName);
    assert.equal(info.width, spec.width, `${spec.fileName} width`);
    assert.equal(info.height, spec.height, `${spec.fileName} height`);
    assert.deepEqual(info.forbiddenChunks, [], `${spec.fileName} must not contain metadata chunks`);
  }
});

test('verifyMsixVisualAssets fails closed on missing files, wrong dimensions, metadata chunks, or makepri conflicts', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-appx-assets-'));
  try {
    for (const spec of MSIX_REQUIRED_ASSETS) {
      fs.copyFileSync(
        path.join(DEFAULT_APPX_ASSETS_DIR, spec.fileName),
        path.join(tempDir, spec.fileName),
      );
    }
    assert.equal(verifyMsixVisualAssets(tempDir).ok, true);

    // Conflict: unqualified StoreLogo.png alongside StoreLogo.scale-100.png
    const conflictPath = path.join(tempDir, 'StoreLogo.png');
    fs.copyFileSync(path.join(tempDir, 'StoreLogo.scale-100.png'), conflictPath);
    assert.throws(() => verifyMsixVisualAssets(tempDir), { code: 'MSIX_ASSET_CONFLICT' });
    fs.rmSync(conflictPath);

    // Wrong dimensions: swap 50x50 with 100x100
    const store100 = path.join(tempDir, 'StoreLogo.scale-100.png');
    fs.copyFileSync(path.join(tempDir, 'StoreLogo.scale-200.png'), store100);
    assert.throws(() => verifyMsixVisualAssets(tempDir), { code: 'MSIX_ASSET_DIMENSION_MISMATCH' });
    fs.copyFileSync(path.join(DEFAULT_APPX_ASSETS_DIR, 'StoreLogo.scale-100.png'), store100);

    // Forbidden PNG tEXt chunk injection before IEND
    const original = fs.readFileSync(store100);
    const iendOffset = original.length - 12;
    const textPayload = Buffer.from('Comment\0local-path');
    const textChunk = Buffer.alloc(12 + textPayload.length);
    textChunk.writeUInt32BE(textPayload.length, 0);
    textChunk.write('tEXt', 4, 'ascii');
    textPayload.copy(textChunk, 8);
    const tainted = Buffer.concat([original.subarray(0, iendOffset), textChunk, original.subarray(iendOffset)]);
    fs.writeFileSync(store100, tainted);
    assert.throws(() => verifyMsixVisualAssets(tempDir), { code: 'MSIX_ASSET_METADATA_FORBIDDEN' });

    // Missing required asset
    fs.rmSync(store100);
    assert.throws(() => verifyMsixVisualAssets(tempDir), { code: 'MSIX_ASSET_MISSING' });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('package.json preserves direct NSIS packaging untouched and wires isolated build:msix and verify:msix scripts', () => {
  assert.deepEqual(packageJson.build.win.target, [{ target: 'nsis', arch: ['x64'] }]);
  assert.equal('appx' in packageJson.build, false, 'package.json build must not embed appx options');
  assert.equal(packageJson.scripts['build:msix'], 'node scripts/build-msix.js');
  assert.equal(packageJson.scripts['verify:msix'], 'node scripts/verify-msix-packaging.js');
  assert.equal(packageJson.build.artifactName, '${productName}-Setup-${version}.${ext}');
});

test('the Store number counts one higher in the first place and refuses what the Store would refuse', () => {
  assert.equal(toMsixFourPartVersion('0.5.7'), '1.5.7.0');
  assert.equal(toMsixFourPartVersion('1.0.0'), '2.0.0.0');
  assert.equal(toMsixFourPartVersion('1.2.3-rc.1'), '2.2.3.0');
  assert.equal(toMsixFourPartVersion('2.10.4+build.99'), '3.10.4.0');
  assert.equal(toMsixFourPartVersion('65534.65535.65535'), '65535.65535.65535.0');

  for (const invalid of ['', ' ', '0.5', '0.5.0.0', '0.5.0.1', '01.2.3', '0.0.0', '65535.0.0', '-1.0.0', 'abc', null, undefined]) {
    assert.throws(() => toMsixFourPartVersion(invalid), { code: 'MSIX_INVALID_VERSION' }, `expected invalid version: ${String(invalid)}`);
  }
});

test('resolveMsixIdentityConfig enforces Partner Center env vars, supports aliases and explicit test-identity, and rejects invalid fields', () => {
  assert.throws(
    () => resolveMsixIdentityConfig({ env: {}, testIdentity: false }),
    { code: 'MSIX_IDENTITY_MISSING' },
  );

  const testId = resolveMsixIdentityConfig({ env: {}, testIdentity: true });
  assert.equal(testId.identityName, 'AvaNevis.LocalTest');
  assert.equal(testId.publisher, 'CN=AvaNevisLocalTest');
  assert.equal(testId.publisherDisplayName, 'AvaNevis Local Test');
  assert.equal(testId.applicationId, MSIX_DEFAULT_APPLICATION_ID);
  assert.equal(testId.isTestIdentity, true);

  const fromPrimary = resolveMsixIdentityConfig({
    env: {
      AVANEVIS_MSIX_IDENTITY_NAME: 'ExampleOrg.AvaNevis',
      AVANEVIS_MSIX_PUBLISHER: 'CN=11111111-2222-3333-4444-555555555555',
      AVANEVIS_MSIX_PUBLISHER_DISPLAY_NAME: 'AvaNevis',
      AVANEVIS_MSIX_APPLICATION_ID: 'AvaNevis.Desktop',
      AVANEVIS_MSIX_DISPLAY_NAME: 'AvaNevis',
    },
  });
  assert.equal(fromPrimary.identityName, 'ExampleOrg.AvaNevis');
  assert.equal(fromPrimary.publisher, 'CN=11111111-2222-3333-4444-555555555555');
  assert.equal(fromPrimary.applicationId, 'AvaNevis.Desktop');
  assert.equal(fromPrimary.isTestIdentity, false);

  const fromAliases = resolveMsixIdentityConfig({
    env: {
      MSIX_IDENTITY_NAME: 'ExampleOrg.AvaNevis',
      MSIX_PUBLISHER: 'CN=ExamplePublisher',
      MSIX_PUBLISHER_DISPLAY_NAME: 'AvaNevis',
    },
  });
  assert.equal(fromAliases.identityName, 'ExampleOrg.AvaNevis');
  assert.equal(fromAliases.publisher, 'CN=ExamplePublisher');
  assert.equal(fromAliases.isTestIdentity, false);

  // Reject unreplaced template placeholders and invalid formats.
  assert.throws(
    () => resolveMsixIdentityConfig({
      env: {
        AVANEVIS_MSIX_IDENTITY_NAME: '<PARTNER_CENTER_IDENTITY_NAME>',
        AVANEVIS_MSIX_PUBLISHER: 'CN=Example',
        AVANEVIS_MSIX_PUBLISHER_DISPLAY_NAME: 'AvaNevis',
      },
    }),
    { code: 'MSIX_IDENTITY_INVALID' },
  );
  assert.throws(
    () => resolveMsixIdentityConfig({
      env: {
        AVANEVIS_MSIX_IDENTITY_NAME: 'ExampleOrg.AvaNevis',
        AVANEVIS_MSIX_PUBLISHER: 'O=MissingCN',
        AVANEVIS_MSIX_PUBLISHER_DISPLAY_NAME: 'AvaNevis',
      },
    }),
    { code: 'MSIX_IDENTITY_INVALID' },
  );
  assert.throws(
    () => resolveMsixIdentityConfig({
      env: {
        AVANEVIS_MSIX_IDENTITY_NAME: 'CON',
        AVANEVIS_MSIX_PUBLISHER: 'CN=Example',
        AVANEVIS_MSIX_PUBLISHER_DISPLAY_NAME: 'AvaNevis',
      },
    }),
    { code: 'MSIX_IDENTITY_INVALID' },
  );
  assert.throws(
    () => resolveMsixIdentityConfig({
      env: {
        AVANEVIS_MSIX_IDENTITY_NAME: 'ExampleOrg.AvaNevis',
        AVANEVIS_MSIX_PUBLISHER: 'CN=Example',
        AVANEVIS_MSIX_PUBLISHER_DISPLAY_NAME: 'AvaNevis',
        AVANEVIS_MSIX_APPLICATION_ID: '1InvalidStart',
      },
    }),
    { code: 'MSIX_IDENTITY_INVALID' },
  );
});

test('buildMsixElectronBuilderConfig emits schema-valid app-builder-lib MSIX config without mutating package.json', async () => {
  const pkgSnapshot = structuredClone(packageJson);
  const identity = resolveMsixIdentityConfig({ env: {}, testIdentity: true });
  const result = buildMsixElectronBuilderConfig({
    packageJson: pkgSnapshot,
    identity,
    stagingRoot: '/tmp/avanevis-msix-staging-test',
  });

  assert.equal(result.msixVersion, toMsixFourPartVersion(packageJson.version));
  assert.equal(result.builderConfig.appx.minVersion, '10.0.22000.0', 'Windows 11');
  assert.equal(result.privacyPolicyUrl, MSIX_PRIVACY_POLICY_URL);
  assert.deepEqual(result.builderConfig.win.target, [{ target: 'appx', arch: ['x64'] }]);
  assert.equal(result.builderConfig.publish, null);
  assert.equal(result.builderConfig.compression, 'normal');
  assert.equal(result.builderConfig.appx.addAutoLaunchExtension, false);
  assert.equal(result.builderConfig.appx.electronUpdaterAware, false);
  assert.equal(result.builderConfig.appx.setBuildNumber, false);
  assert.equal(result.builderConfig.appx.showNameOnTiles, true);
  assert.deepEqual(result.builderConfig.appx.capabilities, [...MSIX_DEFAULT_CAPABILITIES]);
  assert.equal(
    result.builderConfig.win.extraResources.some((entry) => entry.to === DISTRIBUTION_MODE_MARKER_FILENAME),
    true,
  );
  assert.equal(
    result.builderConfig.win.extraResources.some((entry) => entry.to === 'runtimes/llama-cpp'),
    true,
  );
  assert.equal(
    result.builderConfig.win.extraResources.some((entry) => entry.to === 'runtimes/parakeet'),
    true,
  );

  // Confirm merged configuration passes real app-builder-lib JSON schema validation
  // AND that with the empty base config file (matching Packager.validateConfig),
  // package.json's direct-only win.extraResources (runtimes/parakeet-base) is NOT
  // concatenated into the Store MSIX config.
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-basecfg-'));
  const originalLogStream = builderLog.stream;
  builderLog.stream = { write() { return true; } };
  let merged;
  try {
    const baseConfigPath = require('../../scripts/build-msix').writeMsixEmptyBaseConfigFile(baseTmp);
    const fullResult = buildMsixElectronBuilderConfig({
      packageJson: pkgSnapshot,
      identity,
      stagingRoot: baseTmp,
      baseConfigPath,
    });
    const configForPackager = { ...fullResult.builderConfig };
    const configPath = configForPackager.extends;
    delete configForPackager.extends;
    merged = await getConfig(REPO_ROOT, configPath, configForPackager);
    await validateConfiguration(merged, { add: () => {} });
  } finally {
    builderLog.stream = originalLogStream;
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
  assert.equal(merged.publish, null);
  assert.deepEqual(merged.extraResources, packageJson.build.extraResources);
  assert.equal(
    merged.win.extraResources.some((entry) => entry.to === 'runtimes/parakeet-base'),
    false,
    'MSIX merged win.extraResources must never include direct-only runtimes/parakeet-base',
  );
  assert.equal(
    merged.win.extraResources.some((entry) => entry.to === 'runtimes/parakeet'),
    true,
  );
  assert.deepEqual(pkgSnapshot, packageJson);

  assert.throws(
    () => buildMsixElectronBuilderConfig({
      packageJson: pkgSnapshot,
      identity,
      stagingRoot: '/tmp/avanevis-msix-staging-test',
      capabilities: ['runFullTrust', 'notARealCapability'],
    }),
    { code: 'MSIX_CAPABILITY_INVALID' },
  );
});

test('writeStoreDistributionModeFile round-trips cleanly through resolveDistributionMode', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-marker-'));
  try {
    const markerPath = writeStoreDistributionModeFile(tempDir);
    assert.equal(markerPath, path.join(tempDir, DISTRIBUTION_MODE_MARKER_FILENAME));
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.deepEqual(parsed, { mode: 'store', channel: 'microsoft-store' });

    const caps = resolveDistributionMode({
      isPackaged: true,
      platform: 'win32',
      env: {},
      processFlags: { windowsStore: false, mas: false },
      resourcesPath: tempDir,
    });
    assert.equal(caps.distributionMode, DISTRIBUTION_MODES.STORE);
    assert.equal(caps.isStoreBuild, true);
    assert.equal(caps.storeChannel, STORE_CHANNELS.MICROSOFT_STORE);
    assert.equal(caps.allowsRuntimeCodeDownload, false);
    assert.equal(caps.allowsSelfUpdate, false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('assertNoForbiddenNvidiaPayload checks loose files, ZIP and ASAR contents, and symlinks', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-nvidia-gate-'));
  try {
    const { llamaSrc, parakeetSrc } = makeCleanRuntimeSources(tempDir);
    const stagingRoot = path.join(tempDir, 'stage');
    fs.mkdirSync(stagingRoot, { recursive: true });
    stageStoreRuntimes({
      stagingRoot,
      llamaCppSourceDir: llamaSrc,
      parakeetSourceDir: parakeetSrc,
    });

    const cleanScan = assertNoForbiddenNvidiaPayload(stagingRoot);
    assert.equal(cleanScan.ok, true);
    assert.ok(cleanScan.scannedFiles >= 9);

    const forbiddenPayloads = [
      'runtimes/llama-cpp/cudart64_12.dll',
      'runtimes/llama-cpp/cublas64_12.dll',
      'runtimes/llama-cpp/cublasLt64_12.dll',
      'runtimes/llama-cpp/cublas64_13.dll',
      'runtimes/llama-cpp/cudart-llama-bin-win-cuda-12.4-x64.zip',
      'runtimes/parakeet/cudnn64_9.dll',
      'runtimes/parakeet/cudnn_ops64_9.dll',
      'runtimes/parakeet/cufft64_11.dll',
      'runtimes/parakeet/curand64_10.dll',
      'runtimes/parakeet/nvjitlink_120_0.dll',
      'runtimes/parakeet/nvrtc64_120_0.dll',
      'runtimes/parakeet/nccl64_2.dll',
      'runtimes/parakeet/nvinfer_10.dll',
      'runtimes/parakeet/nvcuda.dll',
      'runtimes/parakeet/nvidia_cublas_cu12-12.9.2.10-py3-none-win_amd64.whl',
      'runtimes/parakeet/nvidia_cudnn_cu12-9.26.0.51-py3-none-win_amd64.whl',
      'runtimes/parakeet/nvidia/cublas/bin/cublas64_12.dll',
    ];

    for (const relPath of forbiddenPayloads) {
      const target = path.join(stagingRoot, ...relPath.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from('forbidden'));
      assert.throws(
        () => assertNoForbiddenNvidiaPayload(stagingRoot),
        (err) => err && err.code === 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' && Array.isArray(err.violations) && err.violations.length > 0,
        `expected forbidden NVIDIA payload failure for ${relPath}`,
      );
      if (relPath.startsWith('runtimes/parakeet/nvidia/')) {
        fs.rmSync(path.join(stagingRoot, 'runtimes', 'parakeet', 'nvidia'), { recursive: true, force: true });
      } else {
        fs.rmSync(target, { force: true });
      }
    }

    const archive = new AdmZip();
    archive.addFile('Lib/example.py', Buffer.from('# clean'));
    const zipPath = path.join(stagingRoot, 'runtime.zip');
    archive.writeZip(zipPath);
    assert.equal(assertNoForbiddenNvidiaPayload(stagingRoot).ok, true);
    archive.addFile('Lib/cudart64_12.dll', Buffer.from('forbidden'));
    archive.writeZip(zipPath);
    assert.throws(() => assertNoForbiddenNvidiaPayload(stagingRoot), { code: 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' });
    fs.rmSync(zipPath);

    const asarSource = path.join(tempDir, 'asar-source');
    fs.mkdirSync(asarSource);
    fs.writeFileSync(path.join(asarSource, 'cudnn64_9.dll'), 'forbidden');
    const asarPath = path.join(stagingRoot, 'app.asar');
    await createPackage(asarSource, asarPath);
    assert.throws(() => assertNoForbiddenNvidiaPayload(stagingRoot), { code: 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' });
    fs.rmSync(asarPath);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('a link in the staged package is refused', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-link-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const stagingRoot = path.join(tempDir, 'stage');
  fs.mkdirSync(path.join(stagingRoot, 'runtimes', 'parakeet'), { recursive: true });
  assert.equal(assertNoForbiddenNvidiaPayload(stagingRoot).ok, true);
  const outsideFile = path.join(tempDir, 'outside.txt');
  fs.writeFileSync(outsideFile, 'outside');
  try {
    fs.symlinkSync(outsideFile, path.join(stagingRoot, 'runtimes', 'parakeet', 'escape-link.txt'));
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    t.skip('this Windows account may not make links');
    return;
  }
  assert.throws(() => assertNoForbiddenNvidiaPayload(stagingRoot), { code: 'MSIX_FORBIDDEN_SYMLINK' });
});

test('stageStoreRuntimes trims the staged Store Parakeet copy, leaves the source untouched, and fails closed on re-injected payload', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-stage-trim-'));
  try {
    const { llamaSrc, parakeetSrc } = makeCleanRuntimeSources(tempDir);
    const prunable = [
      'onnxruntime/capi/onnxruntime_providers_tensorrt.dll',
      'numpy/tests/test_public_api.py',
      'numpy/_core/tests/test_umath.py',
      'numpy/_core/include/numpy/ndarrayobject.h',
      'numpy/_core/lib/npymath.lib',
      'numpy/random/__init__.pxd',
      'numpy/__init__.pyi',
      'sympy/core/tests/test_basic.py',
      'mpmath/tests/test_basic_ops.py',
    ];
    for (const rel of prunable) {
      const target = path.join(parakeetSrc, ...rel.split('/'));
      if (rel.endsWith('.dll')) {
        writeMinimalPeExecutable(target, Buffer.from(rel));
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, rel);
      }
    }
    fs.mkdirSync(path.join(parakeetSrc, 'numpy', 'testing'), { recursive: true });
    fs.writeFileSync(path.join(parakeetSrc, 'numpy', '__init__.py'), '');
    fs.writeFileSync(path.join(parakeetSrc, 'numpy', 'testing', '__init__.py'), '');
    writeMinimalPeExecutable(path.join(parakeetSrc, 'onnxruntime', 'capi', 'onnxruntime_providers_shared.dll'), Buffer.from('shared'));

    const stagingRoot = path.join(tempDir, 'stage');
    fs.mkdirSync(stagingRoot);
    const staged = stageStoreRuntimes({ stagingRoot, llamaCppSourceDir: llamaSrc, parakeetSourceDir: parakeetSrc });
    const parakeetDir = path.join(stagingRoot, 'runtimes', 'parakeet');

    for (const rel of prunable) {
      assert.equal(fs.existsSync(path.join(parakeetDir, ...rel.split('/'))), false, rel);
      assert.equal(fs.existsSync(path.join(parakeetSrc, ...rel.split('/'))), true, `source ${rel}`);
    }
    for (const kept of [
      'onnxruntime/capi/onnxruntime_providers_cuda.dll',
      'onnxruntime/capi/onnxruntime_providers_shared.dll',
      'onnxruntime/capi/onnxruntime_pybind11_state.cp314-win_amd64.pyd',
      'numpy/testing/__init__.py',
      'onnx_asr/__init__.py',
    ]) {
      assert.equal(fs.existsSync(path.join(parakeetDir, ...kept.split('/'))), true, kept);
    }
    // 4 base files + numpy/__init__.py + numpy/testing/__init__.py + providers_shared.dll.
    assert.equal(staged.parakeetFileCount, 7);
    const byLabel = Object.fromEntries(staged.parakeetTrim.map((category) => [category.label, category]));
    assert.equal(byLabel['unused ONNX Runtime TensorRT provider'].removedPaths, 1);
    assert.equal(byLabel['Parakeet test suites (tests/)'].removedPaths, 4);
    assert.equal(byLabel['Parakeet C headers, Cython declarations, type stubs and link libraries'].removedPaths, 4);
    assert.ok(staged.parakeetTrim.every((category) => category.bytes >= 0));

    // Payload re-injected after staging (or present in packed output) fails closed.
    const reinjected = path.join(parakeetDir, 'numpy', 'linalg', 'Tests', 'test_linalg.py');
    fs.mkdirSync(path.dirname(reinjected), { recursive: true });
    fs.writeFileSync(reinjected, '');
    assert.throws(
      () => verifyStagedParakeetRuntimeDir(parakeetDir, 'cp314', fs),
      { code: 'MSIX_PARAKEET_RUNTIME_INVALID', message: /numpy\/linalg\/Tests/ },
    );
    fs.rmSync(path.dirname(reinjected), { recursive: true });
    verifyStagedParakeetRuntimeDir(parakeetDir, 'cp314', fs);
    writeMinimalPeExecutable(path.join(parakeetDir, 'onnxruntime', 'capi', 'ONNXRUNTIME_PROVIDERS_TENSORRT.DLL'));
    assert.throws(
      () => verifyStagedParakeetRuntimeDir(parakeetDir, 'cp314', fs),
      { code: 'MSIX_PARAKEET_RUNTIME_INVALID', message: /TensorRT provider/ },
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('stageStoreRuntimes produces Store runtimes accepted by manifest-store and parakeet-runtime validators', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-stage-runtimes-'));
  try {
    const { llamaSrc, parakeetSrc } = makeCleanRuntimeSources(tempDir);
    const stagingRoot = path.join(tempDir, 'stage');
    fs.mkdirSync(stagingRoot, { recursive: true });

    const staged = stageStoreRuntimes({
      stagingRoot,
      llamaCppSourceDir: llamaSrc,
      parakeetSourceDir: parakeetSrc,
    });
    assert.equal(path.basename(staged.llamaExecutablePath), 'llama-cli.exe');
    assert.equal(path.basename(staged.llamaServerExecutablePath), 'llama-server.exe');
    assert.equal(staged.parakeetFileCount, 4);

    // Round-trip through AvaNevis's own Store bundled-runtime validators.
    const summaryCheck = await checkSummaryRuntimeCache({
      userDataDir: path.join(tempDir, 'userdata'),
      platform: 'win32',
      arch: 'x64',
      modelId: 'gemma-4-e4b',
      distributionMode: 'store',
      resourcesPath: stagingRoot,
    });
    assert.equal(summaryCheck.valid, true);
    assert.equal(summaryCheck.bundledRuntime, true);

    const parakeetCheck = verifyBundledParakeetRuntimeDir(
      path.join(stagingRoot, 'runtimes', 'parakeet'),
      { expectedPythonAbi: 'cp314' },
    );
    assert.equal(parakeetCheck.ok, true);

    // Foreign cp311 Python extension in Parakeet source must fail closed.
    fs.writeFileSync(path.join(parakeetSrc, 'legacy.cp311-win_amd64.pyd'), Buffer.from('cp311'));
    assert.throws(
      () => stageStoreRuntimes({ stagingRoot: fs.mkdtempSync(path.join(tempDir, 'abi-')), llamaCppSourceDir: llamaSrc, parakeetSourceDir: parakeetSrc }),
      /cp311/i,
    );
    fs.rmSync(path.join(parakeetSrc, 'legacy.cp311-win_amd64.pyd'));

    // Missing llama-cli.exe must fail closed.
    fs.rmSync(path.join(llamaSrc, 'llama-cli.exe'));
    assert.throws(
      () => stageStoreRuntimes({ stagingRoot: fs.mkdtempSync(path.join(tempDir, 'cli-')), llamaCppSourceDir: llamaSrc, parakeetSourceDir: parakeetSrc }),
      { code: 'MSIX_LLAMA_RUNTIME_INVALID' },
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('createMsixAfterPackHook refreshes win32 Speakrs integrity, enforces Store marker, and blocks NVIDIA payloads', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-afterpack-'));
  try {
    const resourcesPath = path.join(tempDir, 'resources');
    const asarSource = path.join(tempDir, 'app-source');
    const rendererDir = path.join(asarSource, 'src', 'renderer');
    fs.mkdirSync(rendererDir, { recursive: true });
    fs.mkdirSync(resourcesPath, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'src', 'renderer', 'index.html'), path.join(rendererDir, 'index.html'));
    await createPackage(asarSource, path.join(resourcesPath, 'app.asar'));
    const context = {
      electronPlatformName: 'win32',
      appOutDir: tempDir,
      packager: { getResourcesDir: () => resourcesPath },
    };
    const binDir = path.join(resourcesPath, 'bin');
    const cliPath = path.join(binDir, getSpeakrsCliBinaryName('win32'));
    const wavPath = path.join(binDir, SPEAKRS_VALIDATE_WAV_NAME);

    writeMinimalPeExecutable(cliPath, Buffer.from('initial'));
    fs.writeFileSync(wavPath, Buffer.from('RIFF-fixture'));
    writeSpeakrsPackagedIntegrityManifest(binDir, 'win32');
    stageTinyAsrFixture(binDir, 'win32');

    // Simulate Authenticode modifying speakrs-cli.exe before afterPack.
    writeMinimalPeExecutable(cliPath, Buffer.from('signed-msix'));
    writeWindowsPythonTree(path.join(resourcesPath, 'python'));
    const crt = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'];
    for (const name of crt) {
      writeMinimalPeExecutable(path.join(resourcesPath, 'python', name), Buffer.from(name));
    }

    const hook = createMsixAfterPackHook();

    // Missing distribution-mode.json fails closed.
    await assert.rejects(
      () => hook(context),
      { code: 'MSIX_DISTRIBUTION_MARKER_INVALID' },
    );

    writeStoreDistributionModeFile(resourcesPath);
    const { llamaSrc, parakeetSrc } = makeCleanRuntimeSources(path.join(tempDir, 'runtime-sources'));
    await assert.rejects(
      () => hook(context),
      { code: 'MSIX_LLAMA_RUNTIME_INVALID' },
    );
    stageStoreRuntimes({ stagingRoot: resourcesPath, llamaCppSourceDir: llamaSrc, parakeetSourceDir: parakeetSrc });
    await hook(context);
    assert.equal(inspectPackagedSpeakrsLayout({ platform: 'win32', resourcesPath }).ok, true);
    const isolated = path.join(resourcesPath, 'python', 'parakeet');
    for (const name of ['python.exe', 'python314.dll', 'python3.dll', 'msvcp140_1.dll', ...crt]) {
      assert.deepEqual(fs.readFileSync(path.join(isolated, name)), fs.readFileSync(path.join(resourcesPath, 'python', name)));
    }
    assert.equal(fs.readFileSync(path.join(isolated, 'python314._pth'), 'utf8'),
      '../Lib\n../DLLs\n..\n../../backend\n../../runtimes/parakeet\n');
    const runtime = path.join(resourcesPath, 'runtimes', 'llama-cpp');
    for (const dir of [runtime, path.join(runtime, 'extract')]) {
      if (dir !== runtime) {
        fs.mkdirSync(dir);
        for (const name of fs.readdirSync(runtime)) {
          if (name !== 'extract' && !crt.includes(name)) {
            fs.renameSync(path.join(runtime, name), path.join(dir, name));
          }
        }
        await hook(context);
      }
      for (const name of crt) {
        assert.deepEqual(fs.readFileSync(path.join(dir, name)), fs.readFileSync(path.join(resourcesPath, 'python', name)));
      }
    }

    // ctranslate2/cudnn64_9.dll is pruned inside the packed Store output so
    // ctranslate2 left with Whisper in H-3; no prepared resource path is pruned
    // or exempted from the zero-NVIDIA scan, so any cudnn64_9.dll fails closed.
    assert.deepEqual(MSIX_PRUNED_PREPARED_RESOURCES, []);
    const ctranslateCudnn = path.join(resourcesPath, 'python', 'Lib', 'site-packages', 'ctranslate2', 'cudnn64_9.dll');
    fs.mkdirSync(path.dirname(ctranslateCudnn), { recursive: true });
    fs.writeFileSync(ctranslateCudnn, Buffer.from('nvidia-cudnn-shim'));
    await assert.rejects(
      () => hook(context),
      { code: 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' },
    );
    fs.rmSync(path.join(resourcesPath, 'python', 'Lib', 'site-packages', 'ctranslate2'), { recursive: true, force: true });

    // The retired Whisper CUDA loader (nvidia_dll_loader.py, removed in H-4) is
    // no longer allowlisted: an `nvidia_`-named file at its old path or any
    // other location fails closed.
    assert.deepEqual(MSIX_ALLOWED_FIRST_PARTY_PATHS, []);
    const firstPartyLoader = path.join(resourcesPath, 'backend', 'transcription', 'nvidia_dll_loader.py');
    fs.mkdirSync(path.dirname(firstPartyLoader), { recursive: true });
    fs.writeFileSync(firstPartyLoader, '# retired loader\n');
    await assert.rejects(
      () => hook(context),
      { code: 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' },
    );
    fs.rmSync(firstPartyLoader, { force: true });
    const wrongLocationLoader = path.join(resourcesPath, 'nvidia_dll_loader.py');
    fs.writeFileSync(wrongLocationLoader, '# retired loader\n');
    await assert.rejects(
      () => hook(context),
      { code: 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' },
    );
    fs.rmSync(wrongLocationLoader, { force: true });

    // Injecting an NVIDIA CUDA DLL elsewhere into packed resources still fails closed.
    fs.writeFileSync(path.join(resourcesPath, 'cublas64_12.dll'), Buffer.from('nvidia'));
    await assert.rejects(
      () => hook(context),
      { code: 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' },
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('CLI --dry-run, --stage-only, and non-win32 live build guard behave cleanly', async () => {
  const dryRun = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'build-msix.js'), '--dry-run', '--test-identity'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /\[build-msix\] OK \(dry-run\)/);
  assert.match(dryRun.stdout, /"visualAssetsVerified": 45/);
  assert.match(dryRun.stdout, /"privacyPolicyUrl": "https:\/\/avanevis\.com\/privacy"/);

  // Without identity env vars or --test-identity, dry-run must fail closed.
  await assert.rejects(
    () => runMsixBuild({ argv: ['--dry-run'], env: {}, platform: 'linux' }),
    { code: 'MSIX_IDENTITY_MISSING' },
  );

  // Live MSIX build on non-win32 host must fail closed with clear message.
  await assert.rejects(
    () => runMsixBuild({ argv: ['--test-identity'], env: {}, platform: 'linux' }),
    { code: 'MSIX_UNSUPPORTED_HOST' },
  );

  // --stage-only works cleanly on Linux with clean runtime sources and persists staging dir.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-cli-stage-'));
  try {
    const { llamaSrc, parakeetSrc } = makeCleanRuntimeSources(tempDir);
    const outStage = path.join(tempDir, 'staged-out');
    const result = await runMsixBuild({
      argv: [
        '--stage-only',
        '--test-identity',
        '--llama-cpp-dir', llamaSrc,
        '--parakeet-dir', parakeetSrc,
        '--staging-dir', outStage,
      ],
      env: {},
      platform: 'linux',
      runtimePins: null,
    });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'stage-only');
    assert.equal(fs.existsSync(path.join(outStage, DISTRIBUTION_MODE_MARKER_FILENAME)), true);
    await assert.rejects(
      () => runMsixBuild({
        argv: ['--dry-run', '--test-identity', '--llama-cpp-dir', llamaSrc, '--parakeet-dir', parakeetSrc],
        env: {},
      }),
      { code: 'MSIX_RUNTIME_PIN_MISMATCH' },
      'runtimes of another version are refused',
    );
    assert.equal(fs.existsSync(path.join(outStage, 'runtimes', 'llama-cpp', 'llama-cli.exe')), true);
    assert.equal(fs.existsSync(path.join(outStage, 'runtimes', 'parakeet', 'onnx_asr', '__init__.py')), true);
    await assert.rejects(
      () => runMsixBuild({
        argv: ['--stage-only', '--test-identity', '--staging-dir', outStage],
        env: {},
      }),
      { code: 'EEXIST' },
    );
    assert.equal(fs.existsSync(path.join(outStage, 'runtimes', 'llama-cpp', 'llama-cli.exe')), true);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
