'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
const { removeSummaryModel } = require('../../src/ai-addon-setup');
const { createSummaryFixture, cancel, failWith } = require('./summary-setup-fixture');

test('removing one summary model leaves the files of the others', async (t) => {
  const userDataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-remove-model-')));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const [removed, kept] = AI_MODEL_CATALOG.summary.models.map((model) => model.id);
  const fileOf = (id) => path.join(userDataDir, 'ai-addons', 'models', 'summary', id, 'x.gguf');
  for (const id of [removed, kept]) {
    fs.mkdirSync(path.dirname(fileOf(id)), { recursive: true });
    fs.writeFileSync(fileOf(id), 'x');
  }
  const models = Object.fromEntries([removed, kept].map((id) => [id, { modelId: id, status: 'ready' }]));
  fs.writeFileSync(path.join(userDataDir, 'ai-addons', 'manifest.json'), JSON.stringify({
    version: 1, features: { summary: models[kept] }, summaryLibrary: { defaultModelId: kept, models },
  }));
  await removeSummaryModel({ userDataDir, platform: 'linux', arch: 'x64', modelId: removed, replacementModelId: kept });
  assert.equal(fs.existsSync(path.dirname(fileOf(removed))), false);
  assert.equal(fs.existsSync(fileOf(kept)), true);
});

test('a model that is set up again after a removal that failed is a whole model again', async (t) => {
  const f = createSummaryFixture(t);
  f.installRuntime();
  f.putWeights(0);
  f.saveRecord('ready');
  await assert.rejects(removeSummaryModel({
    userDataDir: f.userDataDir, platform: f.platform, arch: f.arch, modelId: f.modelId, catalog: f.catalog,
    fsModule: { ...fs, rmSync: () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); } },
  }), /Retry removal/);
  assert.equal(f.readRecord().entry.removalPending, true);

  const failed = await f.run({ on: { 'smoke test': failWith('no') } });
  assert.equal(failed.record.entry.removalPending, true, 'a setup that failed changes nothing about it');
  const { record } = await f.run();
  assert.equal(record.entry.status, 'ready');
  assert.equal('removalPending' in record.entry, false);
  assert.equal('replacementModelId' in record.entry, false);
});

test('a staging folder that is in use does not hide a cancel or the reason of a failure', async (t) => {
  const busy = { rmSync: (target, options) => {
    if (String(target).endsWith('.staging') && fs.existsSync(target)) throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
    fs.rmSync(target, options);
  } };
  const cancelled = createSummaryFixture(t);
  cancelled.saveRecord('error', { error: 'Earlier.' });
  const run = await cancelled.run({ downloads: { 'archive 0': cancel }, fsMethods: busy });
  assert.equal(run.error, undefined);
  assert.equal(run.last.phase, 'cancelled');
  assert.equal(run.record.entry.error, 'Earlier.');

  const failed = createSummaryFixture(t);
  const failedRun = await failed.run({ downloads: { 'archive 0': failWith('net down') }, fsMethods: busy });
  assert.match(failedRun.last.message, /net down/);
});

test('a cancel stops the reading of a model file, not only what follows it', async (t) => {
  for (const [name, seed] of [
    ['an installed file', (f) => { f.installRuntime(); f.putWeights(0); f.saveRecord('ready'); }],
    ['a file that was downloaded', (f) => { f.installRuntime(); }],
  ]) {
    const f = createSummaryFixture(t);
    seed(f);
    const controller = new AbortController();
    const streams = [];
    const run = await f.run({
      options: { cancelSignal: controller.signal },
      fsMethods: { createReadStream: (target, ...rest) => {
        const stream = fs.createReadStream(target, ...rest);
        if (!String(target).includes('.gguf')) return stream;
        streams.push(stream);
        // A file that never ends: only the cancel can stop this.
        stream.push = () => { controller.abort(); return true; };
        return stream;
      } },
    });
    assert.equal(run.error ? run.error.code : run.last.phase, run.error ? 'AI_ADDON_SETUP_CANCELLED' : 'cancelled', name);
    assert.equal(streams.length, 1, name);
    assert.equal(streams[0].destroyed, true, name);
    if (name === 'an installed file') assert.equal(run.record.entry.status, 'ready');
  }
});

test('the runtime that a stopped run had put aside comes back when the next set-up fails', async (t) => {
  const f = createSummaryFixture(t);
  f.installRuntime(`${f.runtimeDir}.backup`);
  const failed = await f.run({ downloads: { 'archive 0': failWith('net down') } });
  assert.match(failed.last.message, /net down/);
  assert.equal(fs.existsSync(`${f.runtimeDir}.backup`), false);
  assert.equal(fs.existsSync(path.join(f.runtimeDir, 'extract')), true);
});
