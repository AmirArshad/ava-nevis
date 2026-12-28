'use strict';

// H-1: build/prepare-resources.js stages the base Parakeet runtime for direct
// installers from the same hash-pinned lock the in-app setup uses.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');

const {
  parakeetBaseRuntimeRoot,
  resolveBuildBaseAdapter,
  stageParakeetBaseRuntime,
} = require('../../build/parakeet-base-runtime');

const ADAPTER_ID = 'parakeet-onnx-linux-cpu-v1';
const LOCK_DIGEST = 'a'.repeat(64);

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-parakeet-stage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// One wheel with two files; `extraEntries` go into the zip but not the lock.
function makeFixture(dir, { extraEntries = [], pinnedEntries = [] } = {}) {
  const files = [
    { path: 'pkg/__init__.py', bytes: Buffer.from('VALUE = 1\n') },
    { path: 'pkg-1.0.dist-info/METADATA', bytes: Buffer.from('Name: pkg\n') },
    ...pinnedEntries,
  ];
  const zip = new AdmZip();
  for (const file of [...files, ...extraEntries]) {
    zip.addFile(file.path, file.bytes);
  }
  const wheelPath = path.join(dir, 'pkg-1.0-py3-none-any.whl');
  zip.writeZip(wheelPath);
  const wheelBytes = fs.readFileSync(wheelPath);
  const lock = {
    adapterId: ADAPTER_ID,
    lockDigest: LOCK_DIGEST,
    wheels: [{
      packageName: 'pkg',
      fileName: 'pkg-1.0-py3-none-any.whl',
      url: 'https://files.example.invalid/pkg-1.0-py3-none-any.whl',
      sizeBytes: wheelBytes.length,
      sha256: sha256(wheelBytes),
      extractedFiles: files.map((file) => ({
        path: file.path,
        sizeBytes: file.bytes.length,
        sha256: sha256(file.bytes),
      })),
    }],
  };
  const downloads = [];
  const downloadFile = async (download, destination) => {
    downloads.push(download);
    const bytes = fs.readFileSync(wheelPath);
    assert.equal(sha256(bytes), download.sha256, 'fixture downloader verifies the pinned hash');
    fs.writeFileSync(destination, bytes);
  };
  return { lock, downloads, downloadFile };
}

test('stages the lock-pinned runtime under runtimes/parakeet-base/<adapter>/<digest>', async (t) => {
  const buildDir = makeTempDir(t);
  const { lock, downloads, downloadFile } = makeFixture(makeTempDir(t));

  const result = await stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });

  const expectedDir = path.join(buildDir, 'runtimes', 'parakeet-base', ADAPTER_ID, LOCK_DIGEST);
  assert.equal(result.dir, expectedDir);
  assert.equal(result.reused, false);
  assert.equal(result.fileCount, 2);
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].sha256, lock.wheels[0].sha256);
  assert.equal(fs.readFileSync(path.join(expectedDir, 'pkg', '__init__.py'), 'utf8'), 'VALUE = 1\n');
  assert.deepEqual(fs.readdirSync(path.dirname(expectedDir)), [LOCK_DIGEST], 'no staging leftovers');
});

test('reuses a matching tree without downloading again', async (t) => {
  const buildDir = makeTempDir(t);
  const { lock, downloads, downloadFile } = makeFixture(makeTempDir(t));
  await stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });

  const again = await stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });

  assert.equal(again.reused, true);
  assert.equal(downloads.length, 1);
});

test('replaces a tampered tree and removes stale adapters or digests', async (t) => {
  const buildDir = makeTempDir(t);
  const { lock, downloads, downloadFile } = makeFixture(makeTempDir(t));
  const first = await stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });
  fs.writeFileSync(path.join(first.dir, 'pkg', '__init__.py'), 'VALUE = 2\n');
  const stale = path.join(parakeetBaseRuntimeRoot(buildDir), 'parakeet-mlx-metal-v1', 'b'.repeat(64));
  fs.mkdirSync(stale, { recursive: true });

  const result = await stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });

  assert.equal(result.reused, false);
  assert.equal(downloads.length, 2);
  assert.equal(fs.readFileSync(path.join(result.dir, 'pkg', '__init__.py'), 'utf8'), 'VALUE = 1\n');
  assert.deepEqual(fs.readdirSync(parakeetBaseRuntimeRoot(buildDir)), [ADAPTER_ID]);
});

