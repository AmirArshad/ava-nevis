const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const test = require('node:test');
const assert = require('node:assert/strict');
const packageJson = require('../../package.json');

const { hashString } = require('../../build/download-manifest');
const {
  assertMacOSPythonRuntimeImports,
  buildDirectoryManifest,
  buildMacOSSignatureCheckCommands,
  buildMacOSPythonWheelhouseCommands,
  buildResourceManifest,
  downloadFile,
  extractTarGz,
  resolveArchiveExtractorPython,
  resolvePrebuiltSwiftHelperBinary,
  ensureWindowsEmbeddedPythonPathConfig,
  installPinnedPipWheel,
  ensureWindowsEmptyBinDirectory,
  getChangedResourceDirectories,
  getStaleResourceDirectories,
  macOSHelperEntitlementsIncludeInherit,
  manifestsMatch,
  prunePackagedPip,
  resolvePrebuiltSpeakrsCliBinary,
} = require('../../build/prepare-resources');

function buildDownloadFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-download-cache-'));
  const cacheDir = path.join(dir, 'cache');
  const destination = path.join(dir, 'destination.zip');
  const contents = 'verified archive bytes';
  const download = {
    label: 'example build archive',
    url: 'https://github.com/example/example/releases/download/1/example.zip',
    sha256: hashString(contents),
  };
  const entry = path.join(cacheDir, `${download.sha256}-example.zip`);
  const previousCacheDir = process.env.AVANEVIS_DOWNLOAD_CACHE_DIR;
  process.env.AVANEVIS_DOWNLOAD_CACHE_DIR = cacheDir;
  fs.mkdirSync(cacheDir);
  t.after(() => {
    if (previousCacheDir === undefined) delete process.env.AVANEVIS_DOWNLOAD_CACHE_DIR;
    else process.env.AVANEVIS_DOWNLOAD_CACHE_DIR = previousCacheDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { cacheDir, destination, contents, download, entry };
}

function mockBuildHttpsDownload(t, contents, beforeResponse = () => {}) {
  return t.mock.method(https, 'get', (url, _options, callback) => {
    beforeResponse(url);
    const response = Readable.from([Buffer.from(contents)]);
    response.statusCode = 200;
    response.headers = { 'content-length': String(Buffer.byteLength(contents)) };
    const request = new EventEmitter();
    request.destroy = () => response.destroy();
    request.setTimeout = () => {};
    process.nextTick(callback, response);
    return request;
  });
}

test('verified build archive cache hit replaces the destination without a network request', async (t) => {
  const { cacheDir, destination, contents, download, entry } = buildDownloadFixture(t);
  fs.writeFileSync(entry, contents);
  fs.writeFileSync(destination, 'stale destination');
  const get = t.mock.method(https, 'get', () => assert.fail('unexpected HTTPS request'));

  await downloadFile(download, destination);

  assert.equal(get.mock.callCount(), 0);
  assert.equal(fs.readFileSync(destination, 'utf8'), contents);
  assert.deepEqual(fs.readdirSync(cacheDir), [path.basename(entry)]);
});

test('tampered build archive is removed and replaced with a verified HTTPS download', async (t) => {
  const { cacheDir, destination, contents, download, entry } = buildDownloadFixture(t);
  fs.writeFileSync(entry, 'tampered');
  const get = mockBuildHttpsDownload(t, contents, (url) => {
    assert.equal(url, download.url);
    assert.equal(fs.existsSync(entry), false);
  });

  await downloadFile(download, destination);

  assert.equal(get.mock.callCount(), 1);
  assert.equal(fs.readFileSync(destination, 'utf8'), contents);
  assert.equal(fs.readFileSync(entry, 'utf8'), contents);
  assert.deepEqual(fs.readdirSync(cacheDir), [path.basename(entry)]);
});

test('cache copy is rejected if the opened archive changes before publication', async (t) => {
  const { destination, contents, download, entry } = buildDownloadFixture(t);
  fs.writeFileSync(entry, contents);
  fs.writeFileSync(destination, 'stale destination');
  const createWriteStream = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', (target, options) => {
    if (path.basename(target) === 'archive') fs.writeFileSync(entry, 'tampered');
    return createWriteStream(target, options);
  });
  const get = mockBuildHttpsDownload(t, contents, () => {
    assert.equal(fs.existsSync(entry), false);
    assert.equal(fs.readFileSync(destination, 'utf8'), 'stale destination');
  });

  await downloadFile(download, destination);

  assert.equal(get.mock.callCount(), 1);
  assert.equal(fs.readFileSync(destination, 'utf8'), contents);
  assert.equal(fs.readFileSync(entry, 'utf8'), contents);
});

