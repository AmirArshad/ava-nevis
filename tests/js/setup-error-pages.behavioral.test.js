'use strict';

/**
 * A failed set-up, check, repair or removal on the page itself: a plain sentence stands there, the text of main
 * is only inside Details, and it names no home folder.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { sanitizeUpdaterError } = require('../../src/main/updater-service');
const { loadRendererPage, settle } = require('./renderer-page-helpers');
const { languagePage } = require('./language-page-fixture');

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

const PARAKEET = 'parakeet-tdt-0.6b-v3';

function openEngines(electronAPI = {}) {
  const loaded = loadRendererPage({
    globals: { confirm: () => true },
    electronAPI: {
      getTranscriptionEngineStatus: async (request) => (request?.engine === 'qwen3-asr' ? QWEN : READY),
      getActiveDownloadsState: async () => ({ items: [] }),
      getSystemInfo: async () => ({}),
      ...electronAPI,
    },
  });
  loaded.page.loadTranscriptionPreferences();
  // On the real page the sentence stands in a card. Details go under it, into the same card.
  const cards = {};
  for (const id of ['onboarding-parakeet-error', 'onboarding-qwen-error']) {
    cards[id] = loaded.document.createElement('div');
    cards[id].append(loaded.byId(id));
  }
  const view = languagePage(loaded);
  const modelCard = (modelId) => {
    view.showAll();
    return readErrors(loaded.byId('languages-all-list').children.find((card) => card.dataset.modelId === modelId));
  };
  return { ...loaded, ...view, modelCard, card: (id) => readErrors(cards[id]), downloads: () => readErrors(loaded.byId('downloads-popover-list')), toast: () => readErrors(loaded.byId('app-toast')) };
}

test('a failed Parakeet set-up is said in plain words in Settings and in Downloads, with the text of main in Details', async () => {
  const raw = `EACCES: permission denied, open '${PATH}/parakeet/model.safetensors'`;
  const { page, click, answer, modelCard, downloads } = openEngines({
    getTranscriptionEngineStatus: async (request) => (request?.engine === 'qwen3-asr' ? QWEN : NOT_INSTALLED),
    setupTranscriptionEngine: async () => ({ ok: false, code: 'PARAKEET_ARTIFACT_INVALID', message: raw }),
  });
  await page.refreshTranscriptionEngineStatus();
  await click('download', PARAKEET);
  await answer('yes');
  const sentence = 'Parakeet v3 was not set up. A file that is needed could not be opened or saved. Close other programs that may use it, then try again.';
  const kept = "EACCES: permission denied, open '~/.config/avanevis/parakeet/model.safetensors'";
  const shown = modelCard(PARAKEET);
  assert.ok(shown.shown.includes(sentence), shown.shown);
  assert.deepEqual(shown.details, [kept]);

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
  const { page, click, answer, find, toast, byId } = openEngines({
    validateTranscriptionEngine: async () => outcomes.validate,
    removeTranscriptionEngine: async () => outcomes.remove,
  });
  await page.refreshTranscriptionEngineStatus();
  await click('check', PARAKEET);
  assert.match(toast().shown, /The check of Parakeet v3 did not succeed\. This device ran out of memory\. Close other programs, then try again\./);
  assert.deepEqual(toast().details, ['CUDA out of memory. Tried to allocate 2 GiB.']);
  assert.ok(find('repair', PARAKEET), 'the card is as before');
  await click('remove', PARAKEET);
  await answer('remove');
  assert.match(toast().shown, /Parakeet v3 was not removed\. It is in use or being set up\./);
  assert.ok(find('remove', PARAKEET), 'it is still there');

  outcomes.validate = { ok: false, code: 'PARAKEET_SETUP_CANCELLED', message: 'Parakeet setup was cancelled.' };
  byId('app-toast').replaceChildren();
  await click('check', PARAKEET);
  assert.equal(toast().shown, '');
});

test('a failed Qwen3-ASR repair and removal are said in the card of the model and in a message', async () => {
  const lines = 'Traceback (most recent call last):\n  File "/home/some.user/x.py", line 3\nRuntimeError: bad magic';
  const { page, click, answer, modelCard, downloads, toast } = openEngines({
    setupTranscriptionEngine: async () => { throw new Error(`Error invoking remote method 'setup-transcription-engine': Error: ${lines}`); },
    removeTranscriptionEngine: async () => ({ ok: false, code: 'QWEN3_ASR_REMOVE_REFUSED', message: `Refused to remove ${PATH}/qwen` }),
  });
  await page.refreshQwen3AsrEngineStatus();
  await click('repair', 'qwen3-asr-0.6b');
  for (const place of [modelCard('qwen3-asr-0.6b'), downloads()]) {
    assert.match(place.shown, /Qwen3-ASR was not repaired\. Try again\. If it still fails, restart AvaNevis\./);
    assert.doesNotMatch(place.shown, /Traceback|remote method|some\.user|RuntimeError/);
    assert.deepEqual(place.details, [lines.replace('/home/some.user', '~')]);
  }
  await click('remove', 'qwen3-asr-0.6b');
  await answer('remove');
  assert.match(toast().shown, /Qwen3-ASR was not removed\. Close other programs that may use its files, then try again\./);
  assert.deepEqual(toast().details, ['Refused to remove ~/.config/avanevis/qwen']);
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

const ADDONS_READY = {
  features: {
    diarization: { engine: 'speakrs', status: 'ready', setupComplete: true, availability: { supported: true, acceleration: 'cuda' } },
    summary: { status: 'ready', setupComplete: true, availability: { supported: true, acceleration: 'cuda' } },
  },
};

test('a failed set-up of Speaker Identification says it on its card, with the text of main in Details', async () => {
  const raw = `EPERM: operation not permitted, rename '${PATH}/ai/speakrs.tmp'`;
  const { page, byId, document } = loadRendererPage({
    electronAPI: { getAiAddonStatus: async () => ({ features: { ...ADDONS_READY.features, diarization: { ...ADDONS_READY.features.diarization, status: 'notConfigured', setupComplete: false } } }) },
  });
  const card = document.createElement('div');
  card.append(byId('diarization-progress-text'));
  await page.withAiAddonSetupAction('diarization', byId('setup-diarization-btn'), 'Setting up…', 'Speaker Identification setup',
    async () => { throw new Error(`Error invoking remote method 'setup-diarization': Error: ${raw}`); });
  const read = readErrors(card);
  assert.equal(read.shown, 'Speaker Identification was not set up. A file that is needed could not be opened or saved. Close other programs that may use it, then try again.');
  assert.deepEqual(read.details, ["EPERM: operation not permitted, rename '~/.config/avanevis/ai/speakrs.tmp'"]);
});

test('a stored error of Speaker Identification from an earlier version stands in plain words on its card', async () => {
  const raw = `Speakrs exited with code 101: thread 'main' panicked at ${PATH}/src/main.rs`;
  const { page, byId, document } = loadRendererPage({ electronAPI: { getAiAddonStatus: async () => ADDONS_READY } });
  const card = document.createElement('div');
  card.append(byId('diarization-status-text'));
  page.updateAiAddonSettings({ features: { ...ADDONS_READY.features, diarization: { ...ADDONS_READY.features.diarization, status: 'error', setupComplete: false, error: raw } } });
  const read = readErrors(card);
  assert.match(read.shown, /^Speaker Identification .*\.$/);
  assert.doesNotMatch(read.shown, /code 101|panicked|some\.user/);
  assert.deepEqual(read.details, [raw.replace('/home/some.user', '~')]);
});

test('add-ons that cannot be read say so above the cards, and the sentence goes away once they can', async () => {
  let fails = true;
  const { page, byId } = loadRendererPage({
    electronAPI: { getAiAddonStatus: async () => { if (fails) throw new Error("Error invoking remote method 'get-ai-addon-status': Error: spawn EAGAIN"); return ADDONS_READY; } },
  });
  await page.refreshAiAddonSettings();
  const row = byId('ai-addon-retry-row');
  assert.equal(row.hidden, false);
  assert.deepEqual(readErrors(row), { shown: 'The AI add-ons could not be checked. Select Retry.', details: ['spawn EAGAIN'] });
  fails = false;
  await page.refreshAiAddonSettings();
  assert.equal(row.hidden, true);
  assert.deepEqual(readErrors(row).details, []);
});

test('a failed check of an add-on is said in a message with Details, and a cancelled one says nothing', () => {
  const { page } = loadRendererPage();
  const said = [];
  page.showAppToast = (message, tone, _action, options) => said.push([message, tone, options.details]);
  page.reportAiAddonFailure('diarization', 'validate', new Error('Speakrs exited with code 101'));
  page.reportAiAddonFailure('diarization', 'validate', Object.assign(new Error('Stopped.'), { code: 'AI_ADDON_SETUP_CANCELLED' }));
  assert.deepEqual(said, [['The check of Speaker Identification did not succeed. It did not pass the test of its files. Restart AvaNevis, then select Check setup.', 'error', 'Speakrs exited with code 101']]);
});

test('the GPU page says in plain words why a check failed, and the Details go when the next one works', async () => {
  const checkGPU = { hasGPU: false, probeError: 'nvidia-smi could not start: spawn EACCES /home/some.user/bin' };
  const answers = { getPlatform: async () => 'linux', getArch: async () => 'x64', checkGPU: async () => checkGPU, checkCUDA: async () => ({ installed: false }), getAiAddonStatus: async () => ADDONS_READY };
  const { page, byId, document } = loadRendererPage({ electronAPI: answers });
  const cards = ['direct-gpu-guidance-body', 'gpu-description'].map((id) => {
    const card = document.createElement('div');
    card.append(byId(id));
    return card;
  });
  await page.checkGPUStatus();
  const [guidance] = cards.map(readErrors);
  assert.equal(guidance.shown, 'The NVIDIA driver did not answer as expected. Restart the computer or update the driver, then select Re-check.');
  assert.deepEqual(guidance.details, ['nvidia-smi could not start: spawn EACCES ~/bin']);

  answers.checkGPU = async () => { throw new Error("Error invoking remote method 'check-gpu': Error: boom"); };
  page.window.electronAPI.checkGPU = answers.checkGPU;
  await page.checkGPUStatus();
  assert.deepEqual(readErrors(cards[1]), { shown: 'The GPU could not be checked. Restart AvaNevis, then look here again.', details: ['boom'] });
  page.window.electronAPI.checkGPU = async () => ({ hasGPU: true, gpuName: 'RTX', driverVersion: '590.10', computeCapability: '8.6' });
  await page.checkGPUStatus();
  assert.deepEqual(readErrors(cards[1]).details, []);
});

test('a failed update says it in Settings and in the update window, with the technical text in Details', () => {
  const { page, byId, document } = loadRendererPage();
  const card = document.createElement('div');
  card.append(byId('update-settings-error'));
  const around = document.createElement('div');
  around.append(byId('update-popover-error'));
  byId('update-popover-error').append(byId('update-popover-error-text'));
  page.applyIncomingUpdateState({ seq: 1, status: 'error', error: { code: 'UPDATE_ERROR', step: 'download', message: `ENOTEMPTY: rmdir '${PATH}/pending'` } }, { isHydration: false });
  const expected = { shown: 'Could not download the update. Try again later.', details: ["ENOTEMPTY: rmdir '~/.config/avanevis/pending'"] };
  assert.deepEqual(readErrors(card), expected);
  assert.equal(byId('update-popover-error-text').textContent, expected.shown);
  assert.deepEqual(readErrors(byId('update-popover-error')).details, [], 'the alert that is read out holds only the sentence');
  assert.deepEqual(readErrors(around).details, expected.details);
  page.applyIncomingUpdateState({ seq: 2, status: 'up-to-date' }, { isHydration: false });
  assert.deepEqual([readErrors(card).details, readErrors(around).details], [[], []]);
});

/** The page after the installer of the update threw. The reply and the pushed status are those of main. */
async function failTheInstall(error) {
  const loaded = loadRendererPage();
  const { page, byId, document } = loaded;
  const sanitized = sanitizeUpdaterError(error, 'install');
  const base = { mode: 'in-app', currentVersion: '0.5.4', availableVersion: '0.5.5' };
  const card = document.createElement('div');
  card.append(byId('update-settings-error'));
  const around = document.createElement('div');
  around.append(byId('update-popover-error'));
  byId('update-popover-error').append(byId('update-popover-error-text'));
  page.applyIncomingUpdateState({ ...base, seq: 1, status: 'ready-to-install', error: null }, { isHydration: true });
  page.window.electronAPI.installUpdateNow = async () => {
    page.applyIncomingUpdateState({ ...base, seq: 2, status: 'installing', error: null });
    const state = { ...base, seq: 3, status: 'ready-to-install', error: sanitized };
    page.applyIncomingUpdateState(state);
    return { ok: false, code: sanitized.code, message: sanitized.message, state };
  };
  await page.handleInstallUpdateNow();
  return { ...loaded, base, places: () => [readErrors(card), { shown: byId('update-popover-error').hidden ? '' : byId('update-popover-error-text').textContent, details: readErrors(around).details }] };
}

