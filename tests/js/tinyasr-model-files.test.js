'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { gzipSync } = require('node:zlib');

const { LOCK, findModel, unpackModelFile } = require('../../src/main/tinyasr-model-files');

const describe = (bytes) => ({ sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });

function stage(t, { model = crypto.randomBytes(300_000), packed = gzipSync(model), pin = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-tinyasr-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const packedPath = path.join(dir, 'xx.tzf.gz');
  fs.writeFileSync(packedPath, packed);
  return {
    dir,
    model,
    packedPath,
    destination: path.join(dir, 'xx.tzf'),
    file: { path: 'xx.tzf', ...describe(model), packed: { path: 'models/xx.tzf.gz', ...describe(packed) }, ...pin },
  };
}

async function assertRefused({ dir, packedPath, destination, file }, reason) {
  await assert.rejects(unpackModelFile(packedPath, destination, file), (error) => {
    assert.equal(error.code, 'TINYASR_MODEL_DAMAGED');
    assert.match(error.message, reason);
    return true;
  });
  assert.deepEqual(fs.readdirSync(dir), ['xx.tzf.gz']);
}

test('a good file is unpacked, and nothing else stays', async (t) => {
  const { dir, model, packedPath, destination, file } = stage(t);
  await unpackModelFile(packedPath, destination, file);
  assert.ok(fs.readFileSync(destination).equals(model));
  assert.deepEqual(fs.readdirSync(dir).toSorted(), ['xx.tzf', 'xx.tzf.gz']);
});

test('a damaged download is refused before it is unpacked', async (t) => {
  const flipped = stage(t);
  const bytes = fs.readFileSync(flipped.packedPath);
  bytes[1000] ^= 1;
  fs.writeFileSync(flipped.packedPath, bytes);
  await assertRefused(flipped, /SHA-256 of xx\.tzf\.gz/);

  const short = stage(t);
  fs.truncateSync(short.packedPath, 1000);
  await assertRefused(short, /has 1000 bytes instead of/);
});

test('what comes out of the archive is checked too, and never grows past its pinned size', async (t) => {
  const other = describe(Buffer.alloc(300_000, 1));
  await assertRefused(stage(t, { pin: other }), /SHA-256 of xx\.tzf is not/);
  await assertRefused(stage(t, { model: Buffer.alloc(50_000_000), pin: other }), /more than 300000 bytes/);
  await assertRefused(stage(t, { packed: Buffer.from('no archive') }), /incorrect header check/);
});

test('an archive that fails while its file is still being opened leaves nothing', async (t) => {
  const open = fs.open;
  t.mock.method(fs, 'open', (file, ...rest) => (
    String(file).endsWith('.partial') ? setTimeout(() => open(file, ...rest), 50) : open(file, ...rest)
  ));
  const { dir, packedPath, destination, file } = stage(t, { packed: Buffer.from('no archive') });
  await assert.rejects(unpackModelFile(packedPath, destination, file), /incorrect header check/);
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.deepEqual(fs.readdirSync(dir), ['xx.tzf.gz']);
});

test('a canceled unpacking leaves nothing', async (t) => {
  const { dir, packedPath, destination, file } = stage(t);
  await assert.rejects(unpackModelFile(packedPath, destination, file, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.deepEqual(fs.readdirSync(dir), ['xx.tzf.gz']);
});

test('the lock file has complete pins and one plain file name for each model', () => {
  const files = [LOCK.voiceActivity, LOCK.languageDetector, ...LOCK.models.map((model) => model.file)];
  assert.match(LOCK.revision, /^[0-9a-f]{40}$/);
  for (const file of files) {
    for (const pin of [file, file.packed]) {
      assert.ok(Number.isInteger(pin.sizeBytes) && pin.sizeBytes > 1_000_000, file.path);
      assert.match(pin.sha256, /^[0-9a-f]{64}$/);
    }
    assert.equal(file.path, path.basename(file.path));
    assert.equal(file.packed.path, `models/${file.path}.gz`);
  }
  assert.equal(new Set(files.map((file) => file.path)).size, files.length);
  assert.equal(new Set(files.flatMap((file) => [file.sha256, file.packed.sha256])).size, files.length * 2);
  for (const model of LOCK.models) assert.equal(`${model.id.replace(/^tinyasr-/, '')}.tzf`, model.file.path);
  assert.equal(findModel('lv').id, 'tinyasr-lt-lv');
  assert.equal(findModel('xx'), null);
});
