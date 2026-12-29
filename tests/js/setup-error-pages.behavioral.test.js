'use strict';

/**
 * A failed set-up, check, repair or removal on the page itself: a plain sentence stands there, the text of main
 * is only inside Details, and it names no home folder.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadRendererPage, settle } = require('./renderer-page-helpers');

const PATH = '/home/some.user/.config/avanevis';
const NOT_INSTALLED = { ok: true, status: 'not-installed', supported: true, installed: false, device: 'cpu', adapterId: 'cpu-1' };
const READY = { ok: true, status: 'ready', supported: true, installed: true, device: 'cpu', adapterId: 'cpu-1' };
const QWEN = {
  ok: true, engine: 'qwen3-asr', status: 'ready', supported: true,
  models: [{ id: 'qwen3-asr-0.6b', modelId: 'qwen3-asr-0.6b', installed: true, ready: true, status: 'ready', modelBytes: 1e9 }],
};

/** What stands on the page under an element, and what its Details hold. */
function readErrors(root) {
  const details = root.querySelectorAll('.error-details-text').map((node) => node.textContent);
  const read = (node) => (node.tagName ? (node.className === 'error-details' || node.hidden ? '' : node.childNodes.map(read).join('')) : node.text);
  return { shown: read(root), details };
}

function openEngines(electronAPI = {}) {
  const loaded = loadRendererPage({
    globals: { confirm: () => true },
    electronAPI: {
      getTranscriptionEngineStatus: async (request) => (request?.engine === 'qwen3-asr' ? QWEN : READY),
      getActiveDownloadsState: async () => ({ items: [] }),
      ...electronAPI,
    },
  });
  // On the real page the sentence stands in a card. Details go under it, into the same card.
  const cards = {};
  for (const id of ['parakeet-operation-error', 'onboarding-parakeet-error', 'onboarding-qwen-error']) {
    cards[id] = loaded.document.createElement('div');
    cards[id].append(loaded.byId(id));
  }
  return { ...loaded, card: (id) => readErrors(cards[id]), downloads: () => readErrors(loaded.byId('downloads-popover-list')) };
}

test('a failed Parakeet set-up is said in plain words in Settings and in Downloads, with the text of main in Details', async () => {
  const raw = `EACCES: permission denied, open '${PATH}/parakeet/model.safetensors'`;
  const { page, card, downloads } = openEngines({
    getTranscriptionEngineStatus: async (request) => (request?.engine === 'qwen3-asr' ? QWEN : NOT_INSTALLED),
    setupTranscriptionEngine: async () => ({ ok: false, code: 'PARAKEET_ARTIFACT_INVALID', message: raw }),
  });
  await page.setupParakeetEngine('install', { skipConfirm: true });
  await settle();
  const sentence = 'Parakeet v3 was not set up. A file that is needed could not be opened or saved. Close other programs that may use it, then try again.';
  const kept = "EACCES: permission denied, open '~/.config/avanevis/parakeet/model.safetensors'";
  assert.deepEqual(card('parakeet-operation-error'), { shown: sentence, details: [kept] });

  // Main sends the same failure as an event, from which Downloads has its row.
  page.handleParakeetSetupProgress({ engine: 'parakeet', operationId: 'op-1', operation: 'install', phase: 'error', message: raw });
  assert.ok(downloads().shown.includes(sentence), downloads().shown);
  assert.deepEqual(downloads().details, [kept]);
  assert.doesNotMatch(downloads().shown, /EACCES|some\.user/);
});

