'use strict';

// Which files of the copy for a faster start count, and how they come and go. Real files and links.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const catalog = require('../../src/main/transcription-engine-catalog');
const startCopy = require('../../src/main/parakeet/start-copy');
const { modelDir } = require('../../src/main/parakeet-setup');
const { LINUX, MACHINE, createModel } = require('./start-copy-fixture');

const ENCODER = 'encoder-model.int8.onnx';

async function keep(model, pins = 'b'.repeat(64)) {
  fs.mkdirSync(model.startCopyDir, { recursive: true });
  const making = await startCopy.createMakingDir(model.modelPath, randomUUID());
  model.writeCopy(making);
  const files = await startCopy.describeMadeCopy(making, { lock: model.lock });
  const record = { pins, machine: MACHINE, attempts: 1, verdict: 'kept', files };
  await startCopy.keepStartCopy(model.modelPath, making, record);
  return record;
}
const verify = (model) => startCopy.verifyStartCopy(model.modelPath, startCopy.readRecord(model.modelPath), { lock: model.lock });

test('a kept copy is moved whole, has a record and passes its check', async (t) => {
  const model = createModel(t);
  const record = await keep(model);
  assert.deepEqual(startCopy.readRecord(model.modelPath), record);
  assert.equal(await verify(model), model.keptDir);
  assert.deepEqual(fs.readdirSync(model.startCopyDir).sort(), ['copy', 'record.json']);
});

test('a copy with any doubt about its files is refused, also after it passed before', async (t) => {
  const outside = (model) => path.join(model.userDataDir, 'outside');
  const at = (model, name = ENCODER) => path.join(model.keptDir, name);
  for (const [name, spoil] of Object.entries({
    'same size, other content': (model) => fs.writeFileSync(at(model), fs.readFileSync(at(model), 'utf8').replace('optimized', 'Optimized')),
    'cut off': (model) => fs.truncateSync(at(model), 3),
    missing: (model) => fs.rmSync(at(model)),
    'a file too many': (model) => fs.writeFileSync(at(model, 'more.data'), 'x'),
    'a folder in place of a file': (model) => { fs.rmSync(at(model)); fs.mkdirSync(at(model)); },
    'a link in place of a file': (model) => { fs.renameSync(at(model), outside(model)); fs.symlinkSync(outside(model), at(model)); },
    'a file with a second name': (model) => fs.linkSync(at(model), outside(model)),
    'a link in place of the folder': (model) => { fs.renameSync(model.keptDir, outside(model)); fs.symlinkSync(outside(model), model.keptDir, 'junction'); },
    'a link in place of the folder above': (model) => {
      fs.renameSync(model.startCopyDir, outside(model));
      fs.symlinkSync(outside(model), model.startCopyDir, 'junction');
    },
  })) {
    const model = createModel(t);
    await keep(model);
    await verify(model);
    const record = startCopy.readRecord(model.modelPath);
    spoil(model);
    await assert.rejects(startCopy.verifyStartCopy(model.modelPath, record, { lock: model.lock }), undefined, name);
  }
});

test('a file that is written to while its checksum is made is refused', async (t) => {
  const model = createModel(t);
  await keep(model);
  const record = startCopy.readRecord(model.modelPath);
  const fsModule = Object.assign(Object.create(fs), { createReadStream: (file, ...more) => {
    const stream = fs.createReadStream(file, ...more);
    stream.once('end', () => fs.utimesSync(file, new Date(), new Date(Date.now() + 5000)));
    return stream;
  } });
  await assert.rejects(startCopy.verifyStartCopy(model.modelPath, record, { lock: model.lock, fsModule }), { code: 'PARAKEET_START_COPY_INVALID' });
  assert.equal(await verify(model), model.keptDir);
});

test('the vocabulary in the copy must be the pinned one, whatever the record says', async (t) => {
  const model = createModel(t);
  const record = await keep(model);
  fs.writeFileSync(path.join(model.keptDir, 'vocab.txt'), 'sword');
  const { sha256 } = require('./start-copy-fixture');
  record.files.find((file) => file.name === 'vocab.txt').sha256 = sha256('sword');
  startCopy.writeRecord(model.modelPath, record);
  await assert.rejects(verify(model), { code: 'PARAKEET_START_COPY_INVALID' });
});

