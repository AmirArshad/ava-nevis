'use strict';

/** Parakeet on a GPU whose check failed once: Recheck tests it again, and a check never leaves half a record. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { buildParakeetSettingsView } = require('../../src/renderer/transcription-engine-helpers');
const { getStatus, invalidateStatusCache, validateParakeet } = require('../../src/main/parakeet-setup');
const { DIRECT, LINUX, install, makeLock, placesOf, tempRoot } = require('./parakeet-install-fixture');
const { languagePage } = require('./language-page-fixture');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

function installedOnGpu(t) {
  const paths = tempRoot(t);
  const lock = makeLock('cuda');
  const places = placesOf(paths, lock, LINUX.gpu);
  install(places, ['model', 'vad', 'runtime'], { device: 'cuda' });
  const options = {
    userDataDir: paths.userDataDir, resourcesPath: paths.resourcesPath, platform: LINUX.platform, arch: LINUX.arch,
    osRelease: LINUX.osRelease, lock, adapterId: LINUX.gpu, device: 'cuda', distributionMode: DIRECT,
  };
  return {
    places,
    status: () => { invalidateStatusCache(); return getStatus(options).status; },
    check: (probeDevice, more = {}) => validateParakeet({ ...options, probeDevice, ...more }),
  };
}
const works = async () => ({ device: 'cuda', deviceAvailable: true });

test('after one failed check a check of a working GPU makes the engine ready again', async (t) => {
  const engine = installedOnGpu(t);
  assert.equal(engine.status(), 'ready');
  await assert.rejects(engine.check(async () => { throw new Error('out of memory'); }), { code: 'PARAKEET_GPU_UNAVAILABLE' });
  assert.equal(engine.status(), 'device-unavailable');
  assert.equal(engine.status(), 'device-unavailable', 'reading it again changes nothing');
  assert.equal((await engine.check(works)).status, 'ready');
  assert.equal(engine.status(), 'ready');
});

test('a record that is cut off while it is written leaves the good one and a whole runtime', async (t) => {
  const engine = installedOnGpu(t);
  const recordFile = path.join(engine.places.runtime, 'device.json');
  const good = fs.readFileSync(recordFile);
  // The computer goes off in the middle of the write: half a file, and nobody cleans up.
  const dying = { ...fs, rmSync() {}, writeFileSync(file, text) { fs.writeFileSync(file, text.slice(0, 5)); throw new Error('power lost'); } };
  await assert.rejects(engine.check(works, { fsModule: dying }), /power lost/);
  assert.deepEqual(fs.readFileSync(recordFile), good);
  assert.equal(engine.status(), 'ready');
  assert.equal((await engine.check(works)).status, 'ready', 'the rest of the broken write is not a damaged runtime');
});

/** The buttons of the page. `status` is what main answers. */
function openSettings(status) {
  const calls = [];
  const loaded = loadRendererPage({ electronAPI: {
    getTranscriptionEngineStatus: async () => { calls.push('status'); return status; },
    validateTranscriptionEngine: async () => { calls.push('validate'); return { ok: true, status: 'ready' }; },
  } });
  loaded.page.loadTranscriptionPreferences();
  loaded.set({ parakeetEngineStatus: status });
  calls.length = 0;
  const view = languagePage(loaded);
  return { calls, recheck: () => view.click('recheck', 'parakeet-tdt-0.6b-v3') };
}

test('Recheck tests an installed engine whose GPU counts as unavailable', async () => {
  const page = openSettings({ status: 'device-unavailable', installed: true, supported: true, device: 'cuda' });
  await page.recheck();
  assert.equal(page.calls.filter((call) => call === 'validate').length, 1);
});

for (const status of [{ status: 'unknown' }, { status: 'device-unavailable', installed: false }]) {
  test(`Recheck only reads the status when there is nothing to test (${JSON.stringify(status)})`, async () => {
    const page = openSettings(status);
    await page.recheck();
    assert.ok(page.calls.length > 0);
    assert.ok(page.calls.every((call) => call === 'status'));
  });
}

test('a check that waits for other work says that it waits', () => {
  const view = (phase) => buildParakeetSettingsView({
    status: { status: 'device-unavailable', installed: true, device: 'cuda' }, operation: 'validate', progress: phase && { phase },
  });
  assert.equal(view('waiting-for-validation').statusLabel, 'Waiting for AI work');
  assert.deepEqual([...view('waiting-for-validation').actions], ['cancel']);
  assert.equal(view('validating').statusLabel, 'Testing GPU');
  assert.equal(view(null).statusLabel, 'Testing GPU');
});
