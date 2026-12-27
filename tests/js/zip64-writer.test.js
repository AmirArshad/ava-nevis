'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { Writable } = require('node:stream');
const { execFileSync } = require('node:child_process');

const {
  createZip64Writer,
  normalizeZipEntryName,
  shouldCompressEntry,
  buildCentralDirectoryHeader,
  buildZip64EocdBuffers,
  METHOD_STORE,
  METHOD_DEFLATE,
} = require('../../src/main/zip64-writer');

function makeTempDir(prefix = 'avanevis-zip64-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getPythonCommand() {
  for (const candidate of ['python3', 'python']) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch (_) {
      // Try next candidate.
    }
  }
  throw new Error('Python 3 is required for cross-tool ZIP64 verification.');
}

function inspectZipWithPython(zipPath) {
  const python = getPythonCommand();
  const script = [
    'import hashlib, json, sys, zipfile',
    'zip_path = sys.argv[1]',
    'with zipfile.ZipFile(zip_path, "r") as zf:',
    '    bad = zf.testzip()',
    '    entries = []',
    '    for info in zf.infolist():',
    '        data = zf.read(info.filename)',
    '        entries.append({',
    '            "filename": info.filename,',
    '            "compress_type": info.compress_type,',
    '            "file_size": info.file_size,',
    '            "compress_size": info.compress_size,',
    '            "crc": info.CRC,',
    '            "sha256": hashlib.sha256(data).hexdigest(),',
    '            "text": data.decode("utf-8") if info.filename.endswith((".txt", ".json", ".md")) else None,',
    '        })',
    '    print(json.dumps({"bad": bad, "entries": entries}))',
  ].join('\n');
  const stdout = execFileSync(python, ['-c', script, zipPath], { encoding: 'utf8' });
  return JSON.parse(stdout);
}

test('normalizeZipEntryName normalizes slashes and rejects Zip Slip and unsafe paths', () => {
  assert.equal(normalizeZipEntryName('recordings/meeting_1.opus'), 'recordings/meeting_1.opus');
  assert.equal(normalizeZipEntryName('recordings\\sub\\file.md'), 'recordings/sub/file.md');

  const invalid = [
    '',
    '../escape.txt',
    'recordings/../../etc/passwd',
    '/etc/passwd',
    '\\windows\\system32',
    'C:\\Users\\alice\\file.txt',
    'D:/secret.md',
    'recordings/./file.txt',
    'recordings//file.txt',
    'recordings/',
    'recordings/bad\0name.txt',
    'recordings/tab\tname.txt',
    'recordings/newline\nname.txt',
    'recordings/cr\rname.txt',
    'recordings/esc\x1bname.txt',
    'recordings/del\x7fname.txt',
    `${'a'.repeat(0x10000)}`,
    `${'é'.repeat(0x8000)}`, // 0x8000 * 2 = 65536 UTF-8 bytes > 0xffff
  ];
  for (const candidate of invalid) {
    assert.throws(() => normalizeZipEntryName(candidate), /Invalid ZIP entry name|non-empty/);
  }

  // Exact 0xffff UTF-8 byte boundary is allowed
  const maxAllowed = 'a'.repeat(0xffff);
  assert.equal(normalizeZipEntryName(maxAllowed), maxAllowed);
});

test('shouldCompressEntry defaults to STORE for compressed audio and DEFLATE for text/JSON/WAV', () => {
  for (const name of ['a.opus', 'b.mp3', 'c.m4a', 'd.ogg', 'e.aac', 'f.flac', 'g.zip']) {
    assert.equal(shouldCompressEntry(name), false, `${name} should use STORE`);
  }
  for (const name of ['a.txt', 'b.md', 'c.json', 'd.wav']) {
    assert.equal(shouldCompressEntry(name), true, `${name} should use DEFLATE`);
  }
  assert.equal(shouldCompressEntry('a.opus', true), true);
  assert.equal(shouldCompressEntry('a.txt', false), false);
});

