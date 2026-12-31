'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const AdmZip = require('adm-zip');
const { makeStoreLlamaPe } = require('./fixtures/store-llama-pe');
const { writePackagedAppCode } = require('./fixtures/packaged-app-code');
const { writeWindowsPythonTree } = require('./fixtures/windows-python-tree');

const {
  DEFAULT_APPX_ASSETS_DIR,
  MSIX_REQUIRED_ASSETS,
  MSIX_TEST_IDENTITY,
  stageStoreRuntimes,
  writeStoreDistributionModeFile,
} = require('../../scripts/build-msix');
const { STORE_PARAKEET_LAUNCHER_FILES } = require('../../build/store-parakeet-trim');
const {
  runMsixVerify,
  verifyAppxManifestXml,
  verifyMsixArchive,
  verifyUnpackedStoreDir,
} = require('../../scripts/verify-msix-packaging');
const {
  SPEAKRS_VALIDATE_WAV_NAME,
  getSpeakrsCliBinaryName,
  writeSpeakrsPackagedIntegrityManifest,
} = require('../../build/prepare-resources');

const { STORE_LICENCE_TEXTS } = require('../../build/store-licence-texts');
const { stageTinyAsrFixture } = require('./tinyasr-cli-fixture');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const VERIFY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-msix-packaging.js');

function writeMinimalPeExecutable(filePath, trailingBytes = Buffer.from('unsigned'), machine = 0x8664) {
  const header = Buffer.alloc(0x48, 0);
  header.write('MZ', 0, 'ascii');
  header.writeUInt32LE(0x40, 0x3c);
  header.write('PE\0\0', 0x40, 'ascii');
  header.writeUInt16LE(machine, 0x44);
  const content = Buffer.concat([header, trailingBytes]);
  if (filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
  return content;
}

function makeCleanRuntimeSources(rootDir) {
  const llamaSrc = path.join(rootDir, 'src-llama');
  const parakeetSrc = path.join(rootDir, 'src-parakeet');
  fs.mkdirSync(llamaSrc, { recursive: true });
  fs.mkdirSync(path.join(parakeetSrc, 'onnxruntime', 'capi'), { recursive: true });
  fs.mkdirSync(path.join(parakeetSrc, 'onnx_asr'), { recursive: true });

  writeMinimalPeExecutable(path.join(llamaSrc, 'llama-cli.exe'), Buffer.from('llama-cli'));
  writeMinimalPeExecutable(path.join(llamaSrc, 'llama-server.exe'), Buffer.from('llama-server'));
  fs.writeFileSync(path.join(llamaSrc, 'ggml-cuda.dll'), makeStoreLlamaPe());

  fs.writeFileSync(path.join(parakeetSrc, 'onnx_asr', '__init__.py'), 'VERSION = "0.12.0"\n', 'utf8');
  fs.writeFileSync(path.join(parakeetSrc, 'onnxruntime', '__init__.py'), '');
  writeMinimalPeExecutable(
    path.join(parakeetSrc, 'onnxruntime', 'capi', 'onnxruntime_pybind11_state.cp314-win_amd64.pyd'),
    Buffer.from('ort-py'),
  );
  return { llamaSrc, parakeetSrc };
}

function createCleanUnpackedFixture(rootDir) {
  const unpackedDir = path.join(rootDir, 'win-unpacked');
  const resourcesDir = path.join(unpackedDir, 'resources');
  const binDir = path.join(resourcesDir, 'bin');

  writeStoreDistributionModeFile(resourcesDir);
  writeMinimalPeExecutable(path.join(binDir, getSpeakrsCliBinaryName('win32')), Buffer.from('speakrs-cli'));
  fs.writeFileSync(path.join(binDir, SPEAKRS_VALIDATE_WAV_NAME), Buffer.from('RIFF-fixture'));
  writeSpeakrsPackagedIntegrityManifest(binDir, 'win32');
  stageTinyAsrFixture(binDir, 'win32');

  // Trimmed Windows standalone Python layout (build/windows-python-trim.js).
  writeWindowsPythonTree(path.join(resourcesDir, 'python'));
  const { llamaSrc, parakeetSrc } = makeCleanRuntimeSources(rootDir);
  for (const name of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'msvcp140_1.dll']) {
    const bytes = writeMinimalPeExecutable(path.join(resourcesDir, 'python', name), Buffer.from(name));
    if (name !== 'msvcp140_1.dll') fs.writeFileSync(path.join(llamaSrc, name), bytes);
    if (name === 'vcruntime140.dll') fs.writeFileSync(path.join(binDir, name), bytes);
  }

  stageStoreRuntimes({
    stagingRoot: resourcesDir,
    llamaCppSourceDir: llamaSrc,
    parakeetSourceDir: parakeetSrc,
  });

  for (const [place] of STORE_LICENCE_TEXTS) {
    fs.mkdirSync(path.dirname(path.join(resourcesDir, place)), { recursive: true });
    fs.writeFileSync(path.join(resourcesDir, place), 'licence text');
  }

  writePackagedAppCode(resourcesDir);
  writeMinimalPeExecutable(path.join(unpackedDir, 'AvaNevis.exe'), Buffer.from('app'));
  writeMinimalPeExecutable(path.join(resourcesDir, 'ffmpeg', 'ffmpeg.exe'), Buffer.from('ffmpeg'));
  for (const name of STORE_PARAKEET_LAUNCHER_FILES) {
    writeMinimalPeExecutable(path.join(resourcesDir, 'python', 'parakeet', name), Buffer.from(name));
  }
  fs.writeFileSync(path.join(resourcesDir, 'python', 'parakeet', 'python314._pth'), '../Lib\n');

  return { unpackedDir, resourcesDir, binDir };
}

function buildAppxManifestXml({
  name = 'ExampleOrg.AvaNevis',
  publisher = 'CN=11111111-2222-3333-4444-555555555555',
  publisherDisplayName = 'AvaNevis',
  version = '1.5.0.0',
  arch = 'x64',
  capabilities = ['runFullTrust', 'microphone'],
  targetDeviceFamily = '<TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.22000.0" MaxVersionTested="10.0.26100.0" />',
  application = '<Application Id="AvaNevis" Executable="app\\AvaNevis.exe" EntryPoint="Windows.FullTrustApplication" />',
  extraXml = '',
} = {}) {
  const capLines = capabilities.map((cap) => (
    cap === 'microphone'
      ? `    <DeviceCapability Name="${cap}" />`
      : `    <rescap:Capability Name="${cap}" />`
  )).join('\n');
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10" xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities">',
    `  <Identity Name="${name}" ProcessorArchitecture="${arch}" Publisher="${publisher}" Version="${version}" />`,
    '  <Properties>',
    '    <DisplayName>AvaNevis</DisplayName>',
    `    <PublisherDisplayName>${publisherDisplayName}</PublisherDisplayName>`,
    '  </Properties>',
    '  <Dependencies>',
    targetDeviceFamily ? `    ${targetDeviceFamily}` : '',
    '  </Dependencies>',
    '  <Capabilities>',
    capLines,
    '  </Capabilities>',
    '  <Applications>',
    application ? `    ${application}` : '',
    '  </Applications>',
    extraXml,
    '</Package>',
    '',
  ].join('\n');
}

