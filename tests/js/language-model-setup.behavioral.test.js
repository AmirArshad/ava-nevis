'use strict';

// Setting up the models that languages need, on the real page scripts: what a set-up answers, and the order of them.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain } = require('./renderer-page-helpers');

const settled = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

const SMALL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';
const qwen = (states) => ({
  ok: true, engine: 'qwen3-asr', status: 'ready', supported: true,
  models: [SMALL, LARGE].map((id) => ({ id, modelId: id, ...states[id] })),
});
const READY = { installed: true, ready: true, status: 'ready' };
const DAMAGED = { installed: true, ready: false, needsRepair: true, status: 'repair-required' };
const PARAKEET_READY = { ok: true, status: 'ready', installed: true, device: 'cpu' };

function open({ parakeet = PARAKEET_READY, qwenStatus = qwen({ [SMALL]: READY }), electronAPI = {} } = {}) {
  const loaded = loadRendererPage({
    globals: { confirm: () => true },
    electronAPI: {
      getTranscriptionEngineStatus: async ({ engine }) => (engine === 'qwen3-asr' ? qwenStatus : parakeet),
      setupTranscriptionEngine: async () => ({ ok: true, status: 'ready' }),
      cancelTranscriptionEngineSetup: async () => ({ canceled: true }),
      getActiveDownloadsState: async () => ({ items: [] }),
      ...electronAPI,
    },
  });
  loaded.page.loadTranscriptionPreferences();
  return loaded;
}

const REFUSED = { ok: false, code: 'X', message: 'No network.' };

test('a set-up that is held back by other work is a failure with its reason, not a cancel', async () => {
  for (const [engine, modelId, hold] of [
    ['parakeet', 'parakeet-tdt-0.6b-v3', 'parakeetEngineSettingsBusy = true'],
    ['qwen3-asr', SMALL, 'qwenEngineSettingsBusy = true'],
  ]) {
    const { page, run } = open();
    run(hold);
    const result = plain(await page.setUpLanguageModel({ engine, modelId }));
    assert.equal(result.state, 'failed', engine);
    assert.equal(result.message, 'Another model is being set up or removed. Try again when it has finished.', engine);
  }
});

test('a failed or cancelled Repair is not done, although the old files still work', async () => {
  for (const [engine, modelId] of [['parakeet', 'parakeet-tdt-0.6b-v3'], ['qwen3-asr', SMALL]]) {
    for (const [answer, state] of [
      [REFUSED, 'failed'],
      [{ ok: false, code: engine === 'parakeet' ? 'PARAKEET_SETUP_CANCELLED' : 'QWEN3_ASR_SETUP_CANCELLED', message: 'Stopped.' }, 'cancelled'],
      [{ ok: true, status: 'ready' }, 'done'],
    ]) {
      const { page } = open({ electronAPI: { setupTranscriptionEngine: async () => answer } });
      await page.refreshTranscriptionEngineStatus();
      await page.refreshQwen3AsrEngineStatus();
      const result = plain(await page.setUpLanguageModel({ engine, modelId, operation: 'repair' }));
      assert.equal(result.state, state, `${engine} ${state}`);
    }
  }
});

test('a waiting set-up that is cancelled and asked for again runs, and the cancel is said at once', async () => {
  const { page } = open();
  const running = [];
  const seen = [];
  const runner = page.createModelSetupRunner({
    setUp: ({ modelId, operation }) => new Promise((resolve) => { running.push({ modelId, operation, resolve }); }),
    cancel: async () => {},
    onChange: ({ modelId }, { state }) => { seen.push(`${modelId} ${state}`); },
  });
  const first = runner.add({ engine: 'tinyasr', modelId: 'a' });
  const cancelled = runner.add({ engine: 'tinyasr', modelId: 'b' });
  await settled();
  await runner.cancel('b');
  assert.equal(seen.at(-1), 'b cancelled', 'said while another one still runs');
  assert.deepEqual(plain(await cancelled).state, 'cancelled');
  assert.deepEqual(plain(runner.list().map(({ modelId }) => modelId)), ['a']);
  const again = runner.add({ engine: 'tinyasr', modelId: 'b', operation: 'repair' });
  running[0].resolve({ state: 'done' });
  await settled();
  assert.deepEqual(running.map(({ modelId, operation }) => [modelId, operation]), [['a', undefined], ['b', 'repair']]);
  running[1].resolve({ state: 'done' });
  assert.equal((await again).state, 'done');
  assert.equal((await first).state, 'done');
  assert.deepEqual(plain(runner.list()), []);
});

test('the size of Qwen3-ASR in use is stored when a second one comes, also while it needs Repair', async () => {
  for (const [states, target, kept] of [
    [{ [SMALL]: READY }, LARGE, SMALL],
    [{ [LARGE]: DAMAGED }, SMALL, LARGE],
    [{ [SMALL]: DAMAGED }, LARGE, SMALL],
  ]) {
    const { page } = open({ qwenStatus: qwen(states) });
    page.saveRecordingLanguages(['zh']);
    await page.setupQwen3AsrModel(target);
    assert.equal(page.loadSettings().qwen3Asr?.modelId, kept, `${target} beside ${kept}`);
    assert.equal(plain(page.getTranscriptionModel('zh')).modelId, kept);
  }
});

test('a first size of Qwen3-ASR is not written, so that the installed one counts', async () => {
  const { page } = open({ qwenStatus: qwen({}) });
  await page.setupQwen3AsrModel(LARGE);
  assert.equal(page.loadSettings().qwen3Asr?.modelId, undefined);
});
