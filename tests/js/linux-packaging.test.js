'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');

const packageJson = require('../../package.json');
const transcriptionCatalog = require('../../src/main/transcription-engine-catalog');

// The packaged-layout checks verify runtimes/parakeet-base against the adapter
// lock. Fixtures cannot carry the real onnx-asr files, so this file (one test
// process) serves a small fixture lock for the Linux base adapter instead.
const LINUX_BASE_ADAPTER = 'parakeet-onnx-linux-cpu-v1';
const PARAKEET_FIXTURE_FILES = Object.freeze({
  'onnx_asr/__init__.py': 'from .loader import load_model\n',
  'onnx_asr-0.12.0.dist-info/METADATA': 'Name: onnx-asr\nVersion: 0.12.0\n',
});
const PARAKEET_FIXTURE_LOCK = Object.freeze({
  adapterId: LINUX_BASE_ADAPTER,
  lockDigest: 'a'.repeat(64),
  wheels: [{
    fileName: 'onnx_asr-0.12.0-py3-none-any.whl',
    extractedFiles: Object.entries(PARAKEET_FIXTURE_FILES).map(([filePath, contents]) => ({
      path: filePath,
      sizeBytes: Buffer.byteLength(contents),
      sha256: crypto.createHash('sha256').update(contents).digest('hex'),
    })),
  }],
});
const realLoadLock = transcriptionCatalog.loadLock;
transcriptionCatalog.loadLock = (adapterId) => (
  adapterId === LINUX_BASE_ADAPTER ? PARAKEET_FIXTURE_LOCK : realLoadLock(adapterId)
);

const {
  assertAppImageUsesStaticRuntime,
  assertDebControl,
  assertLinuxPackagedLayout,
  assertLinuxPackagedRuntimeIsolation,
  assertLinuxParakeetBaseRuntime,
  assertNotForbiddenPackagedPath,
  assertPacmanPkginfo,
  findLinuxArtifact,
  findLinuxResourcesRoot,
  getJustifiedDebDepends,
  getJustifiedPacmanDepends,
  parseArgs,
  parsePkginfo,
  REQUIRED_LINUX_LEGAL_FILES,
  verifyPacmanArchivePayload,
  verifyDebArchivePayload,
} = require('../../scripts/verify-linux-packaging');

const ROOT = path.join(__dirname, '..', '..');
const CI_WORKFLOW = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
const RELEASE_WORKFLOW = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build-release.yml'), 'utf8');
const PREPARE_RESOURCES_SOURCE = fs.readFileSync(path.join(ROOT, 'build', 'prepare-resources.js'), 'utf8');
const { stageLegalBundle } = require('../../build/prepare-resources');
const { writePackagedAppCode } = require('./fixtures/packaged-app-code');
const { writeSpeakrsLinuxElfFixture } = require('./speakrs-linux-elf-fixture');
const {
  STRIPPED_PYTHON_SECTIONS,
  UNSTRIPPED_PYTHON_SECTIONS,
  writeElfWithSections,
} = require('./elf-sections-fixture');

function writeFile(filePath, contents = 'ok') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function writeMinimalElf(filePath) {
  writeSpeakrsLinuxElfFixture(filePath, { kind: 'pie-executable' });
}

function writeSpeakrsIntegrityManifest(resourcesRoot) {
  const binDir = path.join(resourcesRoot, 'bin');
  const pin = (name) => {
    const contents = fs.readFileSync(path.join(binDir, name));
    return {
      sizeBytes: contents.length,
      sha256: crypto.createHash('sha256').update(contents).digest('hex'),
    };
  };
  writeFile(path.join(binDir, 'speakrs-integrity.json'), JSON.stringify({
    version: 1,
    platforms: {
      'linux-x64': {
        cli: pin('speakrs-cli'),
        validationWav: pin('speakrs-two-speaker-16k.wav'),
      },
    },
  }));
}

// Stand-in for importlib.util.source_hash in fixtures; the fake probe uses the same function.
function fixtureSourceHash(contents) {
  return crypto.createHash('sha256').update(contents).digest('hex').slice(0, 16);
}

function pycHeader(sourceHashHex, { magicHex = '2b0e0d0a', flags = 1 } = {}) {
  const flagsBuffer = Buffer.alloc(4);
  flagsBuffer.writeUInt32LE(flags);
  return Buffer.concat([Buffer.from(magicHex, 'hex'), flagsBuffer, Buffer.from(sourceHashHex, 'hex'), Buffer.from('code')]);
}

function pycPathFor(sourcePath) {
  return path.join(path.dirname(sourcePath), '__pycache__', `${path.basename(sourcePath, '.py')}.cpython-314.pyc`);
}

/** Source plus a matching unchecked-hash .pyc, as prepare-resources ships them. */
function writeShippedModule(root, relSource, contents = 'x = 1\n', headerOptions = {}) {
  const sourcePath = path.join(root, 'python', ...relSource.split('/'));
  writeFile(sourcePath, contents);
  writeFile(pycPathFor(sourcePath), pycHeader(fixtureSourceHash(contents), headerOptions));
  return sourcePath;
}

function parakeetBaseRuntimeDir(root) {
  return path.join(root, 'runtimes', 'parakeet-base', LINUX_BASE_ADAPTER, PARAKEET_FIXTURE_LOCK.lockDigest);
}

function writeParakeetBaseRuntime(root) {
  for (const [rel, contents] of Object.entries(PARAKEET_FIXTURE_FILES)) {
    writeFile(path.join(parakeetBaseRuntimeDir(root), ...rel.split('/')), contents);
  }
}

const FIXTURE_PYTHON_MODULES = Object.freeze([
  'lib/python3.14/subprocess.py',
  'lib/python3.14/json/__init__.py',
  'lib/python3.14/site-packages/numpy/__init__.py',
]);

function makeLinuxResourcesFixture(root) {
  writeFile(path.join(root, 'python', 'bin', 'python3'), '#!/bin/sh\n');
  writeElfWithSections(path.join(root, 'python', 'bin', 'python3.14'), STRIPPED_PYTHON_SECTIONS);
  writeElfWithSections(path.join(root, 'python', 'lib', 'libpython3.14.so.1.0'), STRIPPED_PYTHON_SECTIONS);
  for (const rel of FIXTURE_PYTHON_MODULES) {
    writeShippedModule(root, rel);
  }
  writeFile(path.join(root, 'ffmpeg', 'ffmpeg'), '#!/bin/sh\n');
  writePackagedAppCode(root);
  writeParakeetBaseRuntime(root);
  writeFile(path.join(path.dirname(root), 'avanevis'), 'program');
  writeFile(path.join(root, 'requirements-linux.txt'), 'pulsectl==24.12.0\n');
  writeFile(path.join(root, 'requirements-linux-build.txt'), 'pulsectl==24.12.0\n');
  writeMinimalElf(path.join(root, 'bin', 'speakrs-cli'));
  writeFile(path.join(root, 'bin', 'speakrs-two-speaker-16k.wav'), Buffer.from('RIFF-fixture'));
  writeSpeakrsIntegrityManifest(root);
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(path.dirname(root), 'avanevis'), 0o755);
    fs.chmodSync(path.join(root, 'python', 'bin', 'python3'), 0o755);
    fs.chmodSync(path.join(root, 'ffmpeg', 'ffmpeg'), 0o755);
    fs.chmodSync(path.join(root, 'bin', 'speakrs-cli'), 0o755);
  }
  return root;
}