test('symlinked build archive entries are rejected even if their target matches the pin', async (t) => {
  const { cacheDir, destination, contents, download, entry } = buildDownloadFixture(t);
  const target = path.join(cacheDir, 'target.zip');
  fs.writeFileSync(target, contents);
  try {
    fs.symlinkSync(target, entry, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || (error.code !== 'EPERM' && error.code !== 'EACCES')) throw error;
    return t.skip('Windows session cannot create file symlinks');
  }
  const get = mockBuildHttpsDownload(t, contents, () => {
    assert.equal(fs.existsSync(entry), false);
    assert.equal(fs.readFileSync(target, 'utf8'), contents);
  });

  await downloadFile(download, destination);

  assert.equal(get.mock.callCount(), 1);
  assert.equal(fs.lstatSync(entry).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(destination, 'utf8'), contents);
});

test('without an explicit cache directory build archives are downloaded and verified normally', async (t) => {
  const { cacheDir, destination, contents, download, entry } = buildDownloadFixture(t);
  delete process.env.AVANEVIS_DOWNLOAD_CACHE_DIR;
  fs.writeFileSync(entry, contents);
  const get = mockBuildHttpsDownload(t, contents);

  await downloadFile(download, destination);

  assert.equal(get.mock.callCount(), 1);
  assert.equal(fs.readFileSync(destination, 'utf8'), contents);
  assert.deepEqual(fs.readdirSync(cacheDir), [path.basename(entry)]);
});