test('streams STORE and DEFLATE entries with UTF-8 names, accurate CRC32/SHA-256, and Python zipfile.testzip() pass', async (t) => {
  const tempDir = makeTempDir();
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const opusPath = path.join(tempDir, 'sample.opus');
  const opusBytes = crypto.randomBytes(128 * 1024 + 37);
  fs.writeFileSync(opusPath, opusBytes);

  const mdPath = path.join(tempDir, 'notes.md');
  const mdText = '# Meeting Notes — Café ☕ 日本語\n\n'.repeat(200);
  fs.writeFileSync(mdPath, mdText, 'utf8');

  const zipPath = path.join(tempDir, 'archive.zip');
  const out = fs.createWriteStream(zipPath);
  const writer = createZip64Writer(out);

  let streamedOpusBytes = 0;
  const opusResult = await writer.addFile('recordings/café-日本語.opus', opusPath, {
    onBytes: (n) => { streamedOpusBytes += n; },
  });
  const mdResult = await writer.addFile('recordings/notes-🚀.md', mdPath);
  const jsonResult = await writer.addBuffer('manifest.json', JSON.stringify({ ok: true }));
  const summary = await writer.finalize();

  assert.equal(streamedOpusBytes, opusBytes.length);
  assert.equal(opusResult.sizeBytes, opusBytes.length);
  assert.equal(opusResult.compressedSizeBytes, opusBytes.length);
  assert.equal(opusResult.crc32, zlib.crc32(opusBytes));
  assert.equal(opusResult.sha256, crypto.createHash('sha256').update(opusBytes).digest('hex'));

  assert.equal(mdResult.sizeBytes, Buffer.byteLength(mdText, 'utf8'));
  assert.ok(mdResult.compressedSizeBytes < mdResult.sizeBytes, 'Markdown should compress smaller with DEFLATE');
  assert.equal(mdResult.sha256, crypto.createHash('sha256').update(mdText, 'utf8').digest('hex'));

  assert.equal(summary.entryCount, 3);

  const report = inspectZipWithPython(zipPath);
  assert.equal(report.bad, null, 'Python zipfile.testzip() must return None');
  assert.equal(report.entries.length, 3);

  const byName = Object.fromEntries(report.entries.map((e) => [e.filename, e]));
  assert.equal(byName['recordings/café-日本語.opus'].compress_type, METHOD_STORE);
  assert.equal(byName['recordings/café-日本語.opus'].crc, opusResult.crc32);
  assert.equal(byName['recordings/café-日本語.opus'].sha256, opusResult.sha256);

  assert.equal(byName['recordings/notes-🚀.md'].compress_type, METHOD_DEFLATE);
  assert.equal(byName['recordings/notes-🚀.md'].crc, mdResult.crc32);
  assert.equal(byName['recordings/notes-🚀.md'].sha256, mdResult.sha256);
  assert.equal(byName['recordings/notes-🚀.md'].text, mdText);

  assert.equal(byName['manifest.json'].compress_type, METHOD_DEFLATE);
  assert.equal(byName['manifest.json'].sha256, jsonResult.sha256);
  assert.deepEqual(JSON.parse(byName['manifest.json'].text), { ok: true });
});

