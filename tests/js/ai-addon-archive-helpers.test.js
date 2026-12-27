const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const {
  isZipSymlinkEntry,
  validateZipEntries,
  validateTarListing,
  resolvePreferredTarExecutable,
} = require('../../src/ai-addon-archive-helpers');
const { runArchiveExtractionInWorker, extractRuntimeArchive, extractTarGzArchive } = require('../../src/ai-addon/archive-install');

test('validateZipEntries rejects symlink entries', () => {
  const destinationDir = path.join(os.tmpdir(), 'avanevis-zip-test');
  const zip = {
    getEntries: () => ([
      {
        entryName: 'link',
        header: { attr: (0o120777 << 16) | 0o777 },
      },
    ]),
  };

  assert.throws(
    () => validateZipEntries(zip, destinationDir),
    /unsafe symlink entry/,
  );
});

test('isZipSymlinkEntry detects unix symlink mode bits', () => {
  assert.equal(
    isZipSymlinkEntry({ header: { attr: (0o120644 << 16) | 0o644 } }),
    true,
  );
  assert.equal(
    isZipSymlinkEntry({ header: { attr: (0o100644 << 16) | 0o644 } }),
    false,
  );
});

test('resolvePreferredTarExecutable uses System32 tar on packaged Windows', () => {
  assert.equal(
    resolvePreferredTarExecutable({
      platform: 'win32',
      env: { AVANEVIS_PACKAGED: '1', SystemRoot: 'D:\\Windows' },
      existsSync: () => false,
    }),
    path.join('D:\\Windows', 'System32', 'tar.exe'),
  );
});

test('resolvePreferredTarExecutable default args honor process.env.AVANEVIS_PACKAGED', () => {
  const previousPackaged = process.env.AVANEVIS_PACKAGED;
  const previousSystemRoot = process.env.SystemRoot;
  try {
    process.env.AVANEVIS_PACKAGED = '1';
    process.env.SystemRoot = 'F:\\Windows';
    assert.equal(
      resolvePreferredTarExecutable({
        platform: 'win32',
        existsSync: () => false,
      }),
      path.join('F:\\Windows', 'System32', 'tar.exe'),
    );
  } finally {
    if (previousPackaged === undefined) {
      delete process.env.AVANEVIS_PACKAGED;
    } else {
      process.env.AVANEVIS_PACKAGED = previousPackaged;
    }
    if (previousSystemRoot === undefined) {
      delete process.env.SystemRoot;
    } else {
      process.env.SystemRoot = previousSystemRoot;
    }
  }
});

test('archive worker cancellation terminates extraction and rejects promptly', async () => {
  const controller = new AbortController();
  const worker = new EventEmitter();
  worker.terminated = 0;
  worker.terminate = async () => {
    worker.terminated += 1;
    return 0;
  };
  const extraction = runArchiveExtractionInWorker(
    'unused-worker.js',
    { archivePath: 'archive.zip', destinationDir: 'destination' },
    'Test archive',
    controller.signal,
    () => worker,
  );

  controller.abort();

  await assert.rejects(extraction, (error) => (
    error.name === 'AbortError' && error.code === 'AI_ADDON_SETUP_CANCELLED'
  ));
  assert.equal(worker.terminated, 1);
});

/** One entry of a tar file, as bytes. `type` is the number of the tar format: 0 file, 1 hard link, 3 device. */
function tarEntry({ name, type = '0', link = '', text = '', time = 1589100000 }) {
  const header = Buffer.alloc(512);
  const octal = (value, size) => `${value.toString(8).padStart(size - 1, '0')}\0`;
  header.write(name, 0);
  header.write(octal(0o644, 8), 100);
  for (const at of [108, 116]) header.write(octal(0, 8), at);
  header.write(octal(text.length, 12), 124);
  header.write(octal(time, 12), 136);
  header.write('        ', 148);
  header.write(type, 156);
  header.write(link, 157);
  header.write('ustar\u000000', 257, 'latin1');
  if (type === '3') for (const at of [329, 337]) header.write(octal(1, 8), at);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  const body = Buffer.alloc(Math.ceil(text.length / 512) * 512);
  body.write(text);
  return Buffer.concat([header, body]);
}

function writeTarGz(t, entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-tar-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = path.join(dir, 'runtime.tar.gz');
  fs.writeFileSync(archive, zlib.gzipSync(Buffer.concat([...entries.map(tarEntry), Buffer.alloc(1024)])));
  return { dir, archive, destination: path.join(dir, 'out', 'runtime') };
}

const good = { name: 'bin/llama-cli', text: 'runtime' };

test('an archive with an entry that is not a plain file inside the folder is refused before anything is unpacked', async (t) => {
  for (const [bad, expected] of [
    [{ name: '../escape', text: 'x' }, /path traversal/],
    [{ name: 'bin/copy', type: '1', link: 'bin/llama-cli' }, /unsupported file type/],
    [{ name: 'bin/outside', type: '1', link: '/etc/hosts' }, /unsupported file type|absolute/],
    [{ name: 'bin/device', type: '3' }, /unsupported file type/],
  ]) {
    const { dir, archive, destination } = writeTarGz(t, [good, bad]);
    await assert.rejects(extractRuntimeArchive(archive, destination, 'tar.gz'), expected, bad.name);
    assert.deepEqual(fs.readdirSync(destination), [], bad.name);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'out')), ['runtime'], bad.name);
  }
});

test('an archive is unpacked in every language of the system', async (t) => {
  const before = process.env.LC_ALL;
  t.after(() => { if (before === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = before; });
  process.env.LC_ALL = 'de_DE.UTF-8';
  // May 2020: an old file is listed with its year, and May has another name in German.
  const { archive, destination } = writeTarGz(t, [good]);
  await extractRuntimeArchive(archive, destination, 'tar.gz');
  assert.equal(fs.readFileSync(path.join(destination, 'bin', 'llama-cli'), 'utf8'), 'runtime');
  fs.rmSync(destination, { recursive: true });
  await extractTarGzArchive(archive, destination);
  assert.equal(fs.readFileSync(path.join(destination, 'bin', 'llama-cli'), 'utf8'), 'runtime');
});

test('a hard link in the list of the macOS and Windows tar is refused', () => {
  assert.throws(
    () => validateTarListing('-rw-r--r--  0 user group 0 May 10 2020 a/x link to /etc/passwd\n', '/tmp/runtime'),
    /unsupported file type/,
  );
});