test('a download that fails checksum verification leaves no destination or cached archive', async (t) => {
  const { cacheDir, destination, download } = buildDownloadFixture(t);
  mockBuildHttpsDownload(t, 'invalid HTTPS response');

  await assert.rejects(downloadFile(download, destination), /Checksum mismatch/);

  assert.equal(fs.existsSync(destination), false);
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test('prepared Windows Python includes onnxruntime, no retired Whisper packages and no user site', (t) => {
  const { spawnSync } = require('node:child_process');
  const python = path.resolve(__dirname, '../../build/resources/python/python.exe');
  if (process.platform !== 'win32' || !fs.existsSync(python)) {
    t.skip('prepared Windows Python is unavailable');
    return;
  }
  const result = spawnSync(python, ['-I', '-c',
    "import site, onnxruntime, importlib.util as u; assert not site.ENABLE_USER_SITE; assert all(u.find_spec(n) is None for n in ('faster_whisper', 'ctranslate2')); print(onnxruntime.__file__)"],
  { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(path.resolve(result.stdout.trim()).toLowerCase().startsWith(path.dirname(python).toLowerCase() + path.sep));
});

test('pinned pip replaces bundled pip and stale metadata without removing other packages', () => {
  const AdmZip = require('adm-zip');
  const { execFileSync } = require('node:child_process');
  const root = path.resolve(__dirname, '..', '..');
  const venvPython = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const python = fs.existsSync(venvPython) ? venvPython : (process.platform === 'win32' ? 'python' : 'python3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pip-pin-'));
  try {
    // A minimal wheel exercises replacement, including obsolete files that
    // extraction alone would otherwise leave in the bundled interpreter.
    const target = path.join(dir, 'site packages');
    fs.mkdirSync(path.join(target, 'pip'), { recursive: true });
    fs.mkdirSync(path.join(target, 'pip-0.0.0.dist-info'));
    fs.writeFileSync(path.join(target, 'pip', 'obsolete.py'), 'stale');
    fs.writeFileSync(path.join(target, 'unrelated.py'), 'keep');
    const zip = new AdmZip();
    zip.addFile('pip/__init__.py', Buffer.from('__version__ = "26.2.2"\n'));
    zip.addFile('pip-26.2.2.dist-info/METADATA', Buffer.from('Version: 26.2.2\n'));
    const wheel = path.join(dir, 'pinned pip.whl');
    zip.writeZip(wheel);

    installPinnedPipWheel(python, wheel, target);
    assert.equal(fs.existsSync(path.join(target, 'pip', 'obsolete.py')), false);
    assert.equal(fs.existsSync(path.join(target, 'pip-0.0.0.dist-info')), false);
    assert.equal(fs.readFileSync(path.join(target, 'unrelated.py'), 'utf8'), 'keep');
    const version = execFileSync(python, ['-I', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import pip; print(pip.__version__)', target], { encoding: 'utf8' }).trim();
    assert.equal(version, '26.2.2');
    // Fresh embedded Python has no pip; the same path must bootstrap it.
    const fresh = path.join(dir, 'fresh');
    installPinnedPipWheel(python, wheel, fresh);
    assert.ok(fs.existsSync(path.join(fresh, 'pip', '__init__.py')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prunePackagedPip removes pip packages, ensurepip, and wrappers on Windows, macOS, and Linux without touching other packages', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-prune-pip-'));
  try {
    // Windows layout
    const winPython = path.join(tempDir, 'win-python');
    fs.mkdirSync(path.join(winPython, 'Lib', 'ensurepip', '_bundled'), { recursive: true });
    fs.mkdirSync(path.join(winPython, 'Lib', 'site-packages', 'pip'), { recursive: true });
    fs.mkdirSync(path.join(winPython, 'Lib', 'site-packages', 'pip-26.3.dist-info'), { recursive: true });
    fs.mkdirSync(path.join(winPython, 'Lib', 'site-packages', 'onnxruntime'), { recursive: true });
    fs.mkdirSync(path.join(winPython, 'Scripts'), { recursive: true });
    fs.writeFileSync(path.join(winPython, 'Lib', 'ensurepip', '_bundled', 'pip-26.3-py3-none-any.whl'), 'whl');
    fs.writeFileSync(path.join(winPython, 'Lib', 'site-packages', 'pip', '__init__.py'), 'pip');
    fs.writeFileSync(path.join(winPython, 'Lib', 'site-packages', 'pip-26.3.dist-info', 'METADATA'), 'pip');
    fs.writeFileSync(path.join(winPython, 'Lib', 'site-packages', 'pip.pth'), 'pip');
    fs.writeFileSync(path.join(winPython, 'Lib', 'site-packages', 'pipewire.pth'), 'keep');
    fs.writeFileSync(path.join(winPython, 'Lib', 'site-packages', 'onnxruntime', '__init__.py'), 'keep');
    fs.writeFileSync(path.join(winPython, 'Scripts', 'pip.exe'), 'exe');
    fs.writeFileSync(path.join(winPython, 'Scripts', 'pip3.14.exe'), 'exe');
    fs.writeFileSync(path.join(winPython, 'Scripts', 'other.exe'), 'keep');

    const winRemoved = prunePackagedPip(winPython, { platform: 'win32' });
    assert.equal(winRemoved.length, 6);
    assert.equal(fs.existsSync(path.join(winPython, 'Lib', 'ensurepip')), false);
    assert.equal(fs.existsSync(path.join(winPython, 'Lib', 'site-packages', 'pip')), false);
    assert.equal(fs.existsSync(path.join(winPython, 'Lib', 'site-packages', 'pip-26.3.dist-info')), false);
    assert.equal(fs.existsSync(path.join(winPython, 'Lib', 'site-packages', 'pip.pth')), false);
    assert.equal(fs.existsSync(path.join(winPython, 'Lib', 'site-packages', 'pipewire.pth')), true);
    assert.equal(fs.existsSync(path.join(winPython, 'Scripts', 'pip.exe')), false);
    assert.equal(fs.existsSync(path.join(winPython, 'Scripts', 'pip3.14.exe')), false);
    assert.equal(fs.existsSync(path.join(winPython, 'Lib', 'site-packages', 'onnxruntime', '__init__.py')), true);
    assert.equal(fs.existsSync(path.join(winPython, 'Scripts', 'other.exe')), true);

    // POSIX (macOS and Linux) layouts
    for (const platform of ['darwin', 'linux']) {
      const posixPython = path.join(tempDir, `${platform}-python`);
      fs.mkdirSync(path.join(posixPython, 'lib', 'python3.14', 'ensurepip', '_bundled'), { recursive: true });
      fs.mkdirSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'pip'), { recursive: true });
      fs.mkdirSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'pip-26.3.dist-info'), { recursive: true });
      fs.mkdirSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'numpy'), { recursive: true });
      fs.mkdirSync(path.join(posixPython, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(posixPython, 'lib', 'python3.14', 'ensurepip', '_bundled', 'pip-26.3-py3-none-any.whl'), 'whl');
      fs.writeFileSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'pip', '__init__.py'), 'pip');
      fs.writeFileSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'pip-26.3.dist-info', 'METADATA'), 'pip');
      fs.writeFileSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'pip-26.3.pth'), 'pip');
      fs.writeFileSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'pipewire.pth'), 'keep');
      fs.writeFileSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'numpy', '__init__.py'), 'keep');
      fs.writeFileSync(path.join(posixPython, 'bin', 'pip'), 'sh');
      fs.writeFileSync(path.join(posixPython, 'bin', 'pip3'), 'sh');
      fs.writeFileSync(path.join(posixPython, 'bin', 'pip3.14'), 'sh');
      fs.writeFileSync(path.join(posixPython, 'bin', 'python3'), 'keep');

      const removed = prunePackagedPip(posixPython, { platform });
      assert.equal(removed.length, 7);
      assert.equal(fs.existsSync(path.join(posixPython, 'lib', 'python3.14', 'ensurepip')), false);
      assert.equal(fs.existsSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'pip')), false);
      assert.equal(fs.existsSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'pip-26.3.dist-info')), false);
      assert.equal(fs.existsSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'pip-26.3.pth')), false);
      assert.equal(fs.existsSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'pipewire.pth')), true);
      assert.equal(fs.existsSync(path.join(posixPython, 'bin', 'pip')), false);
      assert.equal(fs.existsSync(path.join(posixPython, 'bin', 'pip3')), false);
      assert.equal(fs.existsSync(path.join(posixPython, 'bin', 'pip3.14')), false);
      assert.equal(fs.existsSync(path.join(posixPython, 'lib', 'python3.14', 'site-packages', 'numpy', '__init__.py')), true);
      assert.equal(fs.existsSync(path.join(posixPython, 'bin', 'python3')), true);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('hashString returns a stable SHA-256 for resource manifest inputs', () => {
  assert.equal(
    hashString('meeting-transcriber resource manifest\n'),
    'b135831e52b8ba2ecf6c995ec081334a59cd4e8218616cf7331b036b97532b38',
  );
});