test('electron-builder stays on 26.x and opts into the static FUSE-less AppImage toolset', () => {
  assert.match(packageJson.devDependencies['electron-builder'], /^\^26\./);
  assert.equal(packageJson.build.toolsets.appimage, '1.0.2');
  assert.notEqual(packageJson.build.toolsets.appimage, '0.0.0');
  assert.equal(packageJson.build.toolsets.appimage === '1.0.3', false);
});

test('Electron packages the Parakeet adapter lock files used by the runtime catalog', () => {
  assert.ok(packageJson.build.files.includes('build/parakeet/*.lock.json'));
});

test('Linux package targets are x86_64 AppImage, pacman, and one experimental deb', () => {
  const linuxTargets = packageJson.build.linux.target;
  assert.ok(Array.isArray(linuxTargets));
  assert.deepEqual(
    linuxTargets.map((target) => [target.target, target.arch]),
    [
      ['AppImage', ['x64']],
      ['pacman', ['x64']],
      ['deb', ['x64']],
    ],
  );
  assert.equal(packageJson.build.artifactName, '${productName}-Setup-${version}.${ext}');
  assert.equal(
    packageJson.build.pacman.artifactName,
    '${productName}-Setup-${version}.pkg.tar.zst',
  );
  assert.equal(packageJson.build.deb.artifactName, '${productName}-Setup-${version}.deb');
  assert.equal(packageJson.build.linux.target.some((target) => target.target === 'rpm'), false);
  assert.equal(packageJson.build.linux.executableName, 'avanevis');
  assert.equal(packageJson.desktopName, 'avanevis');
  assert.equal(packageJson.build.linux.syncDesktopName, true);
});

test('deb depends are explicit and omit appindicator, ffmpeg, and deferred AI runtimes', () => {
  const depends = getJustifiedDebDepends(packageJson);
  assert.deepEqual(depends, [
    // Ubuntu 24.04 and newer have no package called libasound2, and apt then takes
    // liboss4-salsa-asound2, which lacks functions the app needs to start. The version
    // keeps that stand-in out, because it provides the name without a version.
    'libasound2t64 | libasound2 (>= 1.0.17)',
    'libatspi2.0-0',
    'libgtk-3-0',
    'libnotify4',
    'libnss3',
    'libpulse0',
    'libsecret-1-0',
    'libuuid1',
    'libxss1',
    'libxtst6',
    'xdg-utils',
  ]);
  assert.deepEqual(packageJson.build.deb.recommends, []);
  assert.equal(depends.some((name) => /appindicator|ffmpeg|onnx|cuda|speakrs|llama/i.test(name)), false);
});

test('pacman depends are an explicit justified list and omit libappindicator and ffmpeg', () => {
  const depends = getJustifiedPacmanDepends(packageJson);
  assert.deepEqual(depends, [
    'alsa-lib',
    'at-spi2-core',
    'dbus',
    'gtk3',
    'libnotify',
    'libpulse',
    'libsecret',
    'libxss',
    'libxtst',
    'nss',
    'xdg-utils',
  ]);
  assert.equal(depends.some((name) => /appindicator/i.test(name)), false);
  assert.equal(depends.includes('ffmpeg'), false);
  assert.equal(depends.includes('c-ares'), false);
});

test('Linux extraResources keep runtime/legal/bin assets; linux-specific extras stay requirements-only without setup-time ORT or llama', () => {
  const globalResources = packageJson.build.extraResources;
  assert.ok(globalResources.some((entry) => entry.from === 'build/resources/python' && entry.to === 'python'));
  assert.ok(globalResources.some((entry) => entry.from === 'build/resources/ffmpeg' && entry.to === 'ffmpeg'));
  assert.ok(globalResources.some((entry) => entry.from === 'backend' && entry.to === 'backend'));
  assert.ok(globalResources.some((entry) => entry.from === 'build/resources/legal' && entry.to === 'legal'));
  assert.ok(globalResources.some((entry) => entry.from === 'build/resources/bin' && entry.to === 'bin'));

  const linuxResources = packageJson.build.linux.extraResources || [];
  assert.ok(linuxResources.some((entry) => entry.from === 'requirements-linux.txt' && entry.to === 'requirements-linux.txt'));
  assert.ok(linuxResources.some((entry) => entry.from === 'requirements-linux-build.txt' && entry.to === 'requirements-linux-build.txt'));
  assert.equal(
    linuxResources.some((entry) => /speakrs|onnxruntime|llama/i.test(JSON.stringify(entry))),
    false,
  );
});

test('Linux npm scripts build on Linux hosts and verify packaged layout', () => {
  assert.match(packageJson.scripts['build:linux'], /electron-builder build --linux/);
  assert.match(packageJson.scripts['build:linux:dir'], /--linux dir/);
  assert.equal(packageJson.scripts['verify:linux:packaged'], 'node scripts/verify-linux-packaging.js');
});