test('leaves the test suites of a wheel out, and replaces a tree that still has them', async (t) => {
  const buildDir = makeTempDir(t);
  const { lock, downloads, downloadFile } = makeFixture(makeTempDir(t), {
    pinnedEntries: ['pkg/tests/data/a.wav', 'pkg/sub/__init__.py', 'pkg/sub/tests/test_b.py', 'pkg/testing/tests.py']
      .map((name) => ({ path: name, bytes: Buffer.from(name) })),
  });
  const stage = () => stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });

  const { dir, fileCount } = await stage();
  assert.equal(fileCount, 4);
  assert.equal(fs.existsSync(path.join(dir, 'pkg', 'tests')), false);
  assert.equal(fs.existsSync(path.join(dir, 'pkg', 'sub', 'tests')), false);
  assert.equal(fs.existsSync(path.join(dir, 'pkg', 'testing', 'tests.py')), true);
  assert.equal((await stage()).reused, true);

  fs.mkdirSync(path.join(dir, 'pkg', 'tests', 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pkg', 'tests', 'data', 'a.wav'), 'pkg/tests/data/a.wav');
  assert.equal((await stage()).reused, false);
  assert.equal(downloads.length, 2);
  assert.equal(fs.existsSync(path.join(dir, 'pkg', 'tests')), false);
});

test('refuses a wheel whose test file differs from the lock', async (t) => {
  const { lock, downloadFile } = makeFixture(makeTempDir(t), { pinnedEntries: [{ path: 'pkg/tests/a.py', bytes: Buffer.from('a') }] });
  lock.wheels[0].extractedFiles.at(-1).sha256 = 'b'.repeat(64);
  await assert.rejects(stageParakeetBaseRuntime({ buildDir: makeTempDir(t), lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} }));
});

test('refuses a wheel that extracts files outside the lock', async (t) => {
  const buildDir = makeTempDir(t);
  const { lock, downloadFile } = makeFixture(makeTempDir(t), {
    extraEntries: [{ path: 'pkg/unpinned.py', bytes: Buffer.from('x') }],
  });

  await assert.rejects(
    stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} }),
    (error) => error.code === 'PARAKEET_RUNTIME_INVALID',
  );
  assert.equal(fs.existsSync(path.join(parakeetBaseRuntimeRoot(buildDir), ADAPTER_ID, LOCK_DIGEST)), false);
});

test('refuses a wheel with a path-traversal entry', async (t) => {
  const buildDir = makeTempDir(t);
  const { lock, downloadFile } = makeFixture(makeTempDir(t), {
    extraEntries: [{ path: '../escape.py', bytes: Buffer.from('x') }],
  });

  await assert.rejects(stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} }));
  assert.equal(fs.existsSync(path.join(buildDir, 'runtimes', 'escape.py')), false);
  assert.equal(fs.existsSync(path.join(parakeetBaseRuntimeRoot(buildDir), ADAPTER_ID, LOCK_DIGEST)), false);
});

test('resolves the base adapter per supported build host and refuses others', () => {
  assert.equal(resolveBuildBaseAdapter({ platform: 'linux', arch: 'x64' }), 'parakeet-onnx-linux-cpu-v1');
  assert.equal(resolveBuildBaseAdapter({ platform: 'win32', arch: 'x64' }), 'parakeet-onnx-win-cpu-v1');
  assert.equal(resolveBuildBaseAdapter({ platform: 'darwin', arch: 'arm64' }), 'parakeet-mlx-metal-v1');
  assert.throws(() => resolveBuildBaseAdapter({ platform: 'linux', arch: 'arm64' }));
});