test('a failed Check setup and a failed removal of Parakeet say so, and a cancelled job says nothing', async () => {
  const outcomes = {
    validate: { ok: false, code: 'PARAKEET_OUT_OF_MEMORY', message: 'CUDA out of memory. Tried to allocate 2 GiB.' },
    remove: { ok: false, code: 'PARAKEET_SETUP_BUSY', message: 'Wait for active transcription or setup work to finish before removing Parakeet.' },
  };
  const { page, card } = openEngines({
    validateTranscriptionEngine: async () => outcomes.validate,
    removeTranscriptionEngine: async () => outcomes.remove,
  });
  await page.refreshTranscriptionEngineStatus();
  await page.validateParakeetEngine();
  assert.deepEqual(card('parakeet-operation-error'), {
    shown: 'The check of Parakeet v3 did not succeed. This computer ran out of memory. Close other programs, then try again.',
    details: ['CUDA out of memory. Tried to allocate 2 GiB.'],
  });
  await page.removeParakeetEngine();
  assert.match(card('parakeet-operation-error').shown, /^Parakeet v3 was not removed\. It is in use or being set up\./);

  outcomes.validate = { ok: false, code: 'PARAKEET_SETUP_CANCELLED', message: 'Parakeet setup was cancelled.' };
  await page.validateParakeetEngine();
  assert.deepEqual(card('parakeet-operation-error'), { shown: '', details: [] });
});

test('a failed Qwen3-ASR repair and removal are said in the row of the model', async () => {
  const lines = 'Traceback (most recent call last):\n  File "/home/some.user/x.py", line 3\nRuntimeError: bad magic';
  const { page, byId, downloads } = openEngines({
    setupTranscriptionEngine: async () => { throw new Error(`Error invoking remote method 'setup-transcription-engine': Error: ${lines}`); },
    removeTranscriptionEngine: async () => ({ ok: false, code: 'QWEN3_ASR_REMOVE_REFUSED', message: `Refused to remove ${PATH}/qwen` }),
  });
  await page.refreshQwen3AsrEngineStatus();
  await page.setupQwen3AsrModel('qwen3-asr-0.6b', { repair: true });
  await settle();
  for (const place of [readErrors(byId('qwen-model-list')), downloads()]) {
    assert.match(place.shown, /Qwen3-ASR was not repaired\. Try again\. If it still fails, restart AvaNevis\./);
    assert.doesNotMatch(place.shown, /Traceback|remote method|some\.user|RuntimeError/);
    assert.deepEqual(place.details, [lines.replace('/home/some.user', '~')]);
  }
  await page.removeQwen3AsrModel('qwen3-asr-0.6b');
  const row = readErrors(byId('qwen-model-list'));
  assert.match(row.shown, /Qwen3-ASR was not removed\. Close other programs that may use its files, then try again\./);
  assert.deepEqual(row.details, ['Refused to remove ~/.config/avanevis/qwen']);
});

test('the first-run setup shows a failed engine set-up the same way, and Details stay open while the page redraws', async () => {
  const { page, run, set, card, byId } = openEngines();
  set({ parakeetEngineStatus: NOT_INSTALLED, qwenEngineStatus: QWEN });
  run("parakeetEngineOperationError = describeEngineFailure('parakeet', 'install', { code: 'PARAKEET_RUNTIME_INVALID', message: 'worker exited with code 3221225781' })");
  const draw = () => page.renderOnboardingParakeetDrawer(page.getOnboardingTranscriptionView({ platform: 'linux', arch: 'x64', parakeetStatus: NOT_INSTALLED }));
  draw();
  const read = card('onboarding-parakeet-error');
  assert.match(read.shown, /^Parakeet v3 was not set up\. /);
  assert.doesNotMatch(read.shown, /3221225781/);
  assert.deepEqual(read.details, ['worker exited with code 3221225781']);
  const text = byId('onboarding-parakeet-error').parentElement.querySelector('.error-details-text');
  draw();
  assert.equal(byId('onboarding-parakeet-error').parentElement.querySelector('.error-details-text'), text, 'the same view, so an open one stays open');
  run("parakeetEngineOperationError = ''");
  draw();
  assert.deepEqual(card('onboarding-parakeet-error'), { shown: '', details: [] });
});
