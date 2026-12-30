'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeModelRow } = require('../../src/renderer/language-model-row-helpers');
const { facts } = require('./download-facts-fixtures');

const PARAKEET = 'parakeet-tdt-0.6b-v3';
const LARGE = 'qwen3-asr-1.7b';
const PERSIAN = 'tinyasr-fa';

const tiny = (model, status = {}) => ({ engine: 'tinyasr', status: 'not-installed', supported: true, models: [{ id: PERSIAN, ...model }], ...status });
const NEW = { installed: false, ready: false, downloadFacts: facts({ totalBytes: 36000000 }), requiredFreeBytes: 120000000 };
const row = (input) => describeModelRow({ modelId: PERSIAN, ...input });
const ids = (view) => view.actions.map(({ id, label }) => `${id}:${label}`);

test('a model that is not on the device offers its download, with the size of the download', () => {
  const view = row({ status: tiny(NEW) });
  assert.deepEqual([view.state, view.mark, view.name, view.sizeText, view.text], ['not-installed', 'Not downloaded', 'TinyASR Persian', '36 MB', '']);
  assert.deepEqual(ids(view), ['download:Download']);
});

test('an installed model has Repair and Remove, and only Parakeet v3 has Check setup', () => {
  const view = row({ status: tiny({ installed: true, ready: true, modelBytes: 34000000 }) });
  assert.deepEqual([view.state, view.mark, view.sizeText, ids(view)], ['installed', 'Installed', '34 MB', ['repair:Repair', 'remove:Remove']]);
  const parakeet = describeModelRow({ modelId: PARAKEET, status: { status: 'ready', installed: true, storageBytes: 669000000 } });
  assert.deepEqual([parakeet.sizeText, ids(parakeet)], ['669 MB', ['check:Check setup', 'repair:Repair', 'remove:Remove']]);
});

test('a model that needs repair keeps two sizes apart: what the Repair fetches and what a removal frees', () => {
  const view = row({ status: tiny({ ...NEW, installed: true, needsRepair: true, modelBytes: 1010000000 }) });
  assert.deepEqual([view.sizeText, view.installedText, view.installedBytes], ['36 MB', '1.01 GB', 1010000000]);
  assert.deepEqual([row({ status: tiny(NEW) }).installedText, row({ status: tiny(NEW) }).installedBytes], ['', 0]);
});

test('a damaged model needs repair, and can be removed', () => {
  const view = row({ status: tiny({ ...NEW, installed: true, needsRepair: true }) });
  assert.deepEqual([view.state, view.mark, ids(view)], ['needs-repair', 'Needs repair', ['repair:Repair', 'remove:Remove']]);
  assert.equal(view.text, 'TinyASR files are missing or damaged. Select Repair.');
});

test('before the first answer and after a check that failed, nothing is offered but another check', () => {
  assert.deepEqual([row({ status: null }).state, ids(row({ status: null }))], ['checking', []]);
  const view = row({ status: { status: 'unknown', models: [] } });
  assert.deepEqual([view.state, view.text, ids(view)], ['unknown', 'AvaNevis could not check TinyASR.', ['recheck:Re-check']]);
});

test('a waiting and a running set-up have Cancel, and a download says how far it is', () => {
  const waiting = row({ status: tiny(NEW), setup: { state: 'waiting' } });
  assert.deepEqual([waiting.state, waiting.mark, ids(waiting)], ['waiting', 'Waiting', ['cancel:Cancel']]);
  const view = row({ status: tiny(NEW), setup: { state: 'running', progress: { phase: 'downloading', downloadedBytes: 9, totalBytes: 36 } } });
  assert.deepEqual([view.state, view.percent, view.text], ['downloading', 25, 'Downloading TinyASR · 25%']);
  const starting = row({ status: tiny(NEW), setup: { state: 'running', cancelRequested: true } });
  assert.deepEqual([starting.percent, starting.text, starting.actions], [null, 'Stopping…', [{ id: 'cancel', label: 'Cancelling…', disabled: true }]]);
  assert.deepEqual([starting.isStopping, view.isStopping], [true, false]);
  const checking = row({ status: tiny(NEW), setup: { state: 'running', progress: { phase: 'verifying' } } });
  assert.equal(checking.text, 'Checking files…');
});

test('a failure says why and offers the same again; without space it says the numbers', () => {
  const failed = row({ status: tiny(NEW), setup: { state: 'failed', operation: 'install', failure: { message: '', details: 'timed out' } } });
  assert.deepEqual([failed.state, failed.mark, failed.text, failed.details], ['failed', 'Download failed', 'Download failed. Check your connection and try again.', 'timed out']);
  assert.deepEqual(ids(failed), ['download:Try again']);
  const repair = row({
    status: tiny({ installed: true, ready: true }), setup: { state: 'failed', operation: 'repair', failure: { message: 'The repair failed.' } },
  });
  assert.deepEqual([repair.text, ids(repair), repair.ready], ['The repair failed.', ['repair:Try again', 'remove:Remove'], true]);
  const full = row({
    status: tiny(NEW), setup: { state: 'failed', failure: { code: 'INSUFFICIENT_DISK_SPACE', requiredBytes: 120000000, availableBytes: 8000000 } },
  });
  assert.deepEqual([full.state, full.mark, full.text], ['no-space', 'Not enough space', 'Not enough free space on this device. 120 MB needed · 8 MB free.']);
  const unknownFree = row({ status: tiny(NEW), setup: { state: 'failed', failure: { code: 'ENOSPC' } } });
  assert.equal(unknownFree.text, 'Not enough free space on this device. 120 MB needed.');
});

test('a model that cannot run here says why; what is installed can still be removed', () => {
  const blocked = describeModelRow({
    modelId: LARGE,
    status: { status: 'ready', supported: true, models: [{ id: LARGE, installed: false, fit: { status: 'needs_more_memory', reason: 'Too little memory.' } }] },
  });
  assert.deepEqual([blocked.state, blocked.text, ids(blocked)], ['unavailable', 'Too little memory.', []]);
  const gone = describeModelRow({ modelId: PARAKEET, status: { status: 'device-unavailable', installed: true, code: 'PARAKEET_GPU_UNAVAILABLE' } });
  assert.deepEqual([gone.state, ids(gone)], ['unavailable', ['recheck:Re-check', 'repair:Repair', 'remove:Remove']]);
  assert.ok(gone.text.length > 20);
});