test('forceZip64 writes valid ZIP64 sentinels readable by Python zipfile and encodes >4GB offsets/sizes', async (t) => {
  const tempDir = makeTempDir();
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const zipPath = path.join(tempDir, 'forced-zip64.zip');
  const writer = createZip64Writer(fs.createWriteStream(zipPath), { forceZip64: true });
  await writer.addBuffer('hello.txt', 'ZIP64 forced sentinel test');
  await writer.finalize();

  // Verify Python zipfile opens and validates forced-ZIP64 archive cleanly.
  const report = inspectZipWithPython(zipPath);
  assert.equal(report.bad, null);
  assert.equal(report.entries.length, 1);
  assert.equal(report.entries[0].text, 'ZIP64 forced sentinel test');

  // Verify binary EOCD sentinel values and ZIP64 EOCD / Locator signatures.
  const raw = fs.readFileSync(zipPath);
  const eocdOffset = raw.length - 22;
  const locatorOffset = eocdOffset - 20;
  const zip64EocdOffset = locatorOffset - 56;
  assert.equal(raw.readUInt32LE(eocdOffset), 0x06054b50);
  assert.equal(raw.readUInt16LE(eocdOffset + 8), 0xffff);
  assert.equal(raw.readUInt32LE(eocdOffset + 12), 0xffffffff);
  assert.equal(raw.readUInt32LE(eocdOffset + 16), 0xffffffff);
  assert.equal(raw.readUInt32LE(locatorOffset), 0x07064b50);
  assert.equal(raw.readBigUInt64LE(locatorOffset + 8), BigInt(zip64EocdOffset));
  assert.equal(raw.readUInt32LE(zip64EocdOffset), 0x06064b50);

  // Synthetic >4 GiB Central Directory Header and ZIP64 EOCD encoding verification.
  const fiveGiB = 5n * 1024n * 1024n * 1024n;
  const sixGiB = 6n * 1024n * 1024n * 1024n;
  const tenGiB = 10n * 1024n * 1024n * 1024n;
  const cdh = buildCentralDirectoryHeader({
    nameBuf: Buffer.from('huge.opus', 'utf8'),
    method: METHOD_STORE,
    dosTime: 0,
    dosDate: 0,
    crc32: 0x12345678,
    compressedSize: fiveGiB,
    uncompressedSize: sixGiB,
    localHeaderOffset: tenGiB,
  });
  assert.equal(cdh.readUInt32LE(0), 0x02014b50);
  assert.equal(cdh.readUInt32LE(20), 0xffffffff); // compressedSize sentinel
  assert.equal(cdh.readUInt32LE(24), 0xffffffff); // uncompressedSize sentinel
  assert.equal(cdh.readUInt32LE(42), 0xffffffff); // offset sentinel
  const extraStart = 46 + Buffer.byteLength('huge.opus', 'utf8');
  assert.equal(cdh.readUInt16LE(extraStart), 0x0001);
  assert.equal(cdh.readUInt16LE(extraStart + 2), 24);
  assert.equal(cdh.readBigUInt64LE(extraStart + 4), sixGiB);
  assert.equal(cdh.readBigUInt64LE(extraStart + 12), fiveGiB);
  assert.equal(cdh.readBigUInt64LE(extraStart + 20), tenGiB);

  const { zip64Eocd, zip64Locator, eocd } = buildZip64EocdBuffers({
    entryCount: 70000,
    cdSize: fiveGiB,
    cdOffset: tenGiB,
    zip64EocdOffset: tenGiB + fiveGiB,
  });
  assert.equal(zip64Eocd.readBigUInt64LE(24), 70000n);
  assert.equal(zip64Eocd.readBigUInt64LE(40), fiveGiB);
  assert.equal(zip64Eocd.readBigUInt64LE(48), tenGiB);
  assert.equal(zip64Locator.readBigUInt64LE(8), tenGiB + fiveGiB);
  assert.equal(eocd.readUInt16LE(8), 0xffff);
  assert.equal(eocd.readUInt32LE(12), 0xffffffff);
  assert.equal(eocd.readUInt32LE(16), 0xffffffff);
});

