'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { isBuildDownloadUrl } = require('../../build/build-download');
const { getCargoEnv, getSourceDownloads, getTinyAsrCliInputs, prepareSource } = require('../../build/tinyasr-cli');
const { verifyTinyAsrPackaging } = require('../../scripts/verify-tinyasr-packaging');
const { inspectPackagedTinyAsrCli, writeTinyAsrIntegrityManifest } = require('../../src/ai-addon/tinyasr-cli-integrity');
const { stageTinyAsrFixture, writeWindowsProgram } = require('./tinyasr-cli-fixture');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-tinyasr-build-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const CONTENTS = { 'Cargo.toml': '[package]\n', 'src/lib.rs': '// code\n' };
const MADE_UP = {
  repository: 'someone/project',
  revision: '0'.repeat(40),
  files: Object.fromEntries(Object.entries(CONTENTS).map(([file, text]) => [file, crypto.createHash('sha256').update(text).digest('hex')])),
};

test('the source of TinyASR comes at one commit, from an allowed host, with a checksum for every file', () => {
  const downloads = getSourceDownloads();
  assert.equal(downloads.length, 24);
  for (const { url, sha256 } of downloads) {
    assert.ok(isBuildDownloadUrl(url), url);
    assert.match(url, /\/[0-9a-f]{40}\//);
    assert.match(sha256, /^[0-9a-f]{64}$/);
  }
});

test('the source is fetched once, and again when a file was changed, added or taken away', async (t) => {
  const dir = path.join(tempDir(t), 'vendor', 'tinyasr');
  let fetched = 0;
  const download = async ({ file }, destination) => {
    fetched += 1;
    fs.writeFileSync(destination, CONTENTS[file]);
  };
  const prepare = () => prepareSource({ dir, source: MADE_UP, download });
  await prepare();
  assert.equal(fetched, 2);
  await prepare();
  assert.equal(fetched, 2);
  for (const change of [
    () => fs.appendFileSync(path.join(dir, 'src', 'lib.rs'), '// more\n'),
    // Cargo would run this one.
    () => fs.writeFileSync(path.join(dir, 'build.rs'), 'fn main() {}'),
    () => fs.rmSync(path.join(dir, 'Cargo.toml')),
  ]) {
    change();
    fetched = 0;
    await prepare();
    assert.equal(fetched, 2);
    assert.deepEqual(fs.readdirSync(dir, { recursive: true }).toSorted(), ['Cargo.toml', 'src', path.join('src', 'lib.rs')]);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(dir)), ['tinyasr']);
});

test('a virus scanner that holds the new source for a moment does not stop the build', async (t) => {
  const dir = path.join(tempDir(t), 'vendor', 'tinyasr');
  const rename = fs.renameSync;
  let refusals = 2;
  t.mock.method(fs, 'renameSync', (from, to) => {
    refusals -= 1;
    if (refusals >= 0) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    rename(from, to);
  });
  await prepareSource({ dir, source: MADE_UP, download: async ({ file }, destination) => fs.writeFileSync(destination, CONTENTS[file]) });
  assert.deepEqual(fs.readdirSync(path.dirname(dir)), ['tinyasr']);
  assert.ok(fs.existsSync(path.join(dir, 'Cargo.toml')));
});

test('a failed download gets more tries, and wrong source is never put in place', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const dir = path.join(tempDir(t), 'vendor', 'tinyasr');
  const wait = async () => {};
  let failures = 3;
  await prepareSource({
    dir,
    source: MADE_UP,
    wait,
    download: async ({ file }, destination) => {
      if (failures-- > 0) throw new Error('HTTP 429');
      fs.writeFileSync(destination, CONTENTS[file]);
    },
  });
  fs.rmSync(dir, { recursive: true });
  await assert.rejects(prepareSource({ dir, source: MADE_UP, wait, download: async () => { throw new Error('HTTP 429'); } }), /HTTP 429/);
  await assert.rejects(prepareSource({ dir, source: MADE_UP, wait, download: async (_entry, destination) => fs.writeFileSync(destination, 'other') }), /not the one in tinyasr-source\.json/);
  assert.deepEqual(fs.readdirSync(path.dirname(dir)), []);
});

test('settings of whoever builds cannot make a program for their own processor only', () => {
  const env = getCargoEnv({ PATH: '/bin', RUSTFLAGS: '-C target-cpu=native', CARGO_ENCODED_RUSTFLAGS: '-Ctarget-cpu=native', CARGO_BUILD_RUSTFLAGS: 'x' }, 'darwin');
  assert.equal(env.PATH, '/bin');
  assert.equal(env.MACOSX_DEPLOYMENT_TARGET, '15.0');
  assert.doesNotMatch(JSON.stringify(env), /native,|target-cpu/);
  assert.equal(env.RUSTFLAGS, undefined);
  assert.match(env.CARGO_ENCODED_RUSTFLAGS, /^--remap-path-prefix=/);
});

test('a changed source file or pin makes the prepared program stale', () => {
  const inputs = Object.keys(getTinyAsrCliInputs());
  for (const file of ['Cargo.lock', 'rust-toolchain.toml', 'src/main.rs', 'src/wav.rs', 'tinyasr-source.json']) assert.ok(inputs.includes(file), file);
});

test('a packaged program is refused when it is missing, changed, for another system or without its pin', (t) => {
  const resourcesPath = tempDir(t);
  const binDir = path.join(resourcesPath, 'bin');
  fs.mkdirSync(binDir);
  const cli = path.join(binDir, 'tinyasr-cli.exe');
  const reason = () => inspectPackagedTinyAsrCli({ platform: 'win32', resourcesPath }).reason;
  assert.equal(reason(), 'missing');
  writeWindowsProgram(cli, 'built');
  assert.equal(reason(), 'missing-pin');
  writeTinyAsrIntegrityManifest(binDir, 'win32');
  assert.equal(reason(), null);
  // Signing changes the bytes.
  writeWindowsProgram(cli, 'signed');
  assert.equal(reason(), 'checksum-mismatch');
  writeTinyAsrIntegrityManifest(binDir, 'win32');
  assert.equal(reason(), null);
  fs.writeFileSync(cli, 'no program at all, but long enough to have the headers that are looked at in the check');
  assert.equal(reason(), 'wrong-program');
  assert.throws(() => writeTinyAsrIntegrityManifest(binDir, 'win32'), /tinyasr-cli is not a Windows PE/);
});

test('the package check starts the program and wants its own answer', (t) => {
  const resourcesPath = tempDir(t);
  stageTinyAsrFixture(path.join(resourcesPath, 'bin'), 'win32');
  const verify = (result) => verifyTinyAsrPackaging(resourcesPath, { platform: 'win32', run: () => result });
  const answer = '{"success":false,"code":"usage","error":"usage: ..."}\n';
  assert.match(verify({ status: 2, stdout: answer }), /tinyasr-cli\.exe$/);
  assert.throws(() => verify({ status: 0xC0000135, stdout: '', stderr: '' }), /does not start/);
  assert.throws(() => verify({ status: null, stdout: '', stderr: '', error: new Error('spawn EACCES') }), /EACCES/);
  assert.throws(() => verify({ status: 0, stdout: answer }), /does not start/);
});
