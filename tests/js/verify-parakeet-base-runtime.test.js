'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  assertParakeetBaseRuntime,
  isMachOExemptPath,
  isMachOFile,
  parseCliArgs,
} = require('../../scripts/verify-parakeet-base-runtime');

const FAKE_DIGEST = 'a'.repeat(64);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeFakeLock(adapterId, entries) {
  return {
    adapterId,
    lockDigest: FAKE_DIGEST,
    wheels: [
      {
        fileName: 'fake-1.0.0.whl',
        extractedFiles: entries.map((entry) => ({
          path: entry.path,
          sizeBytes: entry.content.length,
          sha256: sha256(entry.content),
        })),
      },
    ],
  };
}

function writeTree(resourcesRoot, adapterId, digest, entries) {
  const runtimeDir = path.join(resourcesRoot, 'runtimes', 'parakeet-base', adapterId, digest);
  fs.mkdirSync(runtimeDir, { recursive: true });
  for (const entry of entries) {
    const dest = path.join(runtimeDir, ...entry.path.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, entry.content);
  }
  return runtimeDir;
}

test('a package without the test suites of the wheels passes, and one with them fails', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pb-tests-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const adapterId = 'parakeet-mlx-metal-v1';
  const shipped = [{ path: 'scipy/__init__.py', content: Buffer.from('x') }];
  const suite = [{ path: 'scipy/io/tests/data/a.wav', content: Buffer.from('y') }];
  const check = () => assertParakeetBaseRuntime(root, {
    platform: 'darwin', arch: 'arm64', adapterId, lock: makeFakeLock(adapterId, [...shipped, ...suite]),
  });
  writeTree(root, adapterId, FAKE_DIGEST, shipped);
  assert.equal(check().fileCount, 1);
  writeTree(root, adapterId, FAKE_DIGEST, suite);
  assert.throws(check, /unexpected/);
});

test('verify-parakeet-base-runtime validates Windows base runtime exact tree, sizes, and SHA-256', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pb-win-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const files = [
    { path: 'onnx_asr/__init__.py', content: Buffer.from('# onnx_asr\n') },
    { path: 'onnx_asr/loader.py', content: Buffer.from('def load(): pass\n') },
  ];
  const lock = makeFakeLock('parakeet-onnx-win-cpu-v1', files);
  const runtimeDir = writeTree(root, 'parakeet-onnx-win-cpu-v1', FAKE_DIGEST, files);

  const ok = assertParakeetBaseRuntime(root, {
    platform: 'win32',
    arch: 'x64',
    adapterId: 'parakeet-onnx-win-cpu-v1',
    lock,
  });
  assert.equal(ok.fileCount, 2);
  assert.equal(ok.hashedFileCount, 2);
  assert.equal(ok.signedMachOCount, 0);

  // Tampering a byte fails SHA-256 check
  fs.writeFileSync(path.join(runtimeDir, 'onnx_asr', '__init__.py'), Buffer.from('# TAMPERED\n'));
  assert.throws(
    () => assertParakeetBaseRuntime(root, { platform: 'win32', arch: 'x64', adapterId: 'parakeet-onnx-win-cpu-v1', lock }),
    /SHA-256|size/i,
  );
  fs.writeFileSync(path.join(runtimeDir, 'onnx_asr', '__init__.py'), files[0].content);

  // Adding an unexpected file fails
  fs.writeFileSync(path.join(runtimeDir, 'extra.txt'), 'nope');
  assert.throws(
    () => assertParakeetBaseRuntime(root, { platform: 'win32', arch: 'x64', adapterId: 'parakeet-onnx-win-cpu-v1', lock }),
    /unexpected file/i,
  );
  fs.rmSync(path.join(runtimeDir, 'extra.txt'));

  // Symlink inside runtime tree fails
  fs.symlinkSync(path.join(runtimeDir, 'onnx_asr', '__init__.py'), path.join(runtimeDir, 'link.py'));
  assert.throws(
    () => assertParakeetBaseRuntime(root, { platform: 'win32', arch: 'x64', adapterId: 'parakeet-onnx-win-cpu-v1', lock }),
    /link|symlink/i,
  );
});