test('buildDirectoryManifest captures file paths and content hashes', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-resource-manifest-'));
  const rootDir = path.join(tempDir, 'AudioCaptureHelper');
  const sourcesDir = path.join(rootDir, 'Sources');
  const nestedDir = path.join(sourcesDir, 'Nested');
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.writeFileSync(path.join(sourcesDir, 'main.swift'), 'print("hello")\n', 'utf8');
  fs.writeFileSync(path.join(nestedDir, 'helper.swift'), 'struct Helper {}\n', 'utf8');

  const manifest = buildDirectoryManifest(sourcesDir, rootDir);

  assert.deepEqual(manifest.map((entry) => entry.path), [
    'Sources/Nested/helper.swift',
    'Sources/main.swift',
  ]);
  assert.equal(manifest[0].sha256.length, 64);
  assert.equal(manifest[1].sha256.length, 64);

  fs.rmSync(tempDir, { recursive: true, force: true });
});


test('manifestsMatch detects Swift source changes through the resource manifest', () => {
  const originalManifest = buildResourceManifest();
  const updatedManifest = structuredClone(originalManifest);

  assert.equal(typeof originalManifest.inputs.swiftInfoPlist, 'string');
  assert.equal(originalManifest.inputs.swiftInfoPlist.length, 64);
  assert.equal(manifestsMatch(originalManifest, updatedManifest), true);

  updatedManifest.inputs.swiftSources = [
    ...updatedManifest.inputs.swiftSources,
    { path: 'Sources/new-file.swift', sha256: 'deadbeef' },
  ];

  assert.equal(manifestsMatch(originalManifest, updatedManifest), false);

  const updatedInfoPlistManifest = structuredClone(originalManifest);
  updatedInfoPlistManifest.inputs.swiftInfoPlist = 'changed';
  assert.equal(manifestsMatch(originalManifest, updatedInfoPlistManifest), false);
});


test('buildResourceManifest tracks pinned packaged dependency requirements', () => {
  const manifest = buildResourceManifest();

  assert.equal(manifest.version, 14);
  assert.equal(typeof manifest.inputs.requirementsMacosBuild, 'string');
  assert.equal(typeof manifest.inputs.requirementsWindowsBuild, 'string');
  assert.equal(typeof manifest.inputs.requirementsLinuxBuild, 'string');
  assert.equal(manifest.inputs.requirementsMacosBuild.length, 64);
  assert.equal(manifest.inputs.requirementsWindowsBuild.length, 64);
  assert.equal(manifest.inputs.requirementsLinuxBuild.length, 64);
});


test('macOS build pins ship no retired Whisper, torch, scipy or PyObjC packages (H-3)', () => {
  const pins = fs.readFileSync(path.join(__dirname, '..', '..', 'requirements-macos-build.txt'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.split('==')[0].toLowerCase());
  for (const retired of ['mlx-whisper', 'torch', 'scipy', 'numba', 'llvmlite', 'tiktoken', 'sympy', 'networkx']) {
    assert.equal(pins.includes(retired), false, `${retired} must not be pinned`);
  }
  assert.deepEqual(pins.filter((name) => name.startsWith('pyobjc')), []);
  for (const required of ['numpy', 'soxr', 'sounddevice', 'huggingface-hub']) {
    assert.ok(pins.includes(required), `expected ${required} to stay pinned`);
  }
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'build', 'prepare-resources.js'), 'utf8');
  assert.doesNotMatch(source, /filterMacOSBuildRequirements|MACOS_RUNTIME_REMOVABLE_PACKAGES/);
});


