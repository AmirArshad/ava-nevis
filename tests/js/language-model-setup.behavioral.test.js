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

test('a cancel that comes when Qwen3-ASR is already installed counts as a finished set-up, and any other as a cancel', async () => {
  for (const [answer, states, state, phase] of [
    [{ ok: true, status: 'ready' }, { [SMALL]: READY }, 'done', 'completed'],
    [{ ok: false, code: 'QWEN3_ASR_SETUP_CANCELLED', message: 'Stopped.' }, {}, 'cancelled', 'cancelled'],
  ]) {
    let end = null;
    const { page, run } = open({ qwenStatus: qwen(states), electronAPI: { setupTranscriptionEngine: () => new Promise((resolve) => { end = resolve; }) } });
    const phases = [];
    const update = page.updateQwenDownloadsIndicator;
    page.updateQwenDownloadsIndicator = (event) => { phases.push(event.phase); return update(event); };
    const running = page.setUpLanguageModel({ engine: 'qwen3-asr', modelId: SMALL });
    await settled();
    await page.cancelQwen3AsrSetup();
    assert.equal(run('qwenSetupCancelRequested'), true);
    end(answer);
    const result = plain(await running);
    assert.deepEqual([result.state, result.message, phases.at(-1)], [state, '', phase]);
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
    page.saveLanguageChange(page.languageChoiceHelpers.setChosenLanguages(page.getLanguagePreferences(), ['zh'], page.getLanguageContext()));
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

const tinyStatus = { ok: true, engine: 'tinyasr', status: 'not-installed', supported: true, models: [{ id: 'tinyasr-fa', installed: false, ready: false, displayName: 'TinyASR Persian' }] };

test('the row of a model follows its set-up: waiting, running, failed with the numbers, and gone after a success', async () => {
  const waiting = [];
  const loaded = open({
    electronAPI: {
      getTranscriptionEngineStatus: async ({ engine }) => (engine === 'tinyasr' ? tinyStatus : (engine === 'qwen3-asr' ? qwen({}) : PARAKEET_READY)),
      setupTranscriptionEngine: () => new Promise((resolve) => { waiting.push(resolve); }),
    },
  });
  const { page } = loaded;
  await page.refreshTinyAsrEngineStatus();
  await page.refreshQwen3AsrEngineStatus();
  const row = (id) => page.getModelRow(id);
  assert.equal(row('tinyasr-fa').state, 'not-installed');
  const runner = loaded.run('modelSetupRunner');
  const first = runner.add({ engine: 'tinyasr', modelId: 'tinyasr-fa' });
  const second = runner.add({ engine: 'qwen3-asr', modelId: LARGE });
  await settled();
  assert.deepEqual([row('tinyasr-fa').state, row(LARGE).state], ['downloading', 'waiting']);
  waiting.shift()({ ok: false, code: 'INSUFFICIENT_DISK_SPACE', message: 'Not enough free disk space.', requiredBytes: 120000000, availableBytes: 8000000 });
  await first;
  assert.deepEqual([row('tinyasr-fa').state, row('tinyasr-fa').text], ['no-space', 'Not enough free space on this computer. 120 MB needed · 8 MB free.']);
  await settled();
  waiting.shift()({ ok: false, code: 'INSUFFICIENT_DISK_SPACE', message: 'Not enough free disk space.', requiredBytes: 2000000000, availableBytes: 1000000 });
  await second;
  assert.equal(row(LARGE).text, 'Not enough free space on this computer. 2 GB needed · 1 MB free.');
  const again = runner.add({ engine: 'tinyasr', modelId: 'tinyasr-fa' });
  await settled();
  assert.equal(row('tinyasr-fa').state, 'downloading');
  waiting.shift()({ ok: true });
  await again;
  assert.equal(row('tinyasr-fa').state, 'not-installed');
});