test('verify-parakeet-base-runtime validates macOS base runtime with codesigned Mach-O exemption and strict non-Mach-O hashing', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pb-mac-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Valid 32-byte Mach-O 64-bit little-endian header (0xcffaedfe)
  const origMachO = Buffer.alloc(32, 0);
  origMachO.writeUInt32BE(0xcffaedfe, 0);
  const signedMachO = Buffer.concat([origMachO, Buffer.from('CODESIGN-BLOB')]);
  const pyFile = Buffer.from('import mlx\n');

  const files = [
    { path: 'parakeet_mlx/__init__.py', content: pyFile },
    { path: 'mlx/lib/libmlx.dylib', content: origMachO },
  ];
  const lock = makeFakeLock('parakeet-mlx-metal-v1', files);
  const runtimeDir = writeTree(root, 'parakeet-mlx-metal-v1', FAKE_DIGEST, files);

  assert.equal(isMachOExemptPath('mlx/lib/libmlx.dylib'), true);
  assert.equal(isMachOExemptPath('mlx/core.cpython-314-darwin.so'), true);
  assert.equal(isMachOExemptPath('parakeet_mlx/__init__.py'), false);
  assert.equal(isMachOExemptPath('mlx/lib/mlx.metallib'), false);
  assert.equal(isMachOFile(path.join(runtimeDir, 'mlx', 'lib', 'libmlx.dylib')), true);
  assert.equal(isMachOFile(path.join(runtimeDir, 'parakeet_mlx', '__init__.py')), false);

  // Simulate macOS codesigning rewriting the Mach-O binary
  fs.writeFileSync(path.join(runtimeDir, 'mlx', 'lib', 'libmlx.dylib'), signedMachO);

  const ok = assertParakeetBaseRuntime(root, {
    platform: 'darwin',
    arch: 'arm64',
    adapterId: 'parakeet-mlx-metal-v1',
    lock,
    allowSignedMachO: true,
    signatureProblem: () => null,
  });
  assert.equal(ok.fileCount, 2);
  assert.equal(ok.hashedFileCount, 1);
  assert.equal(ok.signedMachOCount, 1);

  // Truncated 4-byte Mach-O magic in .dylib must NOT pass exemption
  fs.writeFileSync(path.join(runtimeDir, 'mlx', 'lib', 'libmlx.dylib'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
  assert.equal(isMachOFile(path.join(runtimeDir, 'mlx', 'lib', 'libmlx.dylib')), false);
  assert.throws(
    () => assertParakeetBaseRuntime(root, { platform: 'darwin', arch: 'arm64', adapterId: 'parakeet-mlx-metal-v1', lock, allowSignedMachO: true, signatureProblem: () => null }),
    /SHA-256|size/i,
  );
  fs.writeFileSync(path.join(runtimeDir, 'mlx', 'lib', 'libmlx.dylib'), signedMachO);

  // Tampering a non-Mach-O Python file with a valid 32-byte Mach-O header MUST fail closed (no bypass!)
  fs.writeFileSync(path.join(runtimeDir, 'parakeet_mlx', '__init__.py'), signedMachO);
  assert.throws(
    () => assertParakeetBaseRuntime(root, { platform: 'darwin', arch: 'arm64', adapterId: 'parakeet-mlx-metal-v1', lock, allowSignedMachO: true, signatureProblem: () => null }),
    /SHA-256|size/i,
  );

  // Tampering a non-Mach-O Python file with plain text still fails closed
  fs.writeFileSync(path.join(runtimeDir, 'parakeet_mlx', '__init__.py'), Buffer.from('import bad\n'));
  assert.throws(
    () => assertParakeetBaseRuntime(root, { platform: 'darwin', arch: 'arm64', adapterId: 'parakeet-mlx-metal-v1', lock, allowSignedMachO: true, signatureProblem: () => null }),
    /SHA-256|size/i,
  );

  // CLI arg parser fails fast on unknown flags or missing option values
  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown CLI argument/i);
  assert.throws(() => parseCliArgs(['--resources']), /Missing value/i);
  assert.throws(() => parseCliArgs(['--platform', '--arch', 'arm64']), /Missing value/i);
});

test('a library whose signature does not fit its bytes fails the macOS check', {
  skip: process.platform === 'darwin' ? false : 'only macOS can check a signature',
}, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pb-sign-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const adapterId = 'parakeet-mlx-metal-v1';
  const files = [{ path: 'mlx/lib/libmlx.dylib', content: Buffer.from('the unsigned file of the wheel') }];
  const lock = makeFakeLock(adapterId, files);
  const library = path.join(writeTree(root, adapterId, FAKE_DIGEST, files), 'mlx', 'lib', 'libmlx.dylib');
  const check = () => assertParakeetBaseRuntime(root, { platform: 'darwin', arch: 'arm64', adapterId, lock });

  // Any signed program of the system will do: it has the right first bytes and a signature.
  fs.copyFileSync('/usr/bin/true', library);
  assert.equal(check().signedMachOCount, 1);
  fs.truncateSync(library, 4096);
  assert.throws(check, /no valid signature: mlx\/lib\/libmlx\.dylib/);
});

test('macOS and Windows packaging verifiers invoke verify-parakeet-base-runtime.js', () => {
  const macScript = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'verify-macos-packaged-app.sh'), 'utf8');
  assert.match(macScript, /verify-parakeet-base-runtime\.js/);
  assert.match(macScript, /--platform darwin/);
  assert.match(macScript, /--arch arm64/);

  const winScript = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'verify-windows-installer.ps1'), 'utf8');
  assert.match(winScript, /verify-parakeet-base-runtime\.js/);
  assert.match(winScript, /--platform win32/);
  assert.match(winScript, /--arch x64/);
});