test('macOS packaged Python resolves dependencies from macOS 14 arm64 wheels with --no-deps', () => {
  const commands = buildMacOSPythonWheelhouseCommands(
    '/repo/requirements-macos-build.txt',
    '/tmp/avanevis-macos-wheels',
  );

  assert.deepEqual(commands.download, [
    '-m', 'pip', 'download', '--only-binary=:all:',
    '--no-deps',
    '--platform', 'macosx_14_0_arm64',
    '--implementation', 'cp',
    '--python-version', '3.14',
    '--abi', 'cp314',
    '--dest', '/tmp/avanevis-macos-wheels',
    '-r', '/repo/requirements-macos-build.txt',
  ]);
  assert.deepEqual(commands.install, [
    '-m', 'pip', 'install', '--only-binary=:all:',
    '--no-deps',
    '--no-index', '--find-links', '/tmp/avanevis-macos-wheels',
    '-r', '/repo/requirements-macos-build.txt',
  ]);
});

test('resolvePrebuiltSwiftHelperBinary resolves arch-specific or fallback release binary and fails closed when missing', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-swift-prebuilt-'));
  try {
    assert.throws(
      () => resolvePrebuiltSwiftHelperBinary(tempDir, 'audiocapture-helper'),
      /Prebuilt Swift AudioCaptureHelper binary not found/,
    );

    const fallbackPath = path.join(tempDir, '.build', 'release', 'audiocapture-helper');
    fs.mkdirSync(path.dirname(fallbackPath), { recursive: true });
    fs.writeFileSync(fallbackPath, 'fallback-binary');
    assert.equal(resolvePrebuiltSwiftHelperBinary(tempDir, 'audiocapture-helper'), fallbackPath);

    const archSpecificPath = path.join(tempDir, '.build', 'arm64-apple-macosx', 'release', 'audiocapture-helper');
    fs.mkdirSync(path.dirname(archSpecificPath), { recursive: true });
    fs.writeFileSync(archSpecificPath, 'arm64-binary');
    assert.equal(resolvePrebuiltSwiftHelperBinary(tempDir, 'audiocapture-helper'), archSpecificPath);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});