test('assertLinuxPackagedLayout requires bundled Python, ffmpeg, backend, and legal notices', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-layout-'));
  try {
    assert.throws(() => assertLinuxPackagedLayout(path.join(tempDir, 'missing')), /resources root is missing/);
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    const layout = assertLinuxPackagedLayout(resourcesRoot);
    assert.equal(layout.pythonPath, path.join(resourcesRoot, 'python', 'bin', 'python3'));
    assert.equal(layout.ffmpegPath, path.join(resourcesRoot, 'ffmpeg', 'ffmpeg'));
    assert.equal(layout.noticesPath, path.join(resourcesRoot, 'legal', 'THIRD_PARTY_NOTICES.md'));

    fs.rmSync(layout.noticesPath);
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /Missing packaged legal notices/);
    writeFile(layout.noticesPath, 'notices\n');

    for (const name of REQUIRED_LINUX_LEGAL_FILES) {
      const legalPath = path.join(resourcesRoot, 'legal', name);
      const previous = fs.readFileSync(legalPath);
      fs.rmSync(legalPath);
      assert.throws(
        () => assertLinuxPackagedLayout(resourcesRoot),
        /Missing packaged legal notices/,
        name,
      );
      fs.writeFileSync(legalPath, previous);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('assertLinuxPackagedLayout requires Speakrs CLI and rejects deferred add-on binaries', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-forbidden-'));
  try {
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot));

    fs.rmSync(path.join(resourcesRoot, 'bin', 'speakrs-cli'));
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /Speakrs cli is missing/);
    writeMinimalElf(path.join(resourcesRoot, 'bin', 'speakrs-cli'));
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(resourcesRoot, 'bin', 'speakrs-cli'), 0o755);
    }

    writeFile(path.join(resourcesRoot, 'bin', 'speakrs-cli'), 'not-an-elf');
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(resourcesRoot, 'bin', 'speakrs-cli'), 0o755);
    }
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /Speakrs cli is malformed/);
    writeMinimalElf(path.join(resourcesRoot, 'bin', 'speakrs-cli'));
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(resourcesRoot, 'bin', 'speakrs-cli'), 0o755);
    }

    writeFile(path.join(resourcesRoot, 'bin', 'llama-cli'), 'elf');
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /deferred add-on/);
    fs.rmSync(path.join(resourcesRoot, 'bin', 'llama-cli'));
    writeFile(path.join(resourcesRoot, 'python', 'lib', 'onnxruntime-linux-x64-gpu_cuda12.so'), 'so');
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /deferred add-on/);
    fs.rmSync(path.join(resourcesRoot, 'python', 'lib', 'onnxruntime-linux-x64-gpu_cuda12.so'));

    writeFile(path.join(resourcesRoot, 'python', 'lib', 'python3.14', 'site-packages', 'pip', '__init__.py'), 'pip');
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /must not bundle pip/);
    fs.rmSync(path.join(resourcesRoot, 'python', 'lib', 'python3.14', 'site-packages', 'pip'), { recursive: true, force: true });

    writeFile(path.join(resourcesRoot, 'python', 'bin', 'pip3'), '#!/bin/sh\n');
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /must not bundle pip/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('assertLinuxPackagedLayout enforces Linux Python build-time trims', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-trims-'));
  try {
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    const pythonDir = path.join(resourcesRoot, 'python');
    const sitePackages = path.join(pythonDir, 'lib', 'python3.14', 'site-packages');
    assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot));

    const stdlib = path.join(pythonDir, 'lib', 'python3.14');
    // [file to reintroduce, path to remove afterwards, expected failure]
    const reintroduced = [
      [path.join(resourcesRoot, 'backend', 'audio', '__pycache__', 'x.pyc'), path.join(resourcesRoot, 'backend', 'audio', '__pycache__'), /backend __pycache__ bytecode must not ship: backend\/audio\/__pycache__/],
      [path.join(sitePackages, 'setuptools', '__pycache__', '__init__.cpython-314.pyc'), path.join(sitePackages, 'setuptools'), /setuptools .* still present/],
      [path.join(sitePackages, 'numpy', '_core', 'tests', 'test_api.py'), path.join(sitePackages, 'numpy', '_core'), /test suites \(tests\/\) still present/],
      [path.join(sitePackages, 'setuptools', '__init__.py'), path.join(sitePackages, 'setuptools'), /setuptools .* still present/],
      [path.join(sitePackages, 'distutils-precedence.pth'), path.join(sitePackages, 'distutils-precedence.pth'), /setuptools .* still present/],
      [path.join(stdlib, 'tkinter', '__init__.py'), path.join(stdlib, 'tkinter'), /stdlib Tk GUI.* still present/],
      [path.join(stdlib, 'idlelib', 'idle.py'), path.join(stdlib, 'idlelib'), /stdlib Tk GUI.* still present/],
      [path.join(pythonDir, 'lib', 'libtcl9tk9.0.so'), path.join(pythonDir, 'lib', 'libtcl9tk9.0.so'), /Tcl\/Tk .* still present/],
      [path.join(pythonDir, 'include', 'python3.14', 'Python.h'), path.join(pythonDir, 'include'), /C headers still present/],
      [path.join(pythonDir, 'share', 'terminfo', 'x', 'xterm'), path.join(pythonDir, 'share'), /terminfo .* still present/],
    ];
    for (const [filePath, cleanupPath, expected] of reintroduced) {
      writeFile(filePath, 'x');
      assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), expected, filePath);
      fs.rmSync(cleanupPath, { recursive: true, force: true });
      assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot), filePath);
    }

    // Shipped stdlib/site-packages bytecode is required, not forbidden (L-2b coverage).
    writeShippedModule(resourcesRoot, 'lib/python3.14/site-packages/onnxruntime/capi/_ld_preload.py');
    assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot));
    const requiredPycs = [
      [path.join(stdlib, '__pycache__', 'subprocess.cpython-314.pyc'), /shipped source has no bytecode: lib\/python3\.14\/subprocess\.py/],
      [path.join(sitePackages, 'numpy', '__pycache__', '__init__.cpython-314.pyc'), /shipped source has no bytecode: lib\/python3\.14\/site-packages\/numpy\/__init__\.py/],
    ];
    for (const [pycPath, expected] of requiredPycs) {
      const saved = fs.readFileSync(pycPath);
      fs.rmSync(pycPath);
      assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), expected);
      writeFile(pycPath, saved);
    }
    assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot));

    // Every shipped .pyc must be optimization-0, CPython 3.14, unchecked-hash, beside its source.
    const subprocessPyc = path.join(stdlib, '__pycache__', 'subprocess.cpython-314.pyc');
    const goodPyc = fs.readFileSync(subprocessPyc);
    const badHeaders = [
      [pycHeader('0000000000000000', { flags: 0 }), /not unchecked-hash \(flags 0\): lib\/python3\.14\/__pycache__\/subprocess/],
      [pycHeader('0000000000000000', { flags: 3 }), /not unchecked-hash \(flags 3\)/],
      [pycHeader('0000000000000000', { magicHex: 'cb0d0d0a' }), /magic cb0d0d0a is not CPython 3\.14/],
      [Buffer.from('pyc'), /truncated bytecode header/],
    ];
    for (const [contents, expected] of badHeaders) {
      fs.writeFileSync(subprocessPyc, contents);
      assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), expected);
    }
    fs.writeFileSync(subprocessPyc, goodPyc);
    const strayBytecode = [
      [path.join(stdlib, '__pycache__', 'gone.cpython-314.pyc'), /orphan bytecode without source: lib\/python3\.14\/__pycache__\/gone/],
      [path.join(stdlib, '__pycache__', 'subprocess.cpython-314.opt-1.pyc'), /unexpected __pycache__ entry .*subprocess\.cpython-314\.opt-1\.pyc/],
      [path.join(stdlib, '__pycache__', 'subprocess.cpython-312.pyc'), /unexpected __pycache__ entry .*subprocess\.cpython-312\.pyc/],
      [path.join(stdlib, 'sourceless.pyc'), /sourceless bytecode outside __pycache__: lib\/python3\.14\/sourceless\.pyc/],
      [path.join(pythonDir, 'bin', '__pycache__', 'tool.cpython-314.pyc'), /orphan bytecode without source: bin\/__pycache__\/tool/],
    ];
    for (const [stray, expected] of strayBytecode) {
      writeFile(stray, goodPyc);
      assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), expected, stray);
      fs.rmSync(stray);
    }
    fs.rmSync(path.join(pythonDir, 'bin', '__pycache__'), { recursive: true });
    assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot));

    const libpython = path.join(pythonDir, 'lib', 'libpython3.14.so.1.0');
    writeElfWithSections(libpython, UNSTRIPPED_PYTHON_SECTIONS);
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /libpython3\.14\.so\.1\.0 still carries debug sections/);
    writeElfWithSections(libpython, ['.dynsym', '.text']);
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /missing required \.symtab section/);
    writeElfWithSections(libpython, STRIPPED_PYTHON_SECTIONS);
    fs.rmSync(path.join(pythonDir, 'bin', 'python3.14'));
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /missing bin\/python3\.14/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// Mirrors the real probe: executable lines, then the magic and per-source hashes
// for the sources the verifier sent on stdin (read from disk, so edits show up).
function fakePythonProbeStdout(resourcesRoot, options, { magic = '2b0e0d0a', hashFor = fixtureSourceHash } = {}) {
  if (!options.input) return '125 backend modules load\n'; // The probe that loads the backend.
  const request = JSON.parse(options.input);
  const hashes = {};
  for (const rel of request.sources) {
    hashes[rel] = hashFor(fs.readFileSync(path.join(request.root, ...rel.split('/'))));
  }
  const python = path.join(resourcesRoot, 'python', 'bin', 'python3');
  return `${python}\n${python}\n${JSON.stringify({ magic, hashes })}\n`;
}