test('direct installers package the base runtime; the Store config does not', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  const expected = { from: 'build/resources/runtimes/parakeet-base', to: 'runtimes/parakeet-base', filter: ['**/*'] };
  for (const platform of ['win', 'linux', 'mac']) {
    assert.deepEqual(
      (pkg.build[platform].extraResources || []).filter((entry) => entry.to === 'runtimes/parakeet-base'),
      [expected],
      `${platform} packages the base runtime`,
    );
  }
  const topLevel = (pkg.build.extraResources || []).map((entry) => entry.to);
  assert.equal(topLevel.includes('runtimes/parakeet-base'), false, 'not top-level, so the MSIX win override drops it');
});

test('staged runtime enforces non-world-writable POSIX permissions and repairs 0666 trees', {
  skip: process.platform === 'win32' ? 'Windows has no POSIX permissions' : false,
}, async (t) => {
  const buildDir = makeTempDir(t);
  const { lock, downloads, downloadFile } = makeFixture(makeTempDir(t));
  const first = await stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });
  const pyFile = path.join(first.dir, 'pkg', '__init__.py');
  assert.equal(fs.lstatSync(pyFile).mode & 0o022, 0, 'regular extracted files must not be group/world writable');
  assert.equal(fs.lstatSync(path.join(first.dir, 'pkg')).mode & 0o022, 0, 'extracted directories must not be group/world writable');

  // Simulate an existing pre-fix 0666 tree: must be re-staged and repaired.
  fs.chmodSync(pyFile, 0o666);
  const repaired = await stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });
  assert.equal(repaired.reused, false);
  assert.equal(downloads.length, 2);
  assert.equal(fs.lstatSync(pyFile).mode & 0o022, 0);
});

test('refuses symlinked reuse, handles stray file at root, preserves prior tree on download error, and validates lock/segments', async (t) => {
  const buildDir = makeTempDir(t);
  const { lock, downloadFile } = makeFixture(makeTempDir(t));
  const first = await stageParakeetBaseRuntime({ buildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });

  // Download failure during a re-stage must not destroy the previously staged valid tree.
  fs.writeFileSync(path.join(first.dir, 'pkg', '__init__.py'), 'TAMPERED\n');
  await assert.rejects(
    stageParakeetBaseRuntime({
      buildDir,
      lock,
      adapterId: ADAPTER_ID,
      downloadFile: async () => { throw new Error('network down'); },
      log: () => {},
    }),
    /network down/,
  );
  assert.equal(fs.existsSync(first.dir), true, 'prior tree kept until new staging succeeds');

  // Stray regular file at root does not throw ENOTDIR; it is cleanly replaced.
  const strayBuildDir = makeTempDir(t);
  const strayRoot = parakeetBaseRuntimeRoot(strayBuildDir);
  fs.mkdirSync(path.dirname(strayRoot), { recursive: true });
  fs.writeFileSync(strayRoot, 'not-a-dir');
  const recovered = await stageParakeetBaseRuntime({ buildDir: strayBuildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });
  assert.equal(recovered.reused, false);
  assert.equal(fs.lstatSync(recovered.dir).isDirectory(), true);

  // Symlinked target directory is never accepted as reused.
  if (process.platform !== 'win32') {
    const linkBuildDir = makeTempDir(t);
    const linkAdapterDir = path.join(parakeetBaseRuntimeRoot(linkBuildDir), ADAPTER_ID);
    fs.mkdirSync(linkAdapterDir, { recursive: true });
    fs.symlinkSync(recovered.dir, path.join(linkAdapterDir, LOCK_DIGEST));
    const replaced = await stageParakeetBaseRuntime({ buildDir: linkBuildDir, lock, adapterId: ADAPTER_ID, downloadFile, log: () => {} });
    assert.equal(replaced.reused, false);
    assert.equal(fs.lstatSync(replaced.dir).isSymbolicLink(), false);
  }

  // Empty wheel lock and unsafe adapterId/lockDigest are refused.
  await assert.rejects(
    stageParakeetBaseRuntime({ buildDir, lock: { ...lock, wheels: [] }, adapterId: ADAPTER_ID, downloadFile, log: () => {} }),
    /no pinned wheel files/,
  );
  await assert.rejects(
    stageParakeetBaseRuntime({ buildDir, lock, adapterId: '../escape', downloadFile, log: () => {} }),
    /Invalid Parakeet base runtime/,
  );
});