test('an install that main could not start says so in plain words in both update views, and can be tried again', async () => {
  const { page, byId, base, places } = await failTheInstall(new Error("EPERM: open '/home/some.user/pending'"));
  const expected = { shown: 'Could not install the update. Try again later.', details: ["EPERM: open '~/pending'"] };
  assert.deepEqual(places(), [expected, expected]);
  assert.equal(byId('update-settings-primary-btn').dataset.action, 'install');
  const log = byId('progress-log').textContent;
  assert.match(log, /Could not install the update\. Try again later\. \(EPERM: open '~\/pending'\)/);

  // A refusal comes with a sentence of its own, which takes the place of the older failure.
  const state = { ...base, seq: 4, status: 'ready-to-install', error: { code: 'UPDATE_ERROR', step: 'install', message: 'EPERM' } };
  page.window.electronAPI.installUpdateNow = async () => ({ ok: false, code: 'UPDATE_BLOCKED_IMPORT_SAVE', message: 'Wait for the audio import to finish saving before restarting to update.', state });
  await page.handleInstallUpdateNow();
  const refused = { shown: 'Wait for the audio import to finish saving before restarting to update.', details: [] };
  assert.deepEqual(places(), [refused, refused]);
});

test('an install that fails for a known reason needs no Details', async () => {
  const { places } = await failTheInstall(Object.assign(new Error('write'), { code: 'ENOSPC' }));
  const expected = { shown: 'There is not enough free space on this computer for the update. Free some space, then try again.', details: [] };
  assert.deepEqual(places(), [expected, expected]);
});