test('aborts cleanly via AbortSignal during file streaming', async (t) => {
  const tempDir = makeTempDir();
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const bigPath = path.join(tempDir, 'big.opus');
  const chunk = Buffer.alloc(64 * 1024, 0xab);
  const fd = fs.openSync(bigPath, 'w');
  for (let i = 0; i < 64; i += 1) {
    fs.writeSync(fd, chunk);
  }
  fs.closeSync(fd);

  const zipPath = path.join(tempDir, 'aborted.zip');
  const out = fs.createWriteStream(zipPath);
  const writer = createZip64Writer(out);
  const controller = new AbortController();

  await assert.rejects(
    () => writer.addFile('recordings/big.opus', bigPath, {
      signal: controller.signal,
      onBytes: () => {
        controller.abort();
      },
    }),
    (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
  );
  out.destroy();
});

test('streams a 32 MiB file with bounded heap usage (never buffers entire file in RAM)', async (t) => {
  const tempDir = makeTempDir();
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const fileSizeMb = 32;
  const bigPath = path.join(tempDir, 'stream-32mb.opus');
  const oneMb = crypto.randomBytes(1024 * 1024);
  const fd = fs.openSync(bigPath, 'w');
  for (let i = 0; i < fileSizeMb; i += 1) {
    fs.writeSync(fd, oneMb);
  }
  fs.closeSync(fd);

  const zipPath = path.join(tempDir, 'stream-32mb.zip');
  const heapBefore = process.memoryUsage().heapUsed;
  const writer = createZip64Writer(fs.createWriteStream(zipPath));
  const res = await writer.addFile('recordings/stream-32mb.opus', bigPath);
  await writer.finalize();
  const heapAfter = process.memoryUsage().heapUsed;
  const heapDelta = heapAfter - heapBefore;

  assert.equal(res.sizeBytes, fileSizeMb * 1024 * 1024);
  assert.ok(
    heapDelta < 24 * 1024 * 1024,
    `Expected bounded heap delta (<24 MiB) when streaming 32 MiB file, got ${(heapDelta / (1024 * 1024)).toFixed(2)} MiB`,
  );

  const report = inspectZipWithPython(zipPath);
  assert.equal(report.bad, null);
  assert.equal(report.entries[0].file_size, fileSizeMb * 1024 * 1024);
  assert.equal(report.entries[0].sha256, res.sha256);
});

test('addFile rejects promptly without deadlock when outputStream errors mid-DEFLATE on a multi-chunk file', async (t) => {
  const tempDir = makeTempDir();
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  // Create a 4 MiB semi-incompressible file so DEFLATE emits many chunks and triggers backpressure
  const srcPath = path.join(tempDir, 'multi-chunk.txt');
  const fd = fs.openSync(srcPath, 'w');
  for (let i = 0; i < 64; i += 1) {
    fs.writeSync(fd, crypto.randomBytes(64 * 1024));
  }
  fs.closeSync(fd);

  let writeCount = 0;
  const failingStream = new Writable({
    highWaterMark: 4 * 1024,
    write(_chunk, _enc, cb) {
      writeCount += 1;
      if (writeCount >= 3) {
        const err = new Error('Simulated ENOSPC mid-DEFLATE');
        err.code = 'ENOSPC';
        setImmediate(() => cb(err));
        return;
      }
      setImmediate(cb);
    },
  });

  const writer = createZip64Writer(failingStream, { highWaterMark: 16 * 1024 });
  await assert.rejects(
    () => Promise.race([
      writer.addFile('recordings/multi-chunk.txt', srcPath, { compress: true }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out (DEFLATE deadlock)')), 5000)),
    ]),
    (err) => err && (err.code === 'ENOSPC' || /ENOSPC|destroyed|closed/i.test(err.message)),
  );
});

test('finalize rejects promptly when outputStream closes prematurely without emitting finish', async () => {
  const prematureCloseStream = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
    final(_cb) {
      // Destroy/close without calling _cb(), so 'finish' is never emitted.
      setImmediate(() => {
        this.destroy();
      });
    },
  });

  const writer = createZip64Writer(prematureCloseStream);
  await writer.addBuffer('hello.txt', 'premature close test');

  await assert.rejects(
    () => Promise.race([
      writer.finalize(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for finalize()')), 3000)),
    ]),
    /closed before finish/i,
  );
});

test('finalize rejects with AbortError when signal aborts while waiting for stream finish', async () => {
  let heldFinalCb = null;
  const stalledFinalStream = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
    final(cb) {
      heldFinalCb = cb;
    },
  });

  const writer = createZip64Writer(stalledFinalStream);
  await writer.addBuffer('hello.txt', 'abort during finalize');

  const controller = new AbortController();
  const finalizePromise = writer.finalize({ signal: controller.signal });
  setTimeout(() => controller.abort(), 30);

  await assert.rejects(
    () => Promise.race([
      finalizePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for finalize abort')), 3000)),
    ]),
    (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
  );
  if (heldFinalCb) {
    heldFinalCb();
  }
});

const LIMIT_32 = 0xffffffffn;