function writeMsixFromEntries(msixPath, entriesMap) {
  const zip = new AdmZip();
  for (const [entryPath, data] of entriesMap.entries()) {
    const entry = zip.addFile(entryPath, Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'));
    entry.header.method = 0; // Stored, not compressed: these tests write many archives of the whole app.
  }
  zip.writeZip(msixPath);
}

function createCleanMsixEntries(rootDir, manifestOverrides = {}) {
  const { unpackedDir } = createCleanUnpackedFixture(rootDir);
  const entries = new Map();
  entries.set('AppxManifest.xml', Buffer.from(buildAppxManifestXml(manifestOverrides), 'utf8'));

  for (const spec of MSIX_REQUIRED_ASSETS) {
    entries.set(
      `assets/${spec.fileName}`,
      fs.readFileSync(path.join(DEFAULT_APPX_ASSETS_DIR, spec.fileName)),
    );
  }

  const stack = [unpackedDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const rel = path.relative(unpackedDir, fullPath).split(path.sep).join('/');
        entries.set(`app/${rel}`, fs.readFileSync(fullPath));
      }
    }
  }
  return entries;
}

test('verify-msix-packaging --assets succeeds on repo build/appx and rejects missing flags', () => {
  const cliResult = spawnSync(process.execPath, [VERIFY_SCRIPT, '--assets'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(cliResult.status, 0, cliResult.stderr);
  assert.match(cliResult.stdout, /\[verify-msix\] OK/);
  assert.match(cliResult.stdout, /"count": 45/);

  assert.throws(() => runMsixVerify({ argv: [] }), { code: 'MSIX_VERIFY_CLI_INVALID' });
});

test('verifyUnpackedStoreDir passes on clean fixture and fails closed on tampered Speakrs, missing marker, leaked NVIDIA/pip, or tampered first-party loader', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-verify-unpacked-'));
  try {
    const { unpackedDir, resourcesDir, binDir } = createCleanUnpackedFixture(rootDir);
    const okReport = verifyUnpackedStoreDir(unpackedDir);
    assert.equal(okReport.ok, true);
    assert.equal(okReport.llamaExecutable, 'resources/runtimes/llama-cpp/llama-cli.exe');
    assert.equal(okReport.llamaServerExecutable, 'resources/runtimes/llama-cpp/llama-server.exe');

    // Tampered speakrs-cli.exe
    const cliPath = path.join(binDir, getSpeakrsCliBinaryName('win32'));
    const originalCli = fs.readFileSync(cliPath);
    writeMinimalPeExecutable(cliPath, Buffer.from('tampered-cli'));
    assert.throws(() => verifyUnpackedStoreDir(unpackedDir), { code: 'MSIX_SPEAKRS_INTEGRITY_FAILED' });
    fs.writeFileSync(cliPath, originalCli);

    // Tampered and missing tinyasr-cli.exe
    const tinyAsrPath = stageTinyAsrFixture(binDir, 'win32', { payload: 'tampered', withPin: false });
    assert.throws(() => verifyUnpackedStoreDir(unpackedDir), { code: 'MSIX_TINYASR_INTEGRITY_FAILED' });
    fs.rmSync(tinyAsrPath);
    assert.throws(() => verifyUnpackedStoreDir(unpackedDir), { code: 'MSIX_TINYASR_INTEGRITY_FAILED' });
    stageTinyAsrFixture(binDir, 'win32');

    // Leaked cudnn64_9.dll (any site-packages folder; ctranslate2 left with Whisper in H-3)
    const cudnnLeak = path.join(resourcesDir, 'python', 'Lib', 'site-packages', 'ctranslate2', 'cudnn64_9.dll');
    fs.mkdirSync(path.dirname(cudnnLeak), { recursive: true });
    fs.writeFileSync(cudnnLeak, Buffer.from('cudnn-leak'));
    assert.throws(() => verifyUnpackedStoreDir(unpackedDir), { code: 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' });
    fs.rmSync(path.dirname(cudnnLeak), { recursive: true, force: true });

    // Leaked pip
    const pipLeak = path.join(resourcesDir, 'python', 'Lib', 'site-packages', 'pip', '__init__.py');
    fs.mkdirSync(path.dirname(pipLeak), { recursive: true });
    fs.writeFileSync(pipLeak, '');
    assert.throws(() => verifyUnpackedStoreDir(unpackedDir), { code: 'MSIX_FORBIDDEN_PIP_PAYLOAD' });
    fs.rmSync(path.dirname(pipLeak), { recursive: true, force: true });

    // The retired nvidia_dll_loader.py (H-4) is no longer allowlisted anywhere
    const loaderPath = path.join(resourcesDir, 'backend', 'transcription', 'nvidia_dll_loader.py');
    fs.mkdirSync(path.dirname(loaderPath), { recursive: true });
    fs.writeFileSync(loaderPath, '# retired loader\n');
    assert.throws(() => verifyUnpackedStoreDir(unpackedDir), { code: 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' });
    fs.rmSync(loaderPath);

    // Missing distribution-mode.json
    const markerPath = path.join(resourcesDir, 'distribution-mode.json');
    fs.rmSync(markerPath);
    assert.throws(() => verifyUnpackedStoreDir(unpackedDir), { code: 'MSIX_DISTRIBUTION_MARKER_INVALID' });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('verifyUnpackedStoreDir reports both executable paths through a symlinked ancestor', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-verify-ancestor-'));
  try {
    createCleanUnpackedFixture(rootDir);
    const alias = path.join(rootDir, 'ancestor-link');
    fs.symlinkSync(rootDir, alias, 'junction');
    const report = verifyUnpackedStoreDir(path.join(alias, 'win-unpacked'));
    assert.equal(report.llamaExecutable, 'resources/runtimes/llama-cpp/llama-cli.exe');
    assert.equal(report.llamaServerExecutable, 'resources/runtimes/llama-cpp/llama-server.exe');
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('verifyMsixArchive validates clean MSIX and rejects tampered Speakrs, leaked cuDNN/pip, missing marker, bad version, and test identity unless allowed', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-verify-msix-'));
  try {
    const cleanEntries = createCleanMsixEntries(path.join(rootDir, 'clean'));
    const cleanMsix = path.join(rootDir, 'clean.msix');
    writeMsixFromEntries(cleanMsix, cleanEntries);

    const report = verifyMsixArchive(cleanMsix);
    assert.equal(report.ok, true);
    assert.equal(report.identityName, 'ExampleOrg.AvaNevis');
    assert.equal(report.version, '1.5.0.0');
    assert.equal(report.isTestIdentity, false);
    assert.equal(report.visualAssetsVerified, 45);

    // The command compares with the version and the runtimes of this checkout, which the fixture has not.
    const cliRefused = spawnSync(process.execPath, [VERIFY_SCRIPT, '--msix', cleanMsix], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(cliRefused.status, 1);
    assert.match(cliRefused.stderr, /MSIX_MANIFEST_VERSION_INVALID/);

    // 1. Test identity rejected by default and accepted only with --allow-test-identity
    const testEntries = new Map(cleanEntries);
    testEntries.set('AppxManifest.xml', Buffer.from(buildAppxManifestXml({
      name: MSIX_TEST_IDENTITY.identityName,
      publisher: MSIX_TEST_IDENTITY.publisher,
      publisherDisplayName: MSIX_TEST_IDENTITY.publisherDisplayName,
    }), 'utf8'));
    const testMsix = path.join(rootDir, 'test-id.msix');
    writeMsixFromEntries(testMsix, testEntries);
    assert.throws(() => verifyMsixArchive(testMsix), { code: 'MSIX_TEST_IDENTITY_FORBIDDEN' });
    const allowedReport = verifyMsixArchive(testMsix, { allowTestIdentity: true });
    assert.equal(allowedReport.ok, true);
    assert.equal(allowedReport.isTestIdentity, true);

    const verifyBuilt = (options) => runMsixVerify({ argv: ['--msix', testMsix, '--allow-test-identity'], runtimePins: null, ...options });
    assert.equal(verifyBuilt({ appVersion: '0.5.0' }).msix.isTestIdentity, true);
    assert.throws(() => verifyBuilt({ appVersion: '0.5.1' }), { code: 'MSIX_MANIFEST_VERSION_INVALID' }, 'a package of another version');
    assert.throws(
      () => verifyBuilt({ appVersion: '0.5.0', runtimePins: undefined }),
      { code: 'MSIX_RUNTIME_PIN_MISMATCH' },
      'runtimes that are not the pinned ones',
    );

    // 2. Three parts, a last part other than 0 and a first part of 0 fail closed
    for (const badVersion of ['1.5.0', '1.5.0.1', '0.5.0.0']) {
      const badVerEntries = new Map(cleanEntries);
      badVerEntries.set('AppxManifest.xml', Buffer.from(buildAppxManifestXml({ version: badVersion }), 'utf8'));
      const badVerMsix = path.join(rootDir, `bad-ver-${badVersion}.msix`);
      writeMsixFromEntries(badVerMsix, badVerEntries);
      assert.throws(() => verifyMsixArchive(badVerMsix), { code: 'MSIX_MANIFEST_VERSION_INVALID' });
    }

    // 3. Tampered speakrs-cli.exe inside MSIX fails closed
    const badSpeakrsEntries = new Map(cleanEntries);
    badSpeakrsEntries.set('app/resources/bin/speakrs-cli.exe', writeMinimalPeExecutable(null, Buffer.from('evil-speakrs')));
    const badSpeakrsMsix = path.join(rootDir, 'bad-speakrs.msix');
    writeMsixFromEntries(badSpeakrsMsix, badSpeakrsEntries);
    assert.throws(() => verifyMsixArchive(badSpeakrsMsix), { code: 'MSIX_SPEAKRS_INTEGRITY_FAILED' });

    // The same for tinyasr-cli.exe
    const badTinyAsrEntries = new Map(cleanEntries);
    const badTinyAsrMsix = path.join(rootDir, 'bad-tinyasr.msix');
    badTinyAsrEntries.set('app/resources/bin/tinyasr-cli.exe', writeMinimalPeExecutable(null, Buffer.from('evil-tinyasr')));
    writeMsixFromEntries(badTinyAsrMsix, badTinyAsrEntries);
    assert.throws(() => verifyMsixArchive(badTinyAsrMsix), { code: 'MSIX_TINYASR_INTEGRITY_FAILED' });
    badTinyAsrEntries.delete('app/resources/bin/tinyasr-cli.exe');
    writeMsixFromEntries(badTinyAsrMsix, badTinyAsrEntries);
    assert.throws(() => verifyMsixArchive(badTinyAsrMsix), { code: 'MSIX_TINYASR_INTEGRITY_FAILED' });

    // 4. Leaked cudnn64_9.dll inside MSIX fails closed
    const cudnnEntries = new Map(cleanEntries);
    cudnnEntries.set('app/resources/python/Lib/site-packages/ctranslate2/cudnn64_9.dll', Buffer.from('cudnn'));
    const cudnnMsix = path.join(rootDir, 'cudnn.msix');
    writeMsixFromEntries(cudnnMsix, cudnnEntries);
    assert.throws(() => verifyMsixArchive(cudnnMsix), { code: 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' });

    // 5. Leaked pip inside MSIX fails closed
    const pipEntries = new Map(cleanEntries);
    pipEntries.set('app/resources/python/Scripts/pip.exe', Buffer.from('pip'));
    const pipMsix = path.join(rootDir, 'pip.msix');
    writeMsixFromEntries(pipMsix, pipEntries);
    assert.throws(() => verifyMsixArchive(pipMsix), { code: 'MSIX_FORBIDDEN_PIP_PAYLOAD' });

    // 6. The retired nvidia_dll_loader.py inside MSIX fails closed
    const tamperedLoaderEntries = new Map(cleanEntries);
    tamperedLoaderEntries.set('app/resources/backend/transcription/nvidia_dll_loader.py', Buffer.from('# tampered'));
    const tamperedLoaderMsix = path.join(rootDir, 'tampered-loader.msix');
    writeMsixFromEntries(tamperedLoaderMsix, tamperedLoaderEntries);
    assert.throws(() => verifyMsixArchive(tamperedLoaderMsix), { code: 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD' });

    // 7. Missing distribution-mode.json inside MSIX fails closed
    const noMarkerEntries = new Map(cleanEntries);
    noMarkerEntries.delete('app/resources/distribution-mode.json');
    const noMarkerMsix = path.join(rootDir, 'no-marker.msix');
    writeMsixFromEntries(noMarkerMsix, noMarkerEntries);
    assert.throws(() => verifyMsixArchive(noMarkerMsix), { code: 'MSIX_DISTRIBUTION_MARKER_INVALID' });

    // 7b. Leaked direct-only runtimes/parakeet-base inside MSIX fails closed
    const leakedBaseEntries = new Map(cleanEntries);
    leakedBaseEntries.set('app/resources/runtimes/parakeet-base/parakeet-onnx-win-cpu-v1/deadbeef/pkg.py', Buffer.from('# leaked'));
    const leakedBaseMsix = path.join(rootDir, 'leaked-parakeet-base.msix');
    writeMsixFromEntries(leakedBaseMsix, leakedBaseEntries);
    assert.throws(() => verifyMsixArchive(leakedBaseMsix), { code: 'MSIX_PARAKEET_RUNTIME_INVALID' });

    // 8. Missing capability or foreign cp311 in Parakeet fails closed
    assert.throws(
      () => verifyAppxManifestXml(buildAppxManifestXml({ capabilities: ['runFullTrust'] })),
      { code: 'MSIX_MANIFEST_CAPABILITY_MISSING' },
    );
    const abiEntries = new Map(cleanEntries);
    abiEntries.set(
      'app/resources/runtimes/parakeet/legacy.cp311-win_amd64.pyd',
      writeMinimalPeExecutable(null, Buffer.from('cp311')),
    );
    const abiMsix = path.join(rootDir, 'abi.msix');
    writeMsixFromEntries(abiMsix, abiEntries);
    assert.throws(() => verifyMsixArchive(abiMsix), { code: 'MSIX_PARAKEET_RUNTIME_INVALID' });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('Store verifiers enforce Windows Python and Store Parakeet build-time trims in unpacked and archive output', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-verify-trims-'));
  try {
    const { unpackedDir, resourcesDir } = createCleanUnpackedFixture(path.join(rootDir, 'unpacked'));
    assert.equal(verifyUnpackedStoreDir(unpackedDir).ok, true);

    const inject = (rel, data = 'x') => {
      const target = path.join(resourcesDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      return target;
    };

    // Unpacked: pruned Python payload (any case) and a missing required runtime file.
    for (const rel of ['python/python314.PDB', 'python/Lib/TkInter/__init__.py', 'python/tcl/tcl8.6/init.tcl',
      'python/Lib/site-packages/setuptools/__init__.py', 'python/Lib/site-packages/numpy/tests/test_x.py']) {
      const target = inject(rel);
      assert.throws(() => verifyUnpackedStoreDir(unpackedDir), { code: 'MSIX_PYTHON_TRIM_VIOLATION' }, rel);
      fs.rmSync(target);
    }
    fs.rmSync(path.join(resourcesDir, 'python', 'Lib', 'TkInter'), { recursive: true, force: true });
    fs.rmSync(path.join(resourcesDir, 'python', 'tcl'), { recursive: true, force: true });
    fs.rmSync(path.join(resourcesDir, 'python', 'Lib', 'site-packages', 'setuptools'), { recursive: true, force: true });
    fs.rmSync(path.join(resourcesDir, 'python', 'Lib', 'site-packages', 'numpy', 'tests'), { recursive: true, force: true });
    const dllPath = path.join(resourcesDir, 'python', 'python314.dll');
    const dll = fs.readFileSync(dllPath);
    fs.rmSync(dllPath);
    assert.throws(() => verifyUnpackedStoreDir(unpackedDir), { code: 'MSIX_PYTHON_TRIM_VIOLATION', message: /python314\.dll/ });
    fs.writeFileSync(dllPath, dll);

    // Unpacked: pruned Parakeet payload.
    const testsFile = inject('runtimes/parakeet/numpy/_core/tests/test_api.py');
    assert.throws(() => verifyUnpackedStoreDir(unpackedDir), { code: 'MSIX_PARAKEET_RUNTIME_INVALID' });
    fs.rmSync(path.dirname(testsFile), { recursive: true });
    assert.equal(verifyUnpackedStoreDir(unpackedDir).ok, true);

    // Archive: same rules over ZIP entry paths.
    const cleanEntries = createCleanMsixEntries(path.join(rootDir, 'archive'));
    const cleanMsix = path.join(rootDir, 'clean.msix');
    writeMsixFromEntries(cleanMsix, cleanEntries);
    const report = verifyMsixArchive(cleanMsix);
    assert.equal(report.ok, true);
    assert.ok(report.pythonFiles > 0);

    const cases = [
      ['app/resources/python/DLLs/libcrypto-3-x64.pdb', 'MSIX_PYTHON_TRIM_VIOLATION'],
      ['app/resources/runtimes/parakeet/numpy/tests/test_x.py', 'MSIX_PARAKEET_RUNTIME_INVALID'],
    ];
    for (const [entryPath, code] of cases) {
      const entries = new Map(cleanEntries);
      entries.set(entryPath, Buffer.from('payload'));
      const msixPath = path.join(rootDir, `${path.posix.basename(entryPath)}.msix`);
      writeMsixFromEntries(msixPath, entries);
      assert.throws(() => verifyMsixArchive(msixPath), { code }, entryPath);
    }

    const tensorrtEntries = new Map(cleanEntries);
    tensorrtEntries.set(
      'app/resources/runtimes/parakeet/onnxruntime/capi/onnxruntime_providers_tensorrt.dll',
      writeMinimalPeExecutable(null, Buffer.from('trt')),
    );
    const tensorrtMsix = path.join(rootDir, 'tensorrt.msix');
    writeMsixFromEntries(tensorrtMsix, tensorrtEntries);
    assert.throws(() => verifyMsixArchive(tensorrtMsix), { code: 'MSIX_PARAKEET_RUNTIME_INVALID', message: /tensorrt/ });

    const missingDllEntries = new Map(cleanEntries);
    missingDllEntries.delete('app/resources/python/python314.dll');
    const missingDllMsix = path.join(rootDir, 'missing-python-dll.msix');
    writeMsixFromEntries(missingDllMsix, missingDllEntries);
    assert.throws(
      () => verifyMsixArchive(missingDllMsix),
      { code: 'MSIX_PYTHON_TRIM_VIOLATION', message: /required path missing: python314\.dll/ },
    );
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('verifyUnpackedStoreDir rejects symlinks along or inside checked resource roots', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-verify-symlink-'));
  try {
    const { unpackedDir } = createCleanUnpackedFixture(rootDir);
    const targets = [
      path.join(unpackedDir, 'resources', 'distribution-mode.json'),
      path.join(unpackedDir, 'resources', 'bin', 'speakrs-integrity.json'),
      path.join(unpackedDir, 'resources', 'bin', 'speakrs-cli.exe'),
      path.join(unpackedDir, 'resources', 'bin'),
    ];
    for (const symlinkTarget of targets) {
      const normalizedTarget = path.resolve(symlinkTarget);
      const symlinkFs = {
        ...fs,
        lstatSync(targetPath, ...rest) {
          if (path.resolve(targetPath) === normalizedTarget) {
            return {
              isSymbolicLink: () => true,
              isFile: () => false,
              isDirectory: () => false,
            };
          }
          return fs.lstatSync(targetPath, ...rest);
        },
      };
      assert.throws(
        () => verifyUnpackedStoreDir(unpackedDir, { fsModule: symlinkFs }),
        { code: 'MSIX_FORBIDDEN_SYMLINK' },
      );
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('verifyMsixArchive rejects unsafe ZIP paths, case-colliding duplicates, symlink attrs, and nested pip wheels', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-verify-zip-sec-'));
  try {
    const cleanEntries = createCleanMsixEntries(path.join(rootDir, 'clean'));

    // 1. Unsafe ZIP entry paths rejected BEFORE normalization collapses them
    for (const unsafeName of [
      './app/extra.txt',
      'app//extra.txt',
      'app/./extra.txt',
      'app/../evil.txt',
      '..\\evil.txt',
      'app\\..\\evil.txt',
      '/app/extra.txt',
      'C:extra.txt',
      'C:/app/extra.txt',
      'app/%2e%2e/evil.txt',
      'app/bad%zz.txt',
    ]) {
      const zip = new AdmZip();
      zip.addFile('placeholder-unsafe-entry.txt', Buffer.from('bad'));
      const added = zip.getEntries().find((e) => e.entryName === 'placeholder-unsafe-entry.txt');
      added.entryName = unsafeName;
      const badPathMsix = path.join(rootDir, `unsafe-${Buffer.from(unsafeName).toString('hex')}.msix`);
      zip.writeZip(badPathMsix);
      assert.throws(() => verifyMsixArchive(badPathMsix), { code: 'MSIX_ARCHIVE_INVALID_ENTRY' }, unsafeName);
    }

    // 2. Case-colliding duplicate ZIP entries
    for (const [originalName, duplicateName] of [
      ['AppxManifest.xml', 'appxmanifest.xml'],
      ['app/resources/distribution-mode.json', 'app/resources/DISTRIBUTION-MODE.JSON'],
    ]) {
      const zip = new AdmZip();
      zip.addFile(originalName, cleanEntries.get(originalName));
      zip.addFile(duplicateName, Buffer.from('dup'));
      const dupMsix = path.join(rootDir, `dup-${duplicateName.replace(/[^a-z0-9]/gi, '_')}.msix`);
      zip.writeZip(dupMsix);
      assert.throws(() => verifyMsixArchive(dupMsix), { code: 'MSIX_ARCHIVE_INVALID_ENTRY' }, duplicateName);
    }

    // 3. POSIX symlink external attributes (0o120000)
    const symZip = new AdmZip();
    symZip.addFile('app/resources/link.txt', Buffer.from('../target.txt'));
    const symEntry = symZip.getEntries().find((e) => e.entryName === 'app/resources/link.txt');
    symEntry.header.attr = (0o120777 << 16) >>> 0;
    const symMsix = path.join(rootDir, 'symlink.msix');
    symZip.writeZip(symMsix);
    assert.throws(() => verifyMsixArchive(symMsix), { code: 'MSIX_ARCHIVE_SYMLINK_ENTRY' });

    // 4. Nested .whl / .zip smuggling pip/ or pip-*.dist-info/ under python/ or parakeet/
    for (const [archivePath, memberPath] of [
      ['app/resources/python/Lib/site-packages/smuggled-1.0-py3-none-any.whl', 'pip/__init__.py'],
      ['app/resources/python/Lib/site-packages/smuggled-dist.zip', 'pip-24.0.dist-info/METADATA'],
      ['app/resources/runtimes/parakeet/smuggled.whl', 'ensurepip/__init__.py'],
    ]) {
      const inner = new AdmZip();
      inner.addFile(memberPath, Buffer.from('smuggled'));
      const nestedEntries = new Map(cleanEntries);
      nestedEntries.set(archivePath, inner.toBuffer());
      const nestedMsix = path.join(rootDir, `nested-${path.basename(archivePath)}.msix`);
      writeMsixFromEntries(nestedMsix, nestedEntries);
      assert.throws(() => verifyMsixArchive(nestedMsix), { code: 'MSIX_FORBIDDEN_PIP_PAYLOAD' }, `${archivePath}:${memberPath}`);
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('verifyAppxManifestXml rejects XML comment spoofing, unclosed comments, missing TargetDeviceFamily/Application, and entity-encoded test identity', () => {
  // Commented <Identity> and <DeviceCapability> must not satisfy requirements or cause false matches
  const commentedCaps = buildAppxManifestXml({ capabilities: ['runFullTrust'] })
    .replace('</Capabilities>', '    <!-- <DeviceCapability Name="microphone" /> -->\n  </Capabilities>');
  assert.throws(() => verifyAppxManifestXml(commentedCaps), { code: 'MSIX_MANIFEST_CAPABILITY_MISSING' });

  const extraCommentedIdentity = buildAppxManifestXml({
    extraXml: '<!-- <Identity Name="AvaNevis.LocalTest" Publisher="CN=AvaNevisLocalTest" ProcessorArchitecture="x64" Version="0.5.0.0" /> -->',
  });
  assert.equal(verifyAppxManifestXml(extraCommentedIdentity).isTestIdentity, false);

  // Duplicate active <Identity>
  const dupIdentity = buildAppxManifestXml({
    extraXml: '<Identity Name="ExampleOrg.Other" ProcessorArchitecture="x64" Publisher="CN=11111111-2222-3333-4444-555555555555" Version="0.5.0.0" />',
  });
  assert.throws(() => verifyAppxManifestXml(dupIdentity), { code: 'MSIX_MANIFEST_INVALID' });

  // Unclosed comment
  assert.throws(
    () => verifyAppxManifestXml(`${buildAppxManifestXml()}\n<!-- unclosed`),
    { code: 'MSIX_MANIFEST_INVALID' },
  );

  // Missing or invalid TargetDeviceFamily / Application
  assert.throws(
    () => verifyAppxManifestXml(buildAppxManifestXml({ targetDeviceFamily: '' })),
    { code: 'MSIX_MANIFEST_INVALID' },
  );
  assert.throws(
    () => verifyAppxManifestXml(buildAppxManifestXml({
      targetDeviceFamily: '<TargetDeviceFamily Name="Windows.Desktop" MinVersion="6.3.0.0" MaxVersionTested="10.0.26100.0" />',
    })),
    { code: 'MSIX_MANIFEST_INVALID' },
  );
  assert.throws(
    () => verifyAppxManifestXml(buildAppxManifestXml({ application: '' })),
    { code: 'MSIX_MANIFEST_INVALID' },
  );
  assert.throws(
    () => verifyAppxManifestXml(buildAppxManifestXml({
      application: '<Application Id="AvaNevis" Executable="" />',
    })),
    { code: 'MSIX_MANIFEST_INVALID' },
  );

  // Entity-encoded and whitespace/case-varied test identity bypasses
  const entityTestManifest = buildAppxManifestXml({
    name: '&#65;vaNevis&#x2e;LocalTest',
    publisher: '  cn =  AvaNevisLocalTest  ',
    publisherDisplayName: 'AvaNevis &amp; Other',
  });
  assert.throws(() => verifyAppxManifestXml(entityTestManifest), { code: 'MSIX_TEST_IDENTITY_FORBIDDEN' });
  assert.equal(verifyAppxManifestXml(entityTestManifest, { allowTestIdentity: true }).isTestIdentity, true);
});

test('verifyMsixArchive enforces case-insensitive runtime matching, ggml-cuda.dll presence, and AMD64 PE checks on all runtime binaries', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-verify-runtime-pe-'));
  try {
    const cleanEntries = createCleanMsixEntries(path.join(rootDir, 'clean'));

    // 1. Missing ggml-cuda.dll fails closed
    const noCudaEntries = new Map(cleanEntries);
    noCudaEntries.delete('app/resources/runtimes/llama-cpp/ggml-cuda.dll');
    const noCudaMsix = path.join(rootDir, 'no-ggml-cuda.msix');
    writeMsixFromEntries(noCudaMsix, noCudaEntries);
    assert.throws(() => verifyMsixArchive(noCudaMsix), { code: 'MSIX_LLAMA_RUNTIME_INVALID' });

    // 2. Non-AMD64 (x86 0x014c) or empty DLL in llama-cpp fails closed
    const badLlamaDllEntries = new Map(cleanEntries);
    badLlamaDllEntries.set(
      'app/resources/runtimes/llama-cpp/ggml-cuda.dll',
      writeMinimalPeExecutable(null, Buffer.from('x86-dll'), 0x014c),
    );
    const badLlamaDllMsix = path.join(rootDir, 'bad-llama-dll.msix');
    writeMsixFromEntries(badLlamaDllMsix, badLlamaDllEntries);
    assert.throws(() => verifyMsixArchive(badLlamaDllMsix), { code: 'MSIX_LLAMA_RUNTIME_INVALID' });

    const emptyLlamaDllEntries = new Map(cleanEntries);
    emptyLlamaDllEntries.set('app/resources/runtimes/llama-cpp/ggml-base.dll', Buffer.alloc(0));
    const emptyLlamaDllMsix = path.join(rootDir, 'empty-llama-dll.msix');
    writeMsixFromEntries(emptyLlamaDllMsix, emptyLlamaDllEntries);
    assert.throws(() => verifyMsixArchive(emptyLlamaDllMsix), { code: 'MSIX_LLAMA_RUNTIME_INVALID' });

    // 3. Non-AMD64 .pyd or empty .dll in parakeet fails closed
    const badParakeetPydEntries = new Map(cleanEntries);
    badParakeetPydEntries.set(
      'app/resources/runtimes/parakeet/onnxruntime/capi/onnxruntime_pybind11_state.cp314-win_amd64.pyd',
      writeMinimalPeExecutable(null, Buffer.from('arm64-pyd'), 0xaa64),
    );
    const badParakeetPydMsix = path.join(rootDir, 'bad-parakeet-pyd.msix');
    writeMsixFromEntries(badParakeetPydMsix, badParakeetPydEntries);
    assert.throws(() => verifyMsixArchive(badParakeetPydMsix), { code: 'MSIX_PARAKEET_RUNTIME_INVALID' });

    // 4. Case-insensitive runtime directory casing passes
    const mixedCaseEntries = new Map();
    for (const [entryPath, data] of cleanEntries.entries()) {
      const remapped = entryPath.startsWith('app/resources/runtimes/llama-cpp/')
        ? entryPath.replace('app/resources/runtimes/llama-cpp/', 'app/resources/runtimes/Llama-Cpp/')
        : entryPath;
      mixedCaseEntries.set(remapped, data);
    }
    const mixedCaseMsix = path.join(rootDir, 'mixed-case.msix');
    writeMsixFromEntries(mixedCaseMsix, mixedCaseEntries);
    assert.equal(verifyMsixArchive(mixedCaseMsix).ok, true);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('Store staging, unpacked, and archive verification require unambiguous CUDA 13 imports and reject a CUDA 12 build', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-cuda-linkage-'));
  try {
    const entries = createCleanMsixEntries(path.join(root, 'fixture'));
    const unpacked = path.join(root, 'fixture', 'win-unpacked');
    const source = path.join(root, 'fixture', 'src-llama', 'ggml-cuda.dll');
    const staged = path.join(unpacked, 'resources', 'runtimes', 'llama-cpp', 'ggml-cuda.dll');
    const entryName = 'app/resources/runtimes/llama-cpp/ggml-cuda.dll';
    const malformed = makeStoreLlamaPe();
    malformed.writeUInt32LE(20, 0x98 + 112 + 8 + 4);
    // Decision S1-A: only the CUDA 13 build may ship in the Store MSIX; a
    // CUDA 12 ggml-cuda variant is rejected at staging, unpacked and archive checks.
    const cases = [
      ['cuda13', makeStoreLlamaPe(), 13],
      ['cuda13-delay', makeStoreLlamaPe({ imports: [], delays: ['cudart64_13.dll'] }), 13],
      ['cuda12', makeStoreLlamaPe({ imports: ['cublas64_12.dll'] }), null],
      ['cuda12-delay', makeStoreLlamaPe({ imports: [], delays: ['cudart64_12.dll'] }), null],
      ['missing', makeStoreLlamaPe({ imports: ['kernel32.dll'] }), null],
      ['unknown', makeStoreLlamaPe({ imports: ['cublas64_14.dll'] }), null],
      ['mixed', makeStoreLlamaPe({ imports: ['cublas64_12.dll'], delays: ['cudart64_13.dll'] }), null],
      ['malformed', malformed, null],
    ];
    for (const [label, bytes, major] of cases) {
      fs.writeFileSync(source, bytes);
      fs.writeFileSync(staged, bytes);
      const stageRoot = fs.mkdtempSync(path.join(root, 'stage-'));
      const runStage = () => stageStoreRuntimes({ stagingRoot: stageRoot, llamaCppSourceDir: path.dirname(source), parakeetSourceDir: path.join(root, 'fixture', 'src-parakeet') });
      const archive = path.join(root, `${label}.msix`);
      entries.set(entryName, bytes);
      writeMsixFromEntries(archive, entries);
      if (major) {
        assert.equal(runStage().llamaCudaMajor, major, label);
        assert.equal(verifyUnpackedStoreDir(unpacked).llamaCudaMajor, major, label);
        assert.equal(verifyMsixArchive(archive).runtimes.llamaCudaMajor, major, label);
      } else {
        for (const verify of [runStage, () => verifyUnpackedStoreDir(unpacked), () => verifyMsixArchive(archive)]) {
          assert.throws(verify, { code: 'MSIX_LLAMA_RUNTIME_INVALID' }, label);
        }
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('final Store packages require matching CRT files beside each child executable', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msix-crt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = createCleanMsixEntries(root);
  const archive = path.join(root, 'bad.msix');
  const bin = 'resources/bin/vcruntime140.dll';
  fs.unlinkSync(path.join(root, 'win-unpacked', bin));
  assert.throws(() => verifyUnpackedStoreDir(path.join(root, 'win-unpacked')), { code: 'MSIX_CRT_INVALID' });
  const missing = new Map(entries);
  missing.delete('app/' + bin);
  writeMsixFromEntries(archive, missing);
  assert.throws(() => verifyMsixArchive(archive), { code: 'MSIX_CRT_INVALID' });
  const llama = 'app/resources/runtimes/llama-cpp/';
  const file = llama + 'msvcp140.dll';
  entries.set(llama + 'extract/msvcp140.dll', entries.get(file));
  entries.delete(file);
  writeMsixFromEntries(archive, entries);
  assert.throws(() => verifyMsixArchive(archive), { code: 'MSIX_CRT_INVALID' });
  entries.set(file, entries.get('app/' + bin));
  writeMsixFromEntries(archive, entries);
  assert.throws(() => verifyMsixArchive(archive), { code: 'MSIX_CRT_INVALID' });
});

test('the Store package is refused without the licence text of a runtime inside it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-licences-'));
  try {
    const entries = createCleanMsixEntries(path.join(root, 'fixture'));
    const resources = path.join(root, 'fixture', 'win-unpacked', 'resources');
    const names = STORE_LICENCE_TEXTS.map(([place]) => place);
    for (const pattern of [/^legal\/llama\.cpp-LICENSE\.txt$/, /LICENSE-LLVM-OpenMP$/, /\/flatbuffers-[^/]+\/licenses\/LICENSE$/, /onnxruntime\/ThirdPartyNotices\.txt$/]) {
      const name = names.find((entry) => pattern.test(entry));
      assert.ok(name, String(pattern));
      const without = new Map(entries);
      without.delete(`app/resources/${name}`);
      const archive = path.join(root, 'without.msix');
      writeMsixFromEntries(archive, without);
      const refused = (error) => error.code === 'MSIX_LICENCE_TEXT_MISSING' && error.message.includes(name);
      assert.throws(() => verifyMsixArchive(archive), refused);
      fs.writeFileSync(path.join(resources, name), '');
      assert.throws(() => verifyUnpackedStoreDir(path.dirname(resources)), refused, 'an empty file is no licence text');
      fs.writeFileSync(path.join(resources, name), 'licence text');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Store CUDA linkage verification accepts the extract runtime layout', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-cuda-extract-'));
  try {
    const entries = createCleanMsixEntries(path.join(root, 'fixture'));
    const prefix = 'app/resources/runtimes/llama-cpp/';
    const unpacked = path.join(root, 'fixture', 'win-unpacked');
    const runtime = path.join(unpacked, 'resources', 'runtimes', 'llama-cpp');
    const source = path.join(root, 'fixture', 'src-llama');
    for (const dir of [runtime, source]) {
      fs.mkdirSync(path.join(dir, 'extract'));
      for (const name of ['llama-cli.exe', 'llama-server.exe', 'ggml-cuda.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll']) {
        fs.renameSync(path.join(dir, name), path.join(dir, 'extract', name));
      }
    }
    for (const [name, bytes] of [...entries]) {
      if (name.startsWith(prefix)) {
        entries.delete(name);
        entries.set(`${prefix}extract/${name.slice(prefix.length)}`, bytes);
      }
    }
    const stageRoot = fs.mkdtempSync(path.join(root, 'stage-'));
    assert.equal(stageStoreRuntimes({ stagingRoot: stageRoot, llamaCppSourceDir: source, parakeetSourceDir: path.join(root, 'fixture', 'src-parakeet') }).llamaCudaMajor, 13);
    assert.equal(verifyUnpackedStoreDir(unpacked).llamaCudaMajor, 13);
    const archive = path.join(root, 'extract.msix');
    writeMsixFromEntries(archive, entries);
    assert.equal(verifyMsixArchive(archive).runtimes.llamaCudaMajor, 13);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Store CUDA linkage verification rejects mixed layouts, non-lowercase binary names, bad sibling DLLs, and crafted PE imports', () => {
  const { readStoreLlamaCudaMajorBuffer } = require('../../src/main-process/store-llama-cuda');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-cuda-adversarial-'));
  try {
    const entries = createCleanMsixEntries(path.join(root, 'fixture'));
    const unpacked = path.join(root, 'fixture', 'win-unpacked');
    const runtime = path.join(unpacked, 'resources', 'runtimes', 'llama-cpp');
    const source = path.join(root, 'fixture', 'src-llama');
    const parakeet = path.join(root, 'fixture', 'src-parakeet');

    // 1. Mixed extract/ + root layout fails closed in archive and staging/unpacked
    const mixedEntries = new Map(entries);
    mixedEntries.set('app/resources/runtimes/llama-cpp/extract/llama-cli.exe', entries.get('app/resources/runtimes/llama-cpp/llama-cli.exe'));
    const mixedArchive = path.join(root, 'mixed-layout.msix');
    writeMsixFromEntries(mixedArchive, mixedEntries);
    assert.throws(() => verifyMsixArchive(mixedArchive), { code: 'MSIX_LLAMA_RUNTIME_INVALID' });

    fs.mkdirSync(path.join(source, 'extract'));
    fs.copyFileSync(path.join(source, 'llama-cli.exe'), path.join(source, 'extract', 'llama-cli.exe'));
    assert.throws(
      () => stageStoreRuntimes({ stagingRoot: fs.mkdtempSync(path.join(root, 'stage-')), llamaCppSourceDir: source, parakeetSourceDir: parakeet }),
      { code: 'MSIX_LLAMA_RUNTIME_INVALID' },
    );
    fs.rmSync(path.join(source, 'extract'), { recursive: true, force: true });

    // 2. Non-lowercase binary name fails closed in archive
    const wrongCaseEntries = new Map(entries);
    const cudaDllBytes = wrongCaseEntries.get('app/resources/runtimes/llama-cpp/ggml-cuda.dll');
    wrongCaseEntries.delete('app/resources/runtimes/llama-cpp/ggml-cuda.dll');
    wrongCaseEntries.set('app/resources/runtimes/llama-cpp/GGML-CUDA.DLL', cudaDllBytes);
    const wrongCaseArchive = path.join(root, 'wrong-case.msix');
    writeMsixFromEntries(wrongCaseArchive, wrongCaseEntries);
    assert.throws(() => verifyMsixArchive(wrongCaseArchive), { code: 'MSIX_LLAMA_RUNTIME_INVALID' });

    // 3. Corrupt / non-AMD64 sibling DLL fails closed at staging and unpacked verification
    fs.writeFileSync(path.join(source, 'ggml-base.dll'), writeMinimalPeExecutable(null, Buffer.from('x86'), 0x014c));
    assert.throws(
      () => stageStoreRuntimes({ stagingRoot: fs.mkdtempSync(path.join(root, 'stage-')), llamaCppSourceDir: source, parakeetSourceDir: parakeet }),
      { code: 'MSIX_LLAMA_RUNTIME_INVALID' },
    );
    fs.rmSync(path.join(source, 'ggml-base.dll'));
    fs.writeFileSync(path.join(runtime, 'ggml-base.dll'), Buffer.alloc(0));
    assert.throws(() => verifyUnpackedStoreDir(unpacked), { code: 'MSIX_LLAMA_RUNTIME_INVALID' });
    fs.rmSync(path.join(runtime, 'ggml-base.dll'));

    // 4. PE parser rejects high-bit corrupted magic/name, unbacked PointerToRawData=0, and non-RVA delay imports
    const highBitMagic = makeStoreLlamaPe();
    highBitMagic[0] |= 0x80; // 'M' | 0x80
    assert.equal(readStoreLlamaCudaMajorBuffer(highBitMagic), null);

    const highBitName = makeStoreLlamaPe({ imports: ['cublas64_12.dll'] });
    const nameIdx = highBitName.indexOf(Buffer.from('cublas64_12.dll', 'latin1'));
    assert.ok(nameIdx > 0);
    highBitName[nameIdx] |= 0x80;
    assert.equal(readStoreLlamaCudaMajorBuffer(highBitName), null);

    const zeroRawPtr = makeStoreLlamaPe();
    zeroRawPtr.writeUInt32LE(0, 0x98 + 0xf0 + 20); // PointerToRawData = 0
    assert.equal(readStoreLlamaCudaMajorBuffer(zeroRawPtr), null);

    const nonRvaDelay = makeStoreLlamaPe({ imports: [], delays: ['cudart64_13.dll'] });
    const delayRva = nonRvaDelay.readUInt32LE(0x98 + 112 + 13 * 8);
    const delayFileOff = 0x200 + (delayRva - 0x1000);
    nonRvaDelay.writeUInt32LE(0, delayFileOff); // grAttrs = 0 (VA, not RVA)
    assert.equal(readStoreLlamaCudaMajorBuffer(nonRvaDelay), null);

    // 5. Multi-section PE with non-zero VirtualSize parses cleanly
    const multi = Buffer.alloc(0x600);
    multi.write('MZ', 0, 'latin1');
    multi.writeUInt32LE(0x80, 0x3c);
    multi.write('PE\0\0', 0x80, 'latin1');
    multi.writeUInt16LE(0x8664, 0x84);
    multi.writeUInt16LE(2, 0x86); // 2 sections
    multi.writeUInt16LE(0xf0, 0x94);
    multi.writeUInt16LE(0x20b, 0x98);
    multi.writeUInt32LE(16, 0x98 + 108);
    multi.writeUInt32LE(0x2000, 0x98 + 112 + 8); // import table in section 1
    multi.writeUInt32LE(40, 0x98 + 112 + 12);
    // Section 0 (.text): unbacked / unrelated
    multi.writeUInt32LE(0x100, 0x98 + 0xf0 + 8);
    multi.writeUInt32LE(0x1000, 0x98 + 0xf0 + 12);
    multi.writeUInt32LE(0, 0x98 + 0xf0 + 16);
    multi.writeUInt32LE(0, 0x98 + 0xf0 + 20);
    // Section 1 (.rdata): import table + DLL name
    multi.writeUInt32LE(0x100, 0x98 + 0xf0 + 40 + 8); // VirtualSize
    multi.writeUInt32LE(0x2000, 0x98 + 0xf0 + 40 + 12); // VirtualAddress
    multi.writeUInt32LE(0x200, 0x98 + 0xf0 + 40 + 16); // SizeOfRawData
    multi.writeUInt32LE(0x300, 0x98 + 0xf0 + 40 + 20); // PointerToRawData
    multi.writeUInt32LE(0x2040, 0x300 + 12); // nameRva
    multi.write('cublasLt64_13.dll\0', 0x340, 'latin1');
    assert.equal(readStoreLlamaCudaMajorBuffer(multi), 13);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Store checks refuse a package without a program or with other app code', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-app-code-'));
  try {
    const entries = createCleanMsixEntries(root);
    const unpacked = path.join(root, 'win-unpacked');
    const archive = path.join(root, 'without.msix');
    for (const [file, code] of [
      ['AvaNevis.exe', 'MSIX_PROGRAM_MISSING'],
      ['resources/ffmpeg/ffmpeg.exe', 'MSIX_PROGRAM_MISSING'],
      ['resources/python/parakeet/python3.dll', 'MSIX_PROGRAM_MISSING'],
      ['resources/python/parakeet/python314._pth', 'MSIX_PROGRAM_MISSING'],
      ['resources/app.asar', 'MSIX_APP_CODE_INVALID'],
      ['resources/backend/meetings/recently_deleted.py', 'MSIX_APP_CODE_INVALID'],
    ]) {
      const refused = (error) => error.code === code && error.message.includes(file.replace(/^resources\/(?=app|backend)/, ''));
      const without = new Map(entries);
      assert.ok(without.delete(`app/${file}`), file);
      writeMsixFromEntries(archive, without);
      assert.throws(() => verifyMsixArchive(archive), refused, file);
      fs.renameSync(path.join(unpacked, file), path.join(root, 'aside'));
      assert.throws(() => verifyUnpackedStoreDir(unpacked), refused, file);
      fs.renameSync(path.join(root, 'aside'), path.join(unpacked, file));
    }
    assert.equal(verifyUnpackedStoreDir(unpacked).ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a runtime or NVIDIA file is found under every spelling that Windows writes to the same place', (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-spelling-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const cleanEntries = createCleanMsixEntries(rootDir);
  const refusal = (name) => {
    const file = path.join(rootDir, 'spelling.msix');
    const entries = new Map(cleanEntries);
    entries.set(name, entries.get('app/resources/runtimes/llama-cpp/llama-server.exe'));
    writeMsixFromEntries(file, entries);
    try {
      verifyMsixArchive(file, { runtimePins: { 'llama-cpp': new Map() } });
    } catch (error) {
      return error;
    }
    return null;
  };
  for (const name of ['Runtimes/llama-cpp/version.dll', 'runtimes/Llama-Cpp/version.dll', '%72untimes/llama-cpp/version.dll']) {
    const error = refusal(`app/resources/${name}`);
    assert.equal(error?.code, 'MSIX_RUNTIME_PIN_MISMATCH', name);
    assert.ok(error.problems.includes('not pinned: llama-cpp/version.dll'), name);
  }
  assert.equal(refusal('app/resources/%63udnn64_9.dll')?.code, 'MSIX_FORBIDDEN_NVIDIA_PAYLOAD');
});