test('a download that fails the same way twice keeps its plain sentence', async () => {
  const { page, byId } = loadRendererPage();
  const error = sanitizeUpdaterError(new Error(`EPERM: open '${PATH}/pending'`), 'download');
  const failed = (seq) => ({ mode: 'in-app', seq, status: 'error', availableVersion: '0.5.5', error });
  page.applyIncomingUpdateState(failed(1));
  page.window.electronAPI.downloadUpdate = async () => {
    page.applyIncomingUpdateState({ ...failed(2), status: 'downloading', error: null });
    page.applyIncomingUpdateState(failed(3));
    return { ok: false, code: error.code, message: error.message, state: failed(3) };
  };
  await page.handleUpdateAction('download');
  assert.equal(byId('update-settings-error').textContent, 'Could not download the update. Try again later.');
});

test('the two logs keep the technical text of an error without the home folder and the prefix of Electron', async () => {
  const { page, byId } = loadRendererPage({ electronAPI: { getAiAddonStatus: async () => ADDONS_READY } });
  const logs = () => [byId('progress-log').textContent, byId('ai-addon-log-output').textContent];
  const reject = async () => { throw new Error("Error invoking remote method 'remove-diarization': Error: EACCES: permission denied, unlink '/home/some.user/.config/avanevis/model'"); };
  await page.withAiAddonAction('diarization', 'remove', byId('remove-diarization-btn'), 'Removing…', reject);
  for (const log of logs()) {
    assert.match(log, /EACCES: permission denied, unlink '~\/\.config\/avanevis\/model'/);
    assert.doesNotMatch(log, /some\.user|remote method/);
  }
  // Every other place writes through the same two functions, also one that puts words before the error.
  page.addLog("Preflight checks failed: Error invoking remote method 'x': TypeError: C:\\Users\\Some User\\AppData\\y", 'error');
  page.appendAiAddonLog('ERROR: /Users/some.user/x\nsecond line');
  assert.match(logs()[0], /Preflight checks failed: ~\\AppData\\y/);
  assert.match(logs()[1], /ERROR: ~\/x\n\[[^\]]+\] second line/);
});