test('packaged isolation probe re-hashes every shipped .pyc source with the packaged interpreter', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-probe-hash-'));
  try {
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    const pythonRoot = path.join(resourcesRoot, 'python');
    const calls = [];
    const probe = (probeOptions = {}) => (command, args, options) => {
      calls.push({ command, args, options });
      if (command.endsWith('ffmpeg')) {
        return { status: 0, stdout: 'ffmpeg version n8\n', stderr: '' };
      }
      return { status: 0, stdout: fakePythonProbeStdout(resourcesRoot, options, probeOptions), stderr: '' };
    };
    assertLinuxPackagedRuntimeIsolation(resourcesRoot, { spawnSyncFn: probe() });
    const pythonCall = calls.find((call) => call.command.endsWith('python3'));
    assert.deepEqual(JSON.parse(pythonCall.options.input), {
      root: pythonRoot,
      sources: [...FIXTURE_PYTHON_MODULES].sort((a, b) => {
        const pa = pycPathFor(a);
        const pb = pycPathFor(b);
        return pa < pb ? -1 : pa > pb ? 1 : 0;
      }),
    });
    assert.match(pythonCall.args[1], /importlib\.util\.source_hash/);
    assert.match(pythonCall.args[1], /MAGIC_NUMBER/);

    // A source edited after compilation no longer matches its unchecked-hash .pyc.
    fs.writeFileSync(path.join(pythonRoot, 'lib', 'python3.14', 'json', '__init__.py'), 'x = 2\n');
    assert.throws(
      () => assertLinuxPackagedRuntimeIsolation(resourcesRoot, { spawnSyncFn: probe() }),
      /does not match its source \(1\): bytecode does not match its source .*lib\/python3\.14\/json\/__pycache__\/__init__\.cpython-314\.pyc/,
    );
    writeShippedModule(resourcesRoot, 'lib/python3.14/json/__init__.py');
    assert.doesNotThrow(() => assertLinuxPackagedRuntimeIsolation(resourcesRoot, { spawnSyncFn: probe() }));

    assert.throws(
      () => assertLinuxPackagedRuntimeIsolation(resourcesRoot, { spawnSyncFn: probe({ magic: 'cb0d0d0a' }) }),
      /bytecode magic is not 2b0e0d0a: cb0d0d0a/,
    );
    assert.throws(
      () => assertLinuxPackagedRuntimeIsolation(resourcesRoot, {
        spawnSyncFn: probe({ hashFor: () => 'ffffffffffffffff' }),
      }),
      /does not match its source \(3\)/,
    );
    const silentProbe = (command, args, options) => (command.endsWith('ffmpeg')
      ? probe()(command, args, options)
      : { status: 0, stdout: `${path.join(pythonRoot, 'bin', 'python3')}\n`, stderr: '' });
    assert.throws(
      () => assertLinuxPackagedRuntimeIsolation(resourcesRoot, { spawnSyncFn: silentProbe }),
      /did not report source hashes/,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('packaged isolation probe disables bytecode writes and rejects bytecode it adds or rewrites', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-probe-bytecode-'));
  try {
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    const calls = [];
    const okProbe = (command, args, options) => {
      calls.push({ command, args, options });
      if (command.endsWith('ffmpeg')) {
        return { status: 0, stdout: 'ffmpeg version n8\n', stderr: '' };
      }
      return { status: 0, stdout: fakePythonProbeStdout(resourcesRoot, options), stderr: '' };
    };
    assertLinuxPackagedRuntimeIsolation(resourcesRoot, { spawnSyncFn: okProbe });
    const pythonCall = calls.find((call) => call.command.endsWith('python3'));
    assert.equal(pythonCall.options.env.PYTHONDONTWRITEBYTECODE, '1');
    assert.match(pythonCall.args[1], /PYTHONDONTWRITEBYTECODE/);

    const writingProbe = (command, args, options) => {
      if (!command.endsWith('ffmpeg')) {
        writeFile(path.join(resourcesRoot, 'backend', 'audio', '__pycache__', 'linux_recorder.cpython-314.pyc'), 'pyc');
      }
      return okProbe(command, args, options);
    };
    assert.throws(
      () => assertLinuxPackagedRuntimeIsolation(resourcesRoot, { spawnSyncFn: writingProbe }),
      /wrote bytecode into the package: backend\/audio\/__pycache__\/linux_recorder\.cpython-314\.pyc/,
    );
    fs.rmSync(path.join(resourcesRoot, 'backend', 'audio', '__pycache__'), { recursive: true });

    // Shipped stdlib bytecode is fine, but the probe must not add or rewrite any.
    const shippedPyc = path.join(resourcesRoot, 'python', 'lib', 'python3.14', '__pycache__', 'subprocess.cpython-314.pyc');
    assert.doesNotThrow(() => assertLinuxPackagedRuntimeIsolation(resourcesRoot, { spawnSyncFn: okProbe }));
    const addingProbe = (command, args, options) => {
      if (!command.endsWith('ffmpeg')) {
        writeFile(path.join(resourcesRoot, 'python', 'lib', 'python3.14', '__pycache__', 'json_new.cpython-314.pyc'), 'pyc');
      }
      return okProbe(command, args, options);
    };
    assert.throws(
      () => assertLinuxPackagedRuntimeIsolation(resourcesRoot, { spawnSyncFn: addingProbe }),
      /wrote bytecode into the package: python\/lib\/python3\.14\/__pycache__\/json_new\.cpython-314\.pyc/,
    );
    fs.rmSync(path.join(resourcesRoot, 'python', 'lib', 'python3.14', '__pycache__', 'json_new.cpython-314.pyc'));
    const rewritingProbe = (command, args, options) => {
      if (!command.endsWith('ffmpeg')) {
        fs.writeFileSync(shippedPyc, 'recompiled-pyc');
      }
      return okProbe(command, args, options);
    };
    assert.throws(
      () => assertLinuxPackagedRuntimeIsolation(resourcesRoot, { spawnSyncFn: rewritingProbe }),
      /wrote bytecode into the package: python\/lib\/python3\.14\/__pycache__\/subprocess\.cpython-314\.pyc/,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('assertLinuxPackagedLayout rejects duplicate Speakrs fixtures and stale platform binaries', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-speakrs-dup-'));
  try {
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    writeFile(path.join(resourcesRoot, 'backend', 'diarization', 'fixtures', 'speakrs-two-speaker-16k.wav'), 'dup');
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /exactly one speakrs-two-speaker-16k\.wav/);
    fs.rmSync(path.join(resourcesRoot, 'backend', 'diarization', 'fixtures', 'speakrs-two-speaker-16k.wav'));

    writeFile(path.join(resourcesRoot, 'opt', 'extra', 'speakrs-two-speaker-16k.wav'), 'dup');
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /exactly one speakrs-two-speaker-16k\.wav/);
    fs.rmSync(path.join(resourcesRoot, 'opt', 'extra', 'speakrs-two-speaker-16k.wav'));

    writeFile(path.join(resourcesRoot, 'bin', 'speakrs-cli.exe'), 'pe');
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /stale Windows Speakrs binary|deferred add-on/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('assertNotForbiddenPackagedPath allows CPU onnxruntime site-packages and rejects Speakrs CUDA ORT', () => {
  assert.doesNotThrow(() => assertNotForbiddenPackagedPath('python/lib/python3.14/site-packages/onnxruntime/capi/onnxruntime_pybind11_state.so'));
  assert.doesNotThrow(() => assertNotForbiddenPackagedPath('bin/speakrs-cli'));
  assert.throws(
    () => assertNotForbiddenPackagedPath('python/onnxruntime-linux-x64-gpu_cuda12-1.27.1.tgz'),
    /deferred add-on/,
  );
  assert.throws(
    () => assertNotForbiddenPackagedPath('python/onnxruntime-win-x64-gpu_cuda12-1.27.1.zip'),
    /deferred add-on/,
  );
  assert.throws(
    () => assertNotForbiddenPackagedPath('python/nvidia_cufft_cu12-11.4.1.4-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl'),
    /deferred add-on/,
  );
  // H-5: the CUDA 13 Parakeet wheels drop the -cu12 suffix and must stay setup-time only.
  for (const wheel of [
    'python/nvidia_cublas-13.10.0.20-py3-none-manylinux_2_27_x86_64.whl',
    'python/nvidia_cuda_runtime-13.5.37-py3-none-manylinux_2_27_x86_64.whl',
    'python/nvidia_nvjitlink-13.5.37-py3-none-manylinux_2_27_x86_64.whl',
    'python/nvidia_cudnn_cu13-9.28.1.4-py3-none-manylinux_2_27_x86_64.whl',
  ]) {
    assert.throws(() => assertNotForbiddenPackagedPath(wheel), /deferred add-on/);
  }
  assert.throws(() => assertNotForbiddenPackagedPath('bin/audiocapture-helper'), /deferred add-on/);
});

test('the licence texts pass the check of a Linux package, and nothing else of llama.cpp does', (t) => {
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-legal-'));
  t.after(() => fs.rmSync(staged, { recursive: true, force: true }));
  stageLegalBundle(staged);
  const names = fs.readdirSync(staged, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(staged, path.join(entry.parentPath, entry.name)).replace(/\\/g, '/'));
  assert.ok(names.includes('llama.cpp-LICENSE.txt') && names.includes('THIRD_PARTY_NOTICES.md'), names.join());
  for (const name of names) assert.doesNotThrow(() => assertNotForbiddenPackagedPath(`legal/${name}`));
  for (const rel of [
    'llama.cpp-LICENSE.txt', 'bin/llama.cpp-LICENSE.txt', 'x/legal/llama.cpp-LICENSE.txt', 'legal/llama.cpp-LICENSE.txt/llama-server',
    'legal/llama.cpp-LICENSE.txt.zip', 'legal/llama.cpp-license.txt', 'legal/llama.cpp/LICENSE.txt', 'legal/llama.cpp', 'legal/llama.cpp.tar.gz',
    'legal/llama-cli', 'runtimes/llama.cpp/llama-server',
  ]) {
    assert.throws(() => assertNotForbiddenPackagedPath(rel), /deferred add-on/, rel);
  }
});

test('assertAppImageUsesStaticRuntime rejects malformed ELF and runtimes that still require libfuse.so.2', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-appimage-runtime-'));
  try {
    const fuse2 = path.join(tempDir, 'fuse2.AppImage');
    const payload = Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
      Buffer.from('padding'),
      Buffer.from('dlopen(): error loading libfuse.so.2\nAppImages require FUSE to run.\n'),
    ]);
    fs.writeFileSync(fuse2, payload);
    assert.throws(() => assertAppImageUsesStaticRuntime(fuse2), /legacy FUSE2/);

    const malformed = path.join(tempDir, 'malformed.AppImage');
    fs.writeFileSync(malformed, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]));
    // Windows has no file(1); the live Linux verifier still uses real `file`.
    assert.throws(() => assertAppImageUsesStaticRuntime(malformed, {
      spawnSyncFn: () => ({
        status: 0,
        stdout: 'ELF 64-bit LSB executable, ARM, dynamically linked',
        stderr: '',
      }),
    }), /valid ELF|static PIE/);

    const staticRuntime = path.join(tempDir, 'static.AppImage');
    fs.writeFileSync(staticRuntime, Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
      Buffer.from('static appimage runtime without host FUSE2'),
    ]));
    assert.equal(assertAppImageUsesStaticRuntime(staticRuntime, {
      spawnSyncFn: () => ({
        status: 0,
        stdout: 'ELF 64-bit LSB pie executable, x86-64, static-pie linked',
        stderr: '',
      }),
    }), staticRuntime);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('proveAppImageRuntimeLaunchesWithoutFuse rejects arbitrary runtime launch failures', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-appimage-launch-'));
  try {
    const appImage = path.join(tempDir, 'AvaNevis-Setup-2.7.0.AppImage');
    fs.writeFileSync(appImage, Buffer.alloc(4096));
    assert.throws(
      () => require('../../scripts/verify-linux-packaging').proveAppImageRuntimeLaunchesWithoutFuse(
        appImage,
        {
          assertStaticRuntimeFn: () => appImage,
          spawnSyncFn: () => ({ status: 127, stdout: '', stderr: 'broken runtime' }),
        },
      ),
      /runtime launch failed.*broken runtime/i,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('assertPacmanPkginfo accepts the justified depend list and rejects libappindicator or ffmpeg', () => {
  const depends = getJustifiedPacmanDepends(packageJson);
  const pkginfo = [
    'pkgname = avanevis',
    `pkgver = ${packageJson.version}`,
    'arch = x86_64',
    ...depends.map((name) => `depend = ${name}`),
    '',
  ].join('\n');
  assert.deepEqual(assertPacmanPkginfo(pkginfo, packageJson), depends);
  // electron-builder writes Arch pkgver as version-pkgrel (2.7.0-1).
  const pkginfoWithRel = pkginfo.replace(
    `pkgver = ${packageJson.version}`,
    `pkgver = ${packageJson.version}-1`,
  );
  assert.deepEqual(assertPacmanPkginfo(pkginfoWithRel, packageJson), depends);

  assert.throws(
    () => assertPacmanPkginfo(`${pkginfo}depend = libappindicator-gtk3\n`, packageJson),
    /unjustified depends/,
  );
  assert.throws(
    () => assertPacmanPkginfo(`${pkginfo}depend = ffmpeg\n`, packageJson),
    /unjustified depends/,
  );
  assert.equal(parsePkginfo(pkginfo).fields.pkgname, 'avanevis');

  assert.throws(
    () => assertPacmanPkginfo(pkginfo.replace('pkgname = avanevis', 'pkgname = wrong'), packageJson),
    /pkgname.*wrong/i,
  );
  assert.throws(
    () => assertPacmanPkginfo(pkginfo.replace(`pkgver = ${packageJson.version}`, 'pkgver = 9.9.9'), packageJson),
    /pkgver.*9\.9\.9/i,
  );
  assert.throws(
    () => assertPacmanPkginfo(pkginfo.replace(`pkgver = ${packageJson.version}`, `pkgver = ${packageJson.version}-0`), packageJson),
    /pkgver/,
  );
  assert.throws(
    () => assertPacmanPkginfo(pkginfo.replace(`pkgver = ${packageJson.version}`, 'pkgver = 9.9.9-1'), packageJson),
    /pkgver.*9\.9\.9-1/i,
  );
});

test('assertDebControl pins package identity, architecture, version, and justified dependencies', () => {
  const depends = getJustifiedDebDepends(packageJson);
  const control = [
    'Package: avanevis',
    `Version: ${packageJson.version}`,
    'Architecture: amd64',
    `Depends: ${depends.join(', ')}`,
    '',
  ].join('\n');
  assert.deepEqual(assertDebControl(control, packageJson), depends);
  assert.throws(
    () => assertDebControl(control.replace('libpulse0', 'libappindicator3-1'), packageJson),
    /unjustified|missing justified/i,
  );
  assert.throws(
    () => assertDebControl(control.replace('libasound2t64 | libasound2 (>= 1.0.17)', 'libasound2'), packageJson),
    /unjustified depends/
  );
  assert.throws(
    () => assertDebControl(control.replace('Architecture: amd64', 'Architecture: arm64'), packageJson),
    /Architecture.*amd64/i,
  );
});

test('verifyPacmanArchivePayload validates the actual archive resources and exclusions', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pacman-payload-'));
  try {
    const packageRoot = path.join(tempDir, 'package-root');
    const resourcesRoot = path.join(packageRoot, 'opt', 'AvaNevis', 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    const depends = getJustifiedPacmanDepends(packageJson);
    writeFile(path.join(packageRoot, '.PKGINFO'), [
      'pkgname = avanevis',
      `pkgver = ${packageJson.version}-1`,
      'arch = x86_64',
      ...depends.map((name) => `depend = ${name}`),
      '',
    ].join('\n'));
    const archive = path.join(tempDir, 'AvaNevis-Setup-2.7.0.pkg.tar.zst');
    const create = spawnSync('tar', ['-cf', archive, '-C', packageRoot, '.'], { encoding: 'utf8' });
    assert.equal(create.status, 0, create.stderr);

    assert.doesNotThrow(() => verifyPacmanArchivePayload(archive, packageJson));

    fs.rmSync(path.join(resourcesRoot, 'ffmpeg', 'ffmpeg'));
    const brokenArchive = path.join(tempDir, 'AvaNevis-Setup-2.7.0-broken.pkg.tar.zst');
    const createBroken = spawnSync('tar', ['-cf', brokenArchive, '-C', packageRoot, '.'], { encoding: 'utf8' });
    assert.equal(createBroken.status, 0, createBroken.stderr);
    assert.throws(() => verifyPacmanArchivePayload(brokenArchive, packageJson), /Missing bundled ffmpeg/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function commandAvailable(name) {
  const result = spawnSync(name, ['--version'], { encoding: 'utf8' });
  return !result.error && result.status === 0;
}

function spawnWithoutDpkgDeb(command, args, options) {
  if (command === 'dpkg-deb') {
    const error = new Error('spawnSync dpkg-deb ENOENT');
    error.code = 'ENOENT';
    return {
      error,
      status: null,
      stdout: Buffer.isBuffer(options && options.encoding === 'buffer' ? Buffer.alloc(0) : ''),
      stderr: '',
    };
  }
  return spawnSync(command, args, options);
}

test('verifyDebArchivePayload verifies a .deb via ar+tar when dpkg-deb is missing', (t) => {
  if (!commandAvailable('ar')) {
    t.skip('ar (binutils) is required to synthesize a .deb');
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-deb-payload-'));
  try {
    const controlDir = path.join(tempDir, 'control');
    const dataDir = path.join(tempDir, 'data');
    const resourcesRoot = path.join(dataDir, 'opt', 'AvaNevis', 'resources');
    fs.mkdirSync(controlDir, { recursive: true });
    makeLinuxResourcesFixture(resourcesRoot);

    const depends = getJustifiedDebDepends(packageJson);
    fs.writeFileSync(path.join(controlDir, 'control'), [
      'Package: avanevis',
      `Version: ${packageJson.version}`,
      'Architecture: amd64',
      `Depends: ${depends.join(', ')}`,
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(tempDir, 'debian-binary'), '2.0\n');

    const controlTar = path.join(tempDir, 'control.tar.xz');
    const dataTar = path.join(tempDir, 'data.tar.xz');
    const createControl = spawnSync('tar', ['-cJf', controlTar, '-C', controlDir, 'control'], { encoding: 'utf8' });
    const createData = spawnSync('tar', ['-cJf', dataTar, '-C', dataDir, '.'], { encoding: 'utf8' });
    if (createControl.status !== 0 || createData.status !== 0) {
      t.skip(`tar -cJf unavailable: ${createControl.stderr || createData.stderr || 'xz missing'}`);
      return;
    }

    const archive = path.join(tempDir, 'AvaNevis-Setup-2.8.0.deb');
    const createDeb = spawnSync(
      'ar',
      ['r', archive, 'debian-binary', 'control.tar.xz', 'data.tar.xz'],
      { cwd: tempDir, encoding: 'utf8' },
    );
    assert.equal(createDeb.status, 0, createDeb.stderr);

    assert.doesNotThrow(() => verifyDebArchivePayload(archive, packageJson, {
      spawnSyncFn: spawnWithoutDpkgDeb,
    }));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('findLinuxResourcesRoot locates python-build-standalone under unpacked and /opt layouts', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-root-'));
  try {
    const unpacked = path.join(tempDir, 'linux-unpacked');
    makeLinuxResourcesFixture(path.join(unpacked, 'resources'));
    assert.equal(findLinuxResourcesRoot(unpacked), path.join(unpacked, 'resources'));

    const optRoot = path.join(tempDir, 'pkg');
    makeLinuxResourcesFixture(path.join(optRoot, 'opt', 'AvaNevis', 'resources'));
    assert.equal(
      findLinuxResourcesRoot(optRoot),
      path.join(optRoot, 'opt', 'AvaNevis', 'resources'),
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('findLinuxArtifact selects the current package version when old installers remain', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-artifact-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'source.tar.gz'), 'nope');
    fs.writeFileSync(path.join(tempDir, 'AvaNevis-2.7.0.AppImage'), 'nope');
    fs.writeFileSync(path.join(tempDir, 'AvaNevis-Setup-2.7.0.AppImage'), 'stale');
    const expected = path.join(tempDir, `AvaNevis-Setup-${packageJson.version}.AppImage`);
    fs.writeFileSync(expected, 'ok');
    assert.equal(
      findLinuxArtifact(tempDir, '.AppImage'),
      expected,
    );
    assert.equal(findLinuxArtifact(tempDir, '.pkg.tar.zst'), null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('prepare-resources builds Speakrs on Linux and still creates a bin directory for extraResources', () => {
  assert.match(PREPARE_RESOURCES_SOURCE, /isSpeakrsPackagingSupported/);
  assert.match(PREPARE_RESOURCES_SOURCE, /x86_64-unknown-linux-gnu/);
  assert.doesNotMatch(PREPARE_RESOURCES_SOURCE, /load-dynamic|ORT_COMPILE_PINS/);
  assert.match(PREPARE_RESOURCES_SOURCE, /isLinuxX64ElfExecutableFileOutput/);
  assert.doesNotMatch(PREPARE_RESOURCES_SOURCE, /Skipping speakrs-cli packaging on this platform/);
  assert.match(PREPARE_RESOURCES_SOURCE, /ensureLinuxEmptyBinDirectory|IS_LINUX && !fs.existsSync\(BIN_DIR\)/);
});

test('Ubuntu CI job builds Linux packages with SHA-pinned actions', () => {
  assert.match(CI_WORKFLOW, /runs-on:\s*ubuntu-latest/);
  assert.match(CI_WORKFLOW, /npm run test:all/);
  assert.match(CI_WORKFLOW, /build:linux|electron-builder build --linux/);
  assert.match(CI_WORKFLOW, /verify-linux-packaging\.js/);
  assert.match(CI_WORKFLOW, /x86_64-unknown-linux-gnu/);
  assert.match(CI_WORKFLOW, /Speakrs CPU-mode inference smoke \(non-GPU structural check\)/);
  assert.match(CI_WORKFLOW, /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1/);
  assert.match(CI_WORKFLOW, /actions\/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce/);
  assert.match(CI_WORKFLOW, /actions\/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0/);
  for (const workflow of [CI_WORKFLOW, RELEASE_WORKFLOW]) {
    for (const [, action] of workflow.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)) {
      assert.match(action, /^[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40}$/, `${action} must be pinned to a full commit SHA`);
    }
  }
  assert.doesNotMatch(CI_WORKFLOW, /libfuse2|fuse2/);
});

test('release workflow builds and publishes all three Linux Core Beta payload artifacts after Gate B', () => {
  assert.match(RELEASE_WORKFLOW, /os: Linux\s+runner: ubuntu-24\.04/);
  assert.match(CI_WORKFLOW, /test-packaging-linux:[\s\S]*?runs-on: ubuntu-24\.04/);
  assert.match(RELEASE_WORKFLOW, /stage-release-legal:[\s\S]*?run: node scripts\/stage-release-legal-assets\.js/);
  assert.match(RELEASE_WORKFLOW, /publish-release:[\s\S]*?needs:[\s\S]*?- stage-release-legal/);
  assert.match(RELEASE_WORKFLOW, /build:linux/);
  assert.match(RELEASE_WORKFLOW, /AvaNevis-Setup-\*\.AppImage/);
  assert.match(RELEASE_WORKFLOW, /AvaNevis-Setup-\*\.pkg\.tar\.zst/);
  assert.match(RELEASE_WORKFLOW, /AvaNevis-Setup-\*\.deb/);
  assert.match(RELEASE_WORKFLOW, /verify-linux-packaging\.js/);
  assert.match(RELEASE_WORKFLOW, /os: Windows/);
  assert.match(RELEASE_WORKFLOW, /os: macOS/);
});

test('Ubuntu CI builds and verifies the experimental deb beside AppImage and pacman', () => {
  assert.match(CI_WORKFLOW, /--linux dir AppImage pacman deb --x64/);
  assert.match(CI_WORKFLOW, /verify-linux-packaging\.js --unpacked --appimage --pacman --deb/);
});

test('H-3: Linux package layout rejects every retired Whisper Python package', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-whisper-'));
  try {
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot));
    const sitePackages = 'lib/python3.14/site-packages';
    for (const rel of [
      'faster_whisper/transcribe.py',
      'ctranslate2/__init__.py',
      'ctranslate2.libs/placeholder.py',
      'mlx_whisper/transcribe.py',
    ]) {
      writeShippedModule(resourcesRoot, `${sitePackages}/${rel}`);
      assert.throws(
        () => assertLinuxPackagedLayout(resourcesRoot),
        /still bundles retired Whisper Python packages/,
        rel,
      );
      fs.rmSync(path.join(resourcesRoot, 'python', sitePackages, rel.split('/')[0]), { recursive: true, force: true });
    }
    const distInfo = path.join(resourcesRoot, 'python', sitePackages, 'faster_whisper-1.2.1.dist-info');
    writeFile(path.join(distInfo, 'METADATA'), 'Name: faster-whisper\n');
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /faster_whisper-1\.2\.1\.dist-info/);
    fs.rmSync(distInfo, { recursive: true, force: true });
    assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('H-3: the packaged isolation probe refuses an importable Whisper package', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-whisper-probe-'));
  try {
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    let pythonArgs = null;
    assert.doesNotThrow(() => assertLinuxPackagedRuntimeIsolation(resourcesRoot, {
      spawnSyncFn: (command, args, options) => {
        if (command.endsWith('ffmpeg')) {
          return { status: 0, stdout: 'ffmpeg version n8\n', stderr: '' };
        }
        if (options.input) pythonArgs = args;
        return { status: 0, stdout: fakePythonProbeStdout(resourcesRoot, options), stderr: '' };
      },
    }));
    const script = pythonArgs[pythonArgs.indexOf('-c') + 1];
    assert.match(script, /import audio, transcription\.parakeet_transcriber, onnxruntime/);
    assert.match(script, /find_spec\(n\) is None for n in \("faster_whisper", "ctranslate2", "mlx_whisper"\)/);
    assert.doesNotMatch(script, /faster_whisper_transcriber/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('H-3: Linux package must bundle the lock-verified Parakeet base runtime and nothing else there', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-parakeet-base-'));
  try {
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    const verified = assertLinuxParakeetBaseRuntime(resourcesRoot);
    assert.equal(verified.adapterId, LINUX_BASE_ADAPTER);
    assert.equal(verified.lockDigest, PARAKEET_FIXTURE_LOCK.lockDigest);
    assert.equal(verified.fileCount, Object.keys(PARAKEET_FIXTURE_FILES).length);
    assert.deepEqual(assertLinuxPackagedLayout(resourcesRoot).parakeetBase, verified);

    const runtimeDir = parakeetBaseRuntimeDir(resourcesRoot);
    const initPath = path.join(runtimeDir, 'onnx_asr', '__init__.py');
    const original = fs.readFileSync(initPath);

    // Missing tree.
    fs.rmSync(path.join(resourcesRoot, 'runtimes'), { recursive: true, force: true });
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /missing the bundled Parakeet base runtime/);
    writeParakeetBaseRuntime(resourcesRoot);

    // Same size, different bytes.
    const tampered = Buffer.from(original);
    tampered[0] = tampered[0] === 0x66 ? 0x67 : 0x66;
    fs.writeFileSync(initPath, tampered);
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /hash does not match the lock: onnx_asr\/__init__\.py/);
    fs.writeFileSync(initPath, original);

    // A file outside the lock.
    writeFile(path.join(runtimeDir, 'onnx_asr', 'extra.py'), 'x = 1\n');
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /does not match its lock/);
    fs.rmSync(path.join(runtimeDir, 'onnx_asr', 'extra.py'));

    // A missing locked file.
    fs.rmSync(initPath);
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /does not match its lock|not a regular file|ENOENT/);
    fs.writeFileSync(initPath, original);

    // A second adapter or a stale digest.
    const strayAdapter = path.join(resourcesRoot, 'runtimes', 'parakeet-base', 'parakeet-onnx-linux-cuda-v1');
    fs.mkdirSync(strayAdapter, { recursive: true });
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /bundle only the parakeet-onnx-linux-cpu-v1/);
    fs.rmSync(strayAdapter, { recursive: true, force: true });
    const staleDigest = path.join(resourcesRoot, 'runtimes', 'parakeet-base', LINUX_BASE_ADAPTER, 'b'.repeat(64));
    fs.mkdirSync(staleDigest, { recursive: true });
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /must be exactly parakeet-onnx-linux-cpu-v1\//);
    fs.rmSync(staleDigest, { recursive: true, force: true });
    assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot));

    if (process.platform !== 'win32') {
      // Links anywhere in the tree are refused.
      const linked = path.join(runtimeDir, 'onnx_asr', 'linked.py');
      fs.symlinkSync(initPath, linked);
      assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /does not match its lock: .*link/);
      fs.rmSync(linked);

      fs.rmSync(initPath);
      fs.symlinkSync(path.join(tempDir, 'elsewhere.py'), initPath);
      writeFile(path.join(tempDir, 'elsewhere.py'), original);
      assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /link/);
      fs.rmSync(initPath);
      fs.writeFileSync(initPath, original);

      const baseRoot = path.join(resourcesRoot, 'runtimes', 'parakeet-base');
      const moved = path.join(tempDir, 'parakeet-base-real');
      fs.renameSync(baseRoot, moved);
      fs.symlinkSync(moved, baseRoot);
      assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /or it is a link/);
      fs.rmSync(baseRoot);
      fs.renameSync(moved, baseRoot);

      // Intermediate `runtimes` symlink must also be refused.
      const runtimesDir = path.join(resourcesRoot, 'runtimes');
      const movedRuntimes = path.join(tempDir, 'runtimes-real');
      fs.renameSync(runtimesDir, movedRuntimes);
      fs.symlinkSync(movedRuntimes, runtimesDir);
      assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /or it is a link/);
      fs.rmSync(runtimesDir);
      fs.renameSync(movedRuntimes, runtimesDir);
    }
    assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('H-3: the real Linux base lock pins a non-empty tree for the verifier', () => {
  const lock = realLoadLock(LINUX_BASE_ADAPTER);
  assert.match(lock.lockDigest, /^[a-f0-9]{64}$/);
  const files = lock.wheels.flatMap((wheel) => wheel.extractedFiles || []);
  assert.ok(files.length > 0);
  assert.ok(files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256) && Number.isInteger(file.sizeBytes)));
});

test('a Linux package without the app program or with other app code is refused', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-app-code-'));
  try {
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    assert.doesNotThrow(() => assertLinuxPackagedLayout(resourcesRoot));
    fs.appendFileSync(path.join(resourcesRoot, 'backend', 'meetings', 'recently_deleted.py'), '# changed\n');
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /differs: backend\/meetings\/recently_deleted\.py/);
    fs.rmSync(path.join(tempDir, 'avanevis'));
    assert.throws(() => assertLinuxPackagedLayout(resourcesRoot), /Missing app program/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('the Linux runtime check fails when the packaged Python cannot load a backend module', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-linux-backend-probe-'));
  try {
    const resourcesRoot = path.join(tempDir, 'resources');
    makeLinuxResourcesFixture(resourcesRoot);
    assert.throws(() => assertLinuxPackagedRuntimeIsolation(resourcesRoot, {
      spawnSyncFn: (command, args, options) => {
        if (options.input) return { status: 0, stdout: fakePythonProbeStdout(resourcesRoot, options), stderr: '' };
        return { status: 1, stdout: '', stderr: "meetings.attention: ModuleNotFoundError: No module named 'venv'" };
      },
    }), /cannot load the backend: meetings\.attention/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('the package checks refuse a misspelt or incomplete option instead of passing with nothing checked', () => {
  const run = (script, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], { encoding: 'utf8' });
  for (const [args, message] of [
    [['--appimge'], /Unknown option: --appimge/],
    [['--unpacked', '--debb'], /Unknown option: --debb/],
    [['--unpacked-dir'], /requires a directory/],
    [['--unpacked-dir', path.join(ROOT, 'no-such-folder')], /Unpacked Linux app not found: .*no-such-folder/],
  ]) {
    const result = run('verify-linux-packaging.js', ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message);
  }
  for (const args of [['--package'], ['--check-product-modes'], ['--check-product-modes', '--packaged']]) {
    const result = run('verify-speakrs-packaging.js', ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /Unknown option: --package|requires the built CLI path/);
  }
});

test('--skip-runtime alone still checks every package', () => {
  assert.deepEqual(parseArgs(['--skip-runtime']), {
    unpackedDir: null, runIsolation: false, wantUnpacked: true, wantAppImage: true, wantPacman: true, wantDeb: true,
  });
  assert.equal(parseArgs(['--deb']).wantUnpacked, false);
});