function centralHeader(sizes) {
  const header = buildCentralDirectoryHeader({
    nameBuf: Buffer.from('a.md'), method: METHOD_STORE, dosTime: 0, dosDate: 0, crc32: 1,
    compressedSize: 10n, uncompressedSize: 20n, localHeaderOffset: 30n, ...sizes,
  });
  const extra = header.subarray(50);
  assert.equal(header.readUInt16LE(30), extra.length);
  if (extra.length > 0) {
    assert.equal(extra.readUInt16LE(0), 0x0001);
    assert.equal(extra.readUInt16LE(2), extra.length - 4);
  }
  const wide = [];
  for (let at = 4; at < extra.length; at += 8) wide.push(extra.readBigUInt64LE(at));
  return { compressed: header.readUInt32LE(20), uncompressed: header.readUInt32LE(24), offset: header.readUInt32LE(42), wide };
}

test('a small file that lies above 4 GB has only its place in the ZIP64 field', () => {
  const place = 5n * 1024n ** 3n;
  assert.deepEqual(centralHeader({ localHeaderOffset: place }), { compressed: 10, uncompressed: 20, offset: 0xffffffff, wide: [place] });
});

test('each size and place moves to the ZIP64 field at exactly 0xffffffff', () => {
  for (const [key, field] of [['compressedSize', 'compressed'], ['uncompressedSize', 'uncompressed'], ['localHeaderOffset', 'offset']]) {
    const below = centralHeader({ [key]: LIMIT_32 - 1n });
    assert.deepEqual([below[field], below.wide], [0xfffffffe, []], key);
    for (const value of [LIMIT_32, LIMIT_32 + 1n]) {
      const header = centralHeader({ [key]: value });
      assert.deepEqual([header[field], header.wide], [0xffffffff, [value]], `${key} ${value}`);
    }
  }
});

test('the end record names the ZIP64 record from 65,535 files, and for a list or a place from 0xffffffff', () => {
  const end = (values) => buildZip64EocdBuffers({ entryCount: 1, cdSize: 2n, cdOffset: 3n, zip64EocdOffset: 5n, ...values });
  for (const [entryCount, short] of [[65_534, 65_534], [65_535, 0xffff], [65_536, 0xffff]]) {
    const { zip64Eocd, eocd } = end({ entryCount });
    assert.deepEqual([eocd.readUInt16LE(8), eocd.readUInt16LE(10)], [short, short]);
    assert.deepEqual([zip64Eocd.readBigUInt64LE(24), zip64Eocd.readBigUInt64LE(32)], [BigInt(entryCount), BigInt(entryCount)]);
  }
  for (const [key, at, wideAt] of [['cdSize', 12, 40], ['cdOffset', 16, 48]]) {
    for (const value of [LIMIT_32 - 1n, LIMIT_32, LIMIT_32 + 1n]) {
      const { zip64Eocd, eocd } = end({ [key]: value });
      assert.equal(eocd.readUInt32LE(at), Number(value < LIMIT_32 ? value : LIMIT_32), `${key} ${value}`);
      assert.equal(zip64Eocd.readBigUInt64LE(wideAt), value);
    }
  }
});

test('the places in an archive that grows past 4 GB are the real ones', async () => {
  const chunks = [];
  const output = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  const initialOffset = LIMIT_32 - 40n;
  const writer = createZip64Writer(output, { initialOffset });
  await writer.addBuffer('a.opus', 'first');
  await writer.addBuffer('b.opus', 'second');
  await writer.finalize();
  const bytes = Buffer.concat(chunks);
  const at = (signature, from = 0) => bytes.indexOf(Buffer.from(signature, 'latin1'), from);
  const secondFile = at('PK\x03\x04', 1);
  const list = at('PK\x01\x02');
  const second = at('PK\x01\x02', list + 1);
  assert.equal(bytes.readUInt32LE(list + 42), Number(initialOffset));
  assert.equal(bytes.readUInt32LE(second + 42), 0xffffffff);
  assert.equal(bytes.readBigUInt64LE(second + 46 + 'b.opus'.length + 4), initialOffset + BigInt(secondFile));
  const record = at('PK\x06\x06');
  assert.equal(bytes.readBigUInt64LE(record + 48), initialOffset + BigInt(list));
  assert.equal(bytes.readBigUInt64LE(at('PK\x06\x07') + 8), initialOffset + BigInt(record));
});