test('a record that is not whole, not a file or behind a link counts as none', async (t) => {
  const model = createModel(t);
  const record = await keep(model);
  const file = path.join(model.startCopyDir, 'record.json');
  for (const bad of ['', '{', '[]', 'null', JSON.stringify({ ...record, pins: 'x' }), JSON.stringify({ ...record, verdict: 'yes' }),
    JSON.stringify({ ...record, files: record.files.slice(1) }), JSON.stringify({ ...record, files: [{ ...record.files[0], name: '../x' }] }),
    JSON.stringify({ ...record, attempts: -1 }), JSON.stringify(record) + ' '.repeat(70_000)]) {
    fs.writeFileSync(file, bad);
    assert.equal(startCopy.readRecord(model.modelPath), null, bad.slice(0, 40));
  }
  const elsewhere = path.join(model.userDataDir, 'elsewhere');
  fs.writeFileSync(elsewhere, JSON.stringify(record));
  fs.rmSync(file);
  fs.symlinkSync(elsewhere, file);
  assert.equal(startCopy.readRecord(model.modelPath), null);
  startCopy.writeRecord(model.modelPath, record);
  assert.ok(fs.lstatSync(file).isFile());
  fs.renameSync(model.startCopyDir, `${elsewhere}-dir`);
  fs.symlinkSync(`${elsewhere}-dir`, model.startCopyDir, 'junction');
  assert.equal(startCopy.readRecord(model.modelPath), null);
  assert.throws(() => startCopy.writeRecord(model.modelPath, record));
});

test('removing never touches what a link leads to', async (t) => {
  const model = createModel(t);
  await keep(model);
  const outside = path.join(model.userDataDir, 'outside');
  fs.renameSync(model.startCopyDir, outside);
  fs.symlinkSync(outside, model.startCopyDir, 'junction');
  await startCopy.removeStartCopyFiles(model.modelPath);
  assert.equal(fs.existsSync(model.startCopyDir), false);
  assert.deepEqual(fs.readdirSync(path.join(outside, 'copy')).length, 4);
  fs.mkdirSync(model.startCopyDir);
  fs.symlinkSync(path.join(outside, 'copy'), model.keptDir, 'junction');
  await startCopy.removeStartCopyFiles(model.modelPath);
  assert.deepEqual([fs.readdirSync(model.startCopyDir), fs.readdirSync(path.join(outside, 'copy')).length], [[], 4]);
});

test('the pins change with the adapter, the runtime, the system and every model file', (t) => {
  const { lock } = createModel(t);
  const usual = { adapterId: catalog.ADAPTERS.LINUX_CPU, lock, platform: 'linux', arch: 'x64' };
  const other = (index) => ({ ...lock, model: { ...lock.model, files: lock.model.files.map((file, at) => (at === index ? { ...file, sha256: '0'.repeat(64) } : file)) } });
  const pins = [usual, { ...usual, adapterId: catalog.ADAPTERS.WINDOWS_CPU }, { ...usual, platform: 'win32' }, { ...usual, arch: 'arm64' },
    { ...usual, lock: { ...lock, lockDigest: 'other' } }, { ...usual, lock: { ...lock, model: { ...lock.model, revision: 'other' } } },
    ...lock.model.files.map((_file, index) => ({ ...usual, lock: other(index) }))].map(startCopy.startCopyPins);
  assert.equal(new Set(pins).size, pins.length);
  assert.equal(startCopy.startCopyPins({ ...usual }), pins[0]);
});

test('only Parakeet v3 on the processor of Windows and Linux can have a copy', () => {
  const { ADAPTERS, PARAKEET_MODEL_ID: modelId } = catalog;
  const supported = Object.values(ADAPTERS).filter((adapterId) => startCopy.supportsStartCopy({ adapterId, modelId }));
  assert.deepEqual(supported.sort(), [ADAPTERS.LINUX_CPU, ADAPTERS.WINDOWS_CPU].sort());
  assert.equal(startCopy.supportsStartCopy({ adapterId: ADAPTERS.LINUX_CPU, modelId: 'parakeet-tdt-0.6b-v2' }), false);
});

test('the start of the app removes what an unfinished job left, and a copy for another app version', async (t) => {
  const spec = catalog.getAdapterSpec(catalog.ADAPTERS.LINUX_CPU);
  const pins = startCopy.startCopyPins({ adapterId: spec.adapterId, lock: spec.lock, ...LINUX });
  for (const [name, recordPins, verdict, left] of [
    ['this version', pins, 'kept', ['copy', 'record.json']],
    ['crashed while making', pins, null, ['record.json']],
    ['another version', 'b'.repeat(64), 'kept', null],
  ]) {
    const model = createModel(t);
    assert.equal(model.modelPath, modelDir(model.userDataDir, spec.artifactRevision, spec.executionPrecision));
    const record = await keep(model, recordPins);
    startCopy.writeRecord(model.modelPath, { ...record, verdict });
    model.writeCopy(await startCopy.createMakingDir(model.modelPath, randomUUID()));
    await startCopy.cleanStartCopyLeftovers({ userDataDir: model.userDataDir, ...LINUX });
    assert.deepEqual(fs.existsSync(model.startCopyDir) ? fs.readdirSync(model.startCopyDir).sort() : null, left, name);
    assert.ok(fs.existsSync(path.join(model.modelPath, ENCODER)));
  }
  const model = createModel(t);
  await startCopy.cleanStartCopyLeftovers({ userDataDir: model.userDataDir, ...LINUX });
  await startCopy.cleanStartCopyLeftovers({ userDataDir: model.userDataDir, platform: 'darwin', arch: 'arm64' });
  assert.equal(fs.existsSync(model.startCopyDir), false);
});