test('a set-up that is cancelled is no error, also when an earlier one had failed', async () => {
  let send;
  const { page, byId, run } = loadRendererPage({ electronAPI: { getAiAddonStatus: async () => ADDONS_READY, onAiAddonProgress: (listener) => { send = listener; } } });
  page.setupAiAddonSettingsListeners();
  // Main sends the state from before the retry, which is the earlier failure.
  const event = { feature: 'summary', modelId: 'm', phase: 'cancelled', status: 'error', percent: 0, message: 'Summaries & Chat setup was cancelled. Partial downloads were removed.' };
  send(event);
  const { error, percent, message } = run('aiAddonDownloadState.summary');
  assert.deepEqual([error, percent, message], [false, 0, event.message]);
  const cancel = async () => { throw new Error(`Error invoking remote method 'x': Error: ${event.message}`); };
  await page.withAiAddonSetupAction('summary', byId('setup-summary-btn'), 'Setting up…', 'Summary setup', cancel);
  await page.withAiAddonAction('summary', 'validate', byId('validate-summary-btn'), 'Checking…', cancel);
  const entries = byId('progress-log').children;
  assert.equal(entries.filter((entry) => entry.textContent.includes('was cancelled')).length, 3);
  assert.deepEqual(entries.filter((entry) => entry.classList.contains('error') || /failed/.test(entry.textContent)).map((entry) => entry.textContent), []);
  assert.doesNotMatch(byId('ai-addon-log-output').textContent, /ERROR/);

  // What a job says that was stopped in the middle is not for the card.
  run('aiAddonDownloadState.summary.cancelling = true');
  await page.withAiAddonSetupAction('summary', byId('setup-summary-btn'), 'Setting up…', 'Summary setup',
    async () => { throw new Error("Error invoking remote method 'x': Error: EPERM: unlink '/home/some.user/x'"); });
  assert.equal(run('aiAddonDownloadState.summary.message'), 'Cancelled.');
  assert.match(byId('progress-log').textContent, /EPERM: unlink '~\/x'/);
});