test('Windows embedded Python path config enables pip and backend imports', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-python-pth-'));
  const pthFile = path.join(tempDir, 'python314._pth');
  fs.writeFileSync(pthFile, 'python314.zip\n.\n#import site\n', 'utf8');

  ensureWindowsEmbeddedPythonPathConfig(pthFile);

  const lines = fs.readFileSync(pthFile, 'utf8').trim().split(/\r?\n/);
  assert.ok(lines.includes('../backend'));
  assert.ok(lines.includes('./Lib/site-packages'));
  assert.ok(lines.includes('python314.zip'));
  assert.ok(lines.includes('.'));
  assert.equal(lines.at(-1), 'import site');
  assert.equal(lines.filter((line) => line === 'import site').length, 1);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('Windows Astral standalone Python path config creates python314._pth from scratch with Lib and DLLs', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-python-astral-pth-'));
  try {
    fs.mkdirSync(path.join(tempDir, 'Lib'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, 'DLLs'), { recursive: true });
    const pthFile = path.join(tempDir, 'python314._pth');

    ensureWindowsEmbeddedPythonPathConfig(pthFile);

    const lines = fs.readFileSync(pthFile, 'utf8').trim().split(/\r?\n/);
    assert.ok(lines.includes('../backend'));
    assert.ok(lines.includes('./Lib/site-packages'));
    assert.ok(lines.includes('./Lib'));
    assert.ok(lines.includes('./DLLs'));
    assert.ok(lines.includes('.'));
    assert.equal(lines.includes('python314.zip'), false);
    assert.equal(lines.at(-1), 'import site');
    assert.equal(lines.filter((line) => line === 'import site').length, 1);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('stale resource invalidation includes bin directory on every platform', () => {
  const staleDirs = getStaleResourceDirectories().map((dirPath) => path.basename(dirPath));

  assert.deepEqual(staleDirs, ['python', 'ffmpeg', 'bin']);
});

test('getChangedResourceDirectories invalidates only affected resource groups and fails closed on unknown inputs', () => {
  const base = buildResourceManifest();
  assert.deepEqual(getChangedResourceDirectories(base, structuredClone(base)), []);
  for (const platform of ['win32', 'darwin', 'linux']) {
    const current = { ...base, platform };
    const previous = structuredClone(current);
    delete previous.downloads.vcRuntimeWin;
    assert.deepEqual(getChangedResourceDirectories(current, previous).map((dir) => path.basename(dir)),
      platform === 'win32' ? ['python'] : []);
  }

  const binChanged = structuredClone(base);
  binChanged.inputs.speakrsCargoLock = 'changed';
  assert.deepEqual(
    getChangedResourceDirectories(binChanged, base).map((dirPath) => path.basename(dirPath)),
    ['bin'],
  );

  const pythonChanged = structuredClone(base);
  pythonChanged.inputs.requirementsMacosBuild = 'changed';
  assert.deepEqual(
    getChangedResourceDirectories(pythonChanged, base).map((dirPath) => path.basename(dirPath)),
    ['python'],
  );

  const ffmpegChanged = structuredClone(base);
  ffmpegChanged.downloads.ffmpegMac = { ...ffmpegChanged.downloads.ffmpegMac, sha256: 'changed' };
  assert.deepEqual(
    getChangedResourceDirectories(ffmpegChanged, base).map((dirPath) => path.basename(dirPath)),
    ['ffmpeg'],
  );

  const unknownChanged = structuredClone(base);
  unknownChanged.inputs.futureUnknownInput = 'changed';
  assert.deepEqual(
    getChangedResourceDirectories(unknownChanged, base).map((dirPath) => path.basename(dirPath)),
    ['python', 'ffmpeg', 'bin'],
  );

  const unknownTopLevel = { ...structuredClone(base), extraTopLevelKey: 'unexpected' };
  assert.deepEqual(
    getChangedResourceDirectories(unknownTopLevel, base).map((dirPath) => path.basename(dirPath)),
    ['python', 'ffmpeg', 'bin'],
  );

  // A run that failed or was stopped leaves the old manifest, which names what it had started on.
  assert.deepEqual(
    getChangedResourceDirectories(base, { ...structuredClone(base), unfinished: ['python', 'bin'] })
      .map((dirPath) => path.basename(dirPath)),
    ['python', 'bin'],
  );
  assert.equal(manifestsMatch(base, { ...structuredClone(base), unfinished: ['python'] }), false);

  const arrayInputs = { ...structuredClone(base), inputs: [] };
  assert.deepEqual(
    getChangedResourceDirectories(base, arrayInputs).map((dirPath) => path.basename(dirPath)),
    ['python', 'ffmpeg', 'bin'],
  );

  assert.deepEqual(
    getChangedResourceDirectories(base, null).map((dirPath) => path.basename(dirPath)),
    ['python', 'ffmpeg', 'bin'],
  );
});

test('resolvePrebuiltSpeakrsCliBinary resolves target release output and fails closed when missing, symlinked, or stale', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-speakrs-prebuilt-'));
  try {
    assert.throws(
      () => resolvePrebuiltSpeakrsCliBinary('darwin', {}, { cwd: tempDir }),
      /Prebuilt speakrs-cli binary not found/,
    );
    const cliPath = path.join(tempDir, 'target', 'aarch64-apple-darwin', 'release', 'speakrs-cli');
    fs.mkdirSync(path.dirname(cliPath), { recursive: true });
    fs.mkdirSync(path.join(tempDir, 'src'), { recursive: true });
    const srcFile = path.join(tempDir, 'src', 'main.rs');
    fs.writeFileSync(srcFile, 'fn main() {}\n');
    const past = new Date(Date.now() - 60000);
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(srcFile, past, past);
    fs.writeFileSync(cliPath, 'stub');
    assert.equal(resolvePrebuiltSpeakrsCliBinary('darwin', {}, { cwd: tempDir }), cliPath);

    // Reject a binary older than Speakrs sources.
    fs.utimesSync(srcFile, future, future);
    assert.throws(
      () => resolvePrebuiltSpeakrsCliBinary('darwin', {}, { cwd: tempDir }),
      /older than Speakrs sources\/manifests/,
    );

    // Reject a symlinked binary.
    if (process.platform !== 'win32') {
      const target = path.join(tempDir, 'real-cli');
      fs.writeFileSync(target, 'stub');
      fs.utimesSync(srcFile, past, past);
      fs.rmSync(cliPath);
      fs.symlinkSync(target, cliPath);
      assert.throws(
        () => resolvePrebuiltSpeakrsCliBinary('darwin', {}, { cwd: tempDir }),
        /not found \(or is a symlink\)/,
      );
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});


test('ensureWindowsEmptyBinDirectory is exported for packaging source stability', () => {
  assert.equal(typeof ensureWindowsEmptyBinDirectory, 'function');
});


test('macOS bundled Mach-O signing paths match extraResources destinations', () => {
  assert.deepEqual(packageJson.build.mac.binaries, [
    'Contents/Resources/bin/audiocapture-helper',
    'Contents/Resources/bin/speakrs-cli',
    'Contents/Resources/ffmpeg/ffmpeg',
  ]);
  assert.equal(packageJson.build.mac.identity, '-');
  assert.equal(packageJson.build.mac.notarize, false);
});


test('macOS helper verification checks signature and entitlements', () => {
  const commands = buildMacOSSignatureCheckCommands('/Applications/AvaNevis.app/Contents/Resources/bin/audiocapture-helper');

  assert.deepEqual(commands, [
    {
      command: 'codesign',
      args: [
        '--verify',
        '--strict',
        '--verbose=2',
        '/Applications/AvaNevis.app/Contents/Resources/bin/audiocapture-helper',
      ],
    },
    {
      command: 'codesign',
      args: [
        '-d',
        '--entitlements',
        ':-',
        '/Applications/AvaNevis.app/Contents/Resources/bin/audiocapture-helper',
      ],
    },
  ]);
});


test('macOS helper entitlement parser requires inherit entitlement', () => {
  assert.equal(
    macOSHelperEntitlementsIncludeInherit('<key>com.apple.security.inherit</key><true/>'),
    true,
  );
  assert.equal(
    macOSHelperEntitlementsIncludeInherit('<key>com.apple.security.inherit</key><true/><key>com.apple.security.device.audio-input</key><true/>'),
    true,
  );
  assert.equal(
    macOSHelperEntitlementsIncludeInherit('<key>com.apple.security.inherit</key><false/>'),
    false,
  );
  assert.equal(
    macOSHelperEntitlementsIncludeInherit('<key>com.apple.security.cs.disable-library-validation</key><true/>'),
    false,
  );
});


test('resource manifest tracks Speakrs manifest and source inputs without vendored patch', () => {
  const manifest = buildResourceManifest();
  assert.equal(Object.hasOwn(manifest.inputs, 'speakrsVendor'), false);
  assert.equal(typeof manifest.inputs.speakrsCargoToml, 'string');
  assert.equal(manifest.inputs.speakrsCargoToml.length, 64);
  assert.equal(typeof manifest.inputs.speakrsCargoLock, 'string');
  assert.equal(manifest.inputs.speakrsCargoLock.length, 64);
  assert.ok(manifest.inputs.speakrsSources.some((entry) => entry.path === 'src/main.rs'));
  const changed = structuredClone(manifest);
  changed.inputs.speakrsCargoLock = 'changed';
  assert.equal(manifestsMatch(manifest, changed), false);
});

test('production Python archive extraction enforces paths and link targets', () => {
  const { execFileSync } = require('node:child_process');
  const { command: python, args } = resolveArchiveExtractorPython();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-tar-'));
  try {
    const create = [
      'import io, sys, tarfile',
      'archive, name, kind, link, with_symlink = sys.argv[1:]',
      'with tarfile.open(archive, "w:gz") as t:',
      '    data = b"safe"',
      '    target = tarfile.TarInfo("python/target")',
      '    target.size = len(data)',
      '    t.addfile(target, io.BytesIO(data))',
      '    member = tarfile.TarInfo(name)',
      '    member.type = {"file": tarfile.REGTYPE, "hard": tarfile.LNKTYPE, "sym": tarfile.SYMTYPE}[kind]',
      '    member.linkname = link',
      '    t.addfile(member)',
      '    if with_symlink == "yes":',
      '        member = tarfile.TarInfo("python/symlink")',
      '        member.type = tarfile.SYMTYPE',
      '        member.linkname = "target"',
      '        t.addfile(member)',
    ].join('\n');
    const make = (name, kind, link, symlink = 'no') => {
      const archive = path.join(dir, `${Math.random()}.tar.gz`);
      execFileSync(python, [...args, '-c', create, archive, name, kind, link, symlink]);
      return archive;
    };
    const out = path.join(dir, 'good');
    extractTarGz(make('python/hardlink', 'hard', 'python/target', process.platform === 'win32' ? 'no' : 'yes'), out);
    assert.equal(fs.readFileSync(path.join(out, 'python/hardlink'), 'utf8'), 'safe');
    if (process.platform !== 'win32') assert.equal(fs.readFileSync(path.join(out, 'python/symlink'), 'utf8'), 'safe');
    for (const [name, kind, link] of [
      ['/absolute', 'file', ''], ['../escape', 'file', ''], ['C:/escape', 'file', ''],
      ['python/../../escape', 'file', ''], ['python\\..\\escape', 'file', ''], ['python\\file', 'file', ''],
      ['python/link', 'sym', '/etc/hosts'], ['python/link', 'sym', 'C:/escape'], ['python/link', 'sym', '..\\..\\escape'],
      ['python/link', 'hard', '/etc/hosts'],
      ['python/link', 'sym', '../../escape'], ['python/link', 'hard', '../escape'],
    ]) {
      assert.throws(() => extractTarGz(make(name, kind, link), path.join(dir, `bad-${Math.random()}`)));
    }
    const manifest = buildResourceManifest();
    assert.ok(manifest.inputs.pythonArchiveExtractor);
    const changed = structuredClone(manifest);
    changed.inputs.pythonArchiveExtractor = 'changed';
    assert.equal(manifestsMatch(manifest, changed), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveArchiveExtractorPython probes Windows candidates in order and skips interpreters without tarfile.data_filter', () => {
  const probed = [];
  const resolved = resolveArchiveExtractorPython({
    platform: 'win32',
    repoRoot: '/repo',
    existsSync: () => false,
    spawnSync(command, args) {
      probed.push([command, args]);
      if (command === 'python') {
        return { status: 0 };
      }
      throw new Error(`Unexpected fallback probe: ${command}`);
    },
  });
  assert.deepEqual(resolved, { command: 'python', args: [] });
  assert.equal(probed.length, 1);

  const fallbackProbed = [];
  const fallbackResolved = resolveArchiveExtractorPython({
    platform: 'win32',
    repoRoot: '/repo',
    existsSync: () => false,
    spawnSync(command, args) {
      fallbackProbed.push([command, args[0] === '-c' ? [] : [args[0]]]);
      if (command === 'python') {
        return { status: 1 };
      }
      if (command === 'py' && args[0] === '-3.14') {
        return { error: new Error('ENOENT'), status: null };
      }
      if (command === 'py' && args[0] === '-3') {
        return { status: 0 };
      }
      return { status: 1 };
    },
  });
  assert.deepEqual(fallbackResolved, { command: 'py', args: ['-3'] });
  assert.deepEqual(fallbackProbed, [
    ['python', []],
    ['py', ['-3.14']],
    ['py', ['-3']],
  ]);

  assert.throws(
    () => resolveArchiveExtractorPython({
      platform: 'win32',
      repoRoot: '/repo',
      existsSync: () => false,
      spawnSync: () => ({ status: 1 }),
    }),
    /tarfile\.data_filter/,
  );
});

test('assertMacOSPythonRuntimeImports isolates Python without -I/-E so backend PYTHONPATH works', () => {
  const { execFileSync } = require('node:child_process');
  const calls = [];
  assertMacOSPythonRuntimeImports('/staged/python/bin/python3', {
    execFileSyncFn(command, args, options) {
      calls.push({ command, args, options });
    },
  });

  assert.equal(calls.length, 1);
  const [{ command, args, options }] = calls;
  assert.equal(command, '/staged/python/bin/python3');
  const codeIndex = args.indexOf('-c');
  assert.ok(codeIndex > 0, `expected -c flag in ${JSON.stringify(args)}`);
  const flags = args.slice(0, codeIndex);
  assert.deepEqual(flags, ['-s', '-P', '-B']);
  assert.equal(flags.includes('-I'), false);
  assert.equal(flags.includes('-E'), false);
  assert.match(args[codeIndex + 1], /import transcription\.captions/);
  assert.deepEqual(
    Object.keys(options.env).sort(),
    ['AVANEVIS_PACKAGED', 'PATH', 'PYTHONDONTWRITEBYTECODE', 'PYTHONNOUSERSITE', 'PYTHONPATH'],
  );
  assert.equal(options.env.AVANEVIS_PACKAGED, '1');
  assert.equal(options.env.PYTHONNOUSERSITE, '1');
  assert.equal(options.env.PYTHONDONTWRITEBYTECODE, '1');
  assert.equal(options.env.PYTHONPATH, path.join(__dirname, '..', '..', 'backend'));

  // Verify with a real Python 3 interpreter that those exact flags honor
  // PYTHONPATH for backend/transcription/captions.py while isolating user-site,
  // cwd, and bytecode writes.
  const { command: python, args: pyArgs } = resolveArchiveExtractorPython();
  const probeEnv = {
    ...options.env,
    ...(process.platform === 'win32' && process.env.SYSTEMROOT
      ? { SYSTEMROOT: process.env.SYSTEMROOT }
      : {}),
  };
  const probe = [
    'import sys',
    'import transcription.captions',
    'assert "" not in sys.path',
    'assert sys.flags.no_user_site == 1',
    'assert sys.flags.safe_path == 1',
    'assert sys.flags.dont_write_bytecode == 1',
  ].join('; ');
  execFileSync(python, [...pyArgs, ...flags, '-c', probe], {
    env: probeEnv,
    stdio: 'pipe',
  });
});
