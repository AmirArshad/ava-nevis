'use strict';

// Zips are written here byte by byte, so what the zip library refuses is tested with archives it
// would never write itself.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

const { openSafeZip } = require('../../build/archive-entries');
const { extractRuntimeArchive } = require('../../src/ai-addon/archive-install');

const UNIX = 3 << 8;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-zip-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Entries are { name, contents, mode, sharesDataOf }. The last one lists the data of an earlier entry again. */
function zipBytes(entries) {
  const locals = [];
  const central = [];
  const offsets = [];
  let position = 0;
  entries.forEach(({ name, contents = '', mode = 0o100644, sharesDataOf }, index) => {
    const source = Buffer.from(sharesDataOf === undefined ? contents : entries[sharesDataOf].contents);
    const data = zlib.deflateRawSync(source);
    const nameBytes = Buffer.from(name);
    // From "version needed" to "extra length", which both headers share.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(8, 4);
    common.writeUInt16LE(0x5c21, 8);
    common.writeUInt32LE(zlib.crc32(source), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(source.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    offsets[index] = sharesDataOf === undefined ? position : offsets[sharesDataOf];
    if (sharesDataOf === undefined) {
      locals.push(Buffer.from('PK\x03\x04', 'latin1'), common, nameBytes, data);
      position += 4 + common.length + nameBytes.length + data.length;
    }
    const start = Buffer.alloc(6);
    start.write('PK\x01\x02', 'latin1');
    start.writeUInt16LE(UNIX | 20, 4);
    const end = Buffer.alloc(14);
    end.writeUInt32LE((mode << 16) >>> 0, 6);
    end.writeUInt32LE(offsets[index], 10);
    central.push(start, common, end, nameBytes);
  });
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(position, 16);
  return Buffer.concat([...locals, directory, end]);
}

test('an unpacked program can be changed by its owner only, whatever the archive asks for', {
  skip: process.platform === 'win32' && 'Windows has no such permissions',
}, async (t) => {
  const dir = tempDir(t);
  const archive = path.join(dir, 'runtime.zip');
  fs.writeFileSync(archive, zipBytes([
    { name: 'bin/', mode: 0o040777 },
    { name: 'bin/llama-server', contents: 'program', mode: 0o106777 },
    { name: 'lib/deep/libllama.so', contents: 'library', mode: 0o100666 },
  ]));
  const previous = process.umask(0o022);
  t.after(() => process.umask(previous));

  const out = path.join(dir, 'out');
  await extractRuntimeArchive(archive, out, 'zip');

  const mode = (name) => (fs.statSync(path.join(out, name)).mode & 0o7777).toString(8);
  assert.equal(fs.readFileSync(path.join(out, 'bin', 'llama-server'), 'utf8'), 'program');
  assert.deepEqual(
    ['bin', 'bin/llama-server', 'lib/deep', 'lib/deep/libllama.so'].map(mode),
    ['755', '644', '755', '644'],
  );
});

test('an archive that can be read in two ways or leaves its folder is refused before anything is written', async (t) => {
  const dir = tempDir(t);
  const good = { name: 'bin/tool.exe', contents: 'good' };
  const contradicting = zipBytes([good, { name: 'bin/other.exe', contents: 'other' }]);
  contradicting.writeUInt16LE(1, contradicting.length - 22 + 8);
  const cases = {
    'two entries that share their data': [
      zipBytes([{ name: 'a.bin', contents: 'x'.repeat(4096) }, { name: 'b.bin', sharesDataOf: 0 }]), /overlaps other data/,
    ],
    'one file under two spellings': [zipBytes([good, { name: 'bin/./tool.exe', contents: 'bad' }]), /Duplicate entry name/],
    'two different entry counts': [contradicting, /Ambiguous archive/],
    'a parent folder': [zipBytes([good, { name: '../escape.exe', contents: 'bad' }]), /unsafe path traversal|Refusing unsafe/],
    'a parent folder further in': [zipBytes([good, { name: 'bin/../../escape.exe', contents: 'bad' }]), /unsafe path traversal|Refusing unsafe/],
    'a link': [zipBytes([good, { name: 'bin/link.exe', contents: '../../escape.exe', mode: 0o120777 }]), /link/],
  };
  const archive = path.join(dir, 'archive.zip');
  for (const [name, [bytes, message]] of Object.entries(cases)) {
    await t.test(name, async () => {
      const out = fs.mkdtempSync(path.join(dir, 'out-'));
      fs.writeFileSync(archive, bytes);
      await assert.rejects(extractRuntimeArchive(archive, out, 'zip'), message);
      assert.throws(() => openSafeZip(archive), message);
      assert.deepEqual(fs.readdirSync(out), []);
      assert.equal(fs.existsSync(path.join(dir, 'escape.exe')), false);
    });
  }
  // The same writer without the fault is accepted, so the refusals above are about the fault.
  const out = path.join(dir, 'out');
  fs.writeFileSync(archive, zipBytes([good]));
  await extractRuntimeArchive(archive, out, 'zip');
  assert.equal(fs.readFileSync(path.join(out, 'bin', 'tool.exe'), 'utf8'), 'good');
});
