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

test('a set-up that waits can be cancelled and a running one paused, and a download says how far it is', () => {
  const waiting = row({ status: tiny(NEW), setup: { state: 'waiting' } });
  assert.deepEqual([waiting.state, waiting.mark, ids(waiting)], ['waiting', 'Waiting', ['cancel:Cancel']]);
  const view = row({ status: tiny(NEW), setup: { state: 'running', progress: { phase: 'downloading', downloadedBytes: 9, totalBytes: 36 } } });
  assert.deepEqual([view.state, view.percent, view.text, view.lineText, view.amountText, ids(view)], ['downloading', 25, 'Downloading TinyASR · 25%', 'Downloading…', '9 of 36 B', ['cancel:Pause']]);
  const starting = row({ status: tiny(NEW), setup: { state: 'running', cancelRequested: true } });
  assert.deepEqual([starting.percent, starting.text, starting.actions], [null, 'Stopping…', [{ id: 'cancel', label: 'Stopping…', disabled: true }]]);
  assert.deepEqual([starting.isStopping, view.isStopping], [true, false]);
  const checking = row({ status: tiny(NEW), setup: { state: 'running', progress: { phase: 'verifying' } } });
  assert.equal(checking.text, 'Checking download…');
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
  assert.deepEqual([full.state, full.mark, full.text], ['no-space', 'Not enough space', 'Not enough free space on this computer. 120 MB needed · 8 MB free.']);
  const unknownFree = row({ status: tiny(NEW), setup: { state: 'failed', failure: { code: 'ENOSPC' } } });
  assert.equal(unknownFree.text, 'Not enough free space on this computer. 120 MB needed.');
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

const SAVED = { ...NEW, downloadFacts: { ...facts({ totalBytes: 669000000 }), savedBytes: 268000000 }, requiredFreeBytes: 501000000 };

const paused = (input) => row({ isStarted: true, ...input });

test('a model with a saved part offers Resume with the amount, and Remove throws the part away', () => {
  const view = paused({ status: tiny(SAVED), wasPaused: true });
  assert.deepEqual([view.state, view.mark, view.lineText, view.amountText, view.percent], ['not-installed', 'Paused', 'Paused. Resume where you left off.', '268 of 669 MB', 40]);
  assert.deepEqual([ids(view), view.isPaused], [['download:Resume', 'remove:Remove'], true]);
  const restarted = paused({ status: tiny({ ...SAVED, installed: true, needsRepair: true }) });
  assert.deepEqual([restarted.state, restarted.text, ids(restarted)], ['needs-repair', 'Your progress was saved. Resume where you left off.', ['repair:Resume', 'remove:Remove']]);
  assert.equal(paused({ status: tiny({ ...SAVED, ready: true, installed: true }) }).isPaused, false);
});

test('a file that another model saved does not make this one a paused download', () => {
  const view = row({ status: tiny(SAVED) });
  assert.deepEqual([view.mark, view.text, view.amountText, ids(view), view.isPaused], ['Not downloaded', '', '', ['download:Download'], false]);
  assert.equal(view.savedBytes, 268000000, 'its bytes are not counted again');
});

test('a download that goes on says from where, and one that had to start again says why', () => {
  const says = (progress) => row({ status: tiny(SAVED), setup: { state: 'running', progress: { phase: 'downloading-model', downloadedBytes: 334000000, totalBytes: 669000000, ...progress } } });
  assert.deepEqual([says({ continuedFromBytes: 268000000 }).lineText, says({}).amountText], ['Continuing from 268 MB…', '334 of 669 MB']);
  assert.equal(says({ startedAgain: 'changed' }).lineText, 'The file changed on the server, so the download restarted.');
  assert.equal(says({ startedAgain: 'unusable' }).lineText, 'Couldn’t resume the partial download, so it restarted from the beginning.');
  assert.deepEqual([says({ phase: 'verifying' }).lineText, says({ phase: 'verifying' }).amountText], ['Checking download…', '']);
  const check = row({ status: tiny({ ready: true }), setup: { state: 'running', operation: 'validate', progress: { phase: 'validating' } } });
  assert.deepEqual(ids(check), ['cancel:Cancel'], 'a check cannot be paused');
});

test('a failure with a saved part offers Resume, and a full disk says how much to free', () => {
  const failed = paused({ status: tiny(SAVED), setup: { state: 'failed', operation: 'repair', failure: { message: 'No connection.' } } });
  assert.deepEqual([failed.text, failed.amountText, ids(failed)], ['No connection.', '268 of 669 MB', ['repair:Resume', 'remove:Remove']]);
  const full = (failure) => paused({ status: tiny(SAVED), setup: { state: 'failed', failure: { code: 'INSUFFICIENT_DISK_SPACE', ...failure } } }).text;
  assert.equal(full({ requiredBytes: 401000000, availableBytes: 301000000 }), 'Not enough space. Free up 200 MB on this computer, then resume.');
  assert.equal(full({}), 'Not enough space. Free up space on this computer, then resume.');
});

test('the total of a paused download is the one it showed while it ran, without the language check that follows', () => {
  const joined = { ...facts({ totalBytes: 700000000 }), savedBytes: 268000000, parts: [{ kind: 'model', bytes: 669000000 }, { kind: 'language', bytes: 31000000 }] };
  assert.deepEqual([paused({ status: tiny({ ...SAVED, downloadFacts: joined }) }).amountText], ['268 of 669 MB']);
});
