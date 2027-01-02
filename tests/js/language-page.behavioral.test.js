'use strict';

// Settings > Transcription on the real page scripts, with a made-up main: what a person sees and does there.

const test = require('node:test');
const assert = require('node:assert/strict');
const { facts, part, source } = require('./download-facts-fixtures');
const { loadRendererPage, plain } = require('./renderer-page-helpers');
const { languagePage } = require('./language-page-fixture');

const PARAKEET = 'parakeet-tdt-0.6b-v3';
const SMALL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';

const modelFacts = facts({ totalBytes: 38000000, parts: [part({ kind: 'model', bytes: 36000000, licenses: ['Apache-2.0'], sources: [source()] })] });
const tinyModel = (id, ready) => ({ id, installed: ready, ready, modelBytes: 38000000, modelFacts, downloadFacts: ready ? null : modelFacts });
const tinyStatus = (installed) => ({
  ok: true, engine: 'tinyasr', status: 'ready', supported: true,
  models: ['tinyasr-fa', 'tinyasr-he', 'tinyasr-ar'].map((id) => tinyModel(id, installed.includes(id))),
});
const qwenStatus = (supported = true) => ({
  ok: true, engine: 'qwen3-asr', status: supported ? 'ready' : 'unsupported', supported,
  models: [SMALL, LARGE].map((id) => ({ id, installed: id === SMALL, ready: id === SMALL, modelBytes: 1e9, downloadFacts: id === LARGE ? modelFacts : null })),
});
const PARAKEET_READY = { ok: true, status: 'ready', installed: true, device: 'cpu', adapterId: 'cpu-1', storageBytes: 669000000 };

/** The page with `languages` chosen (the first is the usual one) and the status of every engine read. */
async function open({ languages = ['en', 'fr', 'fa'], tiny = ['tinyasr-fa'], parakeet = PARAKEET_READY, store = false, electronAPI = {}, settings = {} } = {}) {
  const calls = [];
  const loaded = loadRendererPage({
    electronAPI: {
      getTranscriptionEngineStatus: async ({ engine }) => ({ parakeet, 'qwen3-asr': qwenStatus(!store), tinyasr: tinyStatus(tiny) })[engine],
      removeTranscriptionEngine: async (request) => { calls.push(['remove', request.modelId || request.engine]); return { ok: true }; },
      setupTranscriptionEngine: async (request) => { calls.push(['setup', request.modelId || request.engine]); return { ok: true, status: 'ready' }; },
      getActiveDownloadsState: async () => ({ items: [] }),
      getSystemInfo: async () => ({}),
      ...electronAPI,
    },
  });
  const { page, run, byId, document, set } = loaded;
  set({ cachedDistributionMode: { isStoreBuild: store } });
  page.loadTranscriptionPreferences();
  page.saveSettings({ recordingLanguages: languages, usualLanguage: languages[0], languageModels: {}, ...settings });
  page.setupTranscriptionEngineSettings();
  await page.refreshTranscriptionEngineStatus();
  await page.refreshQwen3AsrEngineStatus();
  await page.refreshTinyAsrEngineStatus();
  page.renderLanguagePage();
  const view = languagePage(loaded);
  const lines = () => byId('languages-lines').children;
  const line = (code) => lines().find((element) => element.dataset.code === code);
  const press = async (code, action) => {
    view.showLine(code);
    const button = line(code).querySelectorAll('button').find((node) => node.dataset.action === action);
    assert.ok(button, `${action} on ${code}`);
    button.click();
    await view.settled();
  };
  const actions = (code) => { view.showLine(code); return line(code).querySelectorAll('button').filter((node) => node.dataset.action).map((node) => node.textContent); };
  const sentence = () => byId('languages-sentence').textContent;
  const chosen = () => plain(page.loadSettings().recordingLanguages);
  return { ...loaded, ...view, calls, lines, line, press, actions, sentence, chosen };
}

test('one line per language with its model, the usual one marked, and a weak one said', async () => {
  const view = await open({ languages: ['en', 'he'] });
  assert.deepEqual(view.lines().map((element) => element.querySelector('button').textContent), ['EnglishPreferredParakeet v3', 'HebrewTinyASR']);
  assert.match(view.line('he').textContent, /Accuracy may be lower for this language\./);
  assert.equal(view.sentence(), 'New recordings default to English.');
});

test('with no language the page says so and has no line', async () => {
  const view = await open({ languages: [] });
  assert.equal(view.sentence(), 'Add a language to get started.');
  assert.equal(view.lines().length, 0);
});

test('an open line says state, model, size, reason and Details, and offers what can be done', async () => {
  const view = await open();
  assert.deepEqual(view.actions('fa'), ['Set as preferred', 'Repair', 'Remove language']);
  const text = view.line('fa').textContent;
  assert.match(text, /In useTinyASR Persian38 MB/);
  assert.match(text, /Small download that uses little storage and needs no graphics card\./);
  assert.match(text, /From huggingface\.co[\s\S]*Apache 2\.0/);
  assert.equal(view.line('fa').querySelector('button').getAttribute('aria-expanded'), 'true');
});

test('Set as preferred moves the mark; the only language has no Remove', async () => {
  const view = await open();
  await view.press('fa', 'usual');
  assert.equal(view.page.loadSettings().usualLanguage, 'fa');
  assert.match(view.line('fa').textContent, /Preferred/);
  assert.equal(view.sentence(), 'New recordings default to Persian.');
  const single = await open({ languages: ['en'] });
  assert.deepEqual(single.actions('en'), ['Check setup', 'Repair']);
});

test('another model is chosen in the open line, with the recommended one marked', async () => {
  const view = await open({ languages: ['cs'], tiny: [] });
  view.showLine('cs');
  const radios = view.line('cs').querySelectorAll('input').filter((input) => input.type === 'radio');
  assert.ok(radios.length > 1);
  assert.match(view.line('cs').textContent, /TinyASR Czech, Polish, and Slovak · Recommended/);
  const other = radios.find((input) => !input.checked);
  other.fire('change');
  assert.equal(plain(view.page.loadSettings().languageModels).cs, other.value);
  assert.equal(view.line('cs').querySelector('button').textContent.includes('TinyASR'), false);
});

test('removing a language with a model of its own offers to remove the model, ticked', async () => {
  for (const [tick, removed] of [[true, [['remove', 'tinyasr-fa']]], [false, []]]) {
    const view = await open();
    await view.press('fa', 'remove-language');
    const box = view.dialog().querySelectorAll('input')[0];
    assert.equal(box.checked, true);
    box.checked = tick;
    box.fire('change');
    const text = await view.answer('remove');
    assert.match(text, /Remove Persian\?/);
    assert.match(text, /Also remove TinyASR Persian from this computer · 38 MB/);
    assert.deepEqual(view.calls, removed);
    assert.deepEqual(view.chosen(), ['en', 'fr']);
    assert.equal(view.document.activeElement.dataset.focusKey, 'line:fr', 'the focus is on the line before it');
  }
});

test('a shared model stays and the question says so; removing the usual one makes the next one usual', async () => {
  const view = await open({ languages: ['en', 'fr'] });
  await view.press('en', 'remove-language');
  const text = await view.answer('remove');
  assert.match(text, /French will become your preferred language\./);
  assert.match(text, /French still uses Parakeet v3\. It will stay on this computer\./);
  assert.deepEqual([view.calls, view.chosen(), view.page.loadSettings().usualLanguage], [[], ['fr'], 'fr']);
  assert.deepEqual(view.actions('fr').includes('Remove'), false);
});

test('when main refuses the removal of the model, the language stays too and the page says why', async () => {
  const view = await open({
    electronAPI: { removeTranscriptionEngine: async () => ({ ok: false, code: 'TINYASR_SETUP_BUSY', message: 'Wait for active transcription or setup work to finish before removing TinyASR.' }) },
  });
  await view.press('fa', 'remove-language');
  await view.answer('remove');
  assert.deepEqual(view.chosen(), ['en', 'fr', 'fa']);
  assert.match(view.byId('app-toast').textContent, /not removed/);
});

/** Persian while its model downloads, with the question before its removal open. `end` ends the download. */
async function openWhileDownloading(electronAPI = {}) {
  const tiny = [];
  let end;
  const cancels = [];
  const view = await open({
    tiny,
    electronAPI: {
      setupTranscriptionEngine: () => new Promise((resolve) => { end = resolve; }),
      cancelTranscriptionEngineSetup: async ({ engine }) => { cancels.push(engine); return { ok: true }; },
      ...electronAPI,
    },
  });
  // The page of the tests has no running clock, and the wait for the end needs one.
  view.page.setTimeout = (run, ms) => setTimeout(run, ms).unref();
  await view.press('fa', 'download');
  await view.answer('yes');
  const progress = (phase) => view.page.handleParakeetSetupProgress({ engine: 'tinyasr', modelId: 'tinyasr-fa', operationId: 'op', operation: 'install', phase, percent: 43, cancellable: true });
  progress('downloading');
  await view.press('fa', 'remove-language');
  const until = async (isTrue) => { for (let i = 0; i < 100 && !isTrue(); i += 1) await new Promise((resolve) => { setTimeout(resolve, 20); }); };
  return {
    ...view, cancels, until,
    stopped: async () => { progress('cancelled'); end({ ok: false, code: 'AI_ADDON_SETUP_CANCELLED', message: 'Stopped.' }); await until(() => view.chosen().length === 2); },
    finished: async () => { tiny.push('tinyasr-fa'); progress('completed'); end({ ok: true, status: 'ready' }); await view.settled(); },
    toast: () => view.byId('app-toast').textContent,
  };
}

test('a language that goes while its model downloads offers to stop the download, ticked', async () => {
  const view = await openWhileDownloading();
  assert.equal(view.dialog().querySelectorAll('input')[0].checked, true);
  assert.match(await view.answer('remove'), /Also stop the download of TinyASR Persian$/);
  assert.deepEqual([view.cancels, view.chosen()], [['tinyasr'], ['en', 'fr', 'fa']], 'the language waits for the stop');
  assert.match(view.line('fa').textContent, /Stopping…/);
  await view.stopped();
  assert.deepEqual([view.chosen(), view.page.getModelRow('tinyasr-fa').state], [['en', 'fr'], 'not-installed']);

  const kept = await openWhileDownloading();
  const box = kept.dialog().querySelectorAll('input')[0];
  box.checked = false;
  box.fire('change');
  await kept.answer('remove');
  assert.deepEqual([kept.cancels, kept.chosen(), kept.page.getModelRow('tinyasr-fa').state], [[], ['en', 'fr'], 'downloading']);
});

test('a stop that comes too late says that the model is there, also when it was ready before the answer', async () => {
  const late = await openWhileDownloading();
  await late.answer('remove');
  await late.finished();
  await late.until(() => late.chosen().length === 2);
  const before = await openWhileDownloading();
  await before.finished();
  await before.answer('remove');
  for (const view of [late, before]) {
    assert.deepEqual([view.chosen(), view.calls], [['en', 'fr'], []]);
    assert.match(view.toast(), /TinyASR Persian already finished downloading\. You can remove it under All models\./);
  }
  assert.deepEqual(before.cancels, []);
});

test('a stop that fails, or that a running recording forbids, changes nothing and says so', async () => {
  const view = await openWhileDownloading({ cancelTranscriptionEngineSetup: async () => { throw new Error('no answer'); } });
  await view.answer('remove');
  assert.deepEqual(view.chosen(), ['en', 'fr', 'fa']);
  assert.match(view.toast(), /Couldn’t stop the TinyASR Persian download, so Persian wasn’t removed\. Try again\./);

  const recording = await openWhileDownloading();
  recording.set({ recordingState: 'recording', activeRecordingTranscriptionSelection: { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' } });
  await recording.answer('remove');
  assert.deepEqual([recording.cancels, recording.chosen()], [[], ['en', 'fr', 'fa']]);
  assert.match(recording.toast(), IN_USE);
});

test('a stop that never ends gives up, and the language stays', async () => {
  const view = await openWhileDownloading();
  const start = Date.now();
  let now = start;
  view.page.Date = class extends Date { static now() { return now; } };
  await view.answer('remove');
  now = start + 31000;
  await view.until(() => view.toast());
  assert.deepEqual(view.chosen(), ['en', 'fr', 'fa']);
  assert.match(view.toast(), /Couldn’t stop the TinyASR Persian download, so Persian wasn’t removed/);
});

const IN_USE = /A recording, transcription, summary or Chat answer is running\. Try again when it has finished\./;

test('while a recording runs, the model that it needs stays, with its language and with the reason', async () => {
  for (const [state, selection] of [
    ['recording', { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' }], ['stopping', { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' }],
    // Not kept yet at the start: then the language on Record counts.
    ['starting', null],
  ]) {
    const view = await open(selection ? {} : { languages: ['fa', 'en'], settings: { transcriptionLanguage: 'fa' } });
    view.page.loadTranscriptionPreferences();
    const before = view.chosen();
    view.set({ recordingState: state, activeRecordingTranscriptionSelection: selection });
    await view.press('fa', 'remove-language');
    await view.answer('remove');
    assert.deepEqual([view.calls, view.chosen()], [[], before], state);
    assert.match(view.byId('app-toast').textContent, IN_USE);
    await view.click('remove', 'tinyasr-fa');
    await view.answer('remove');
    assert.deepEqual(view.calls, [], '"All models" too');
    view.set({ recordingState: 'idle', activeRecordingTranscriptionSelection: null });
    await view.press('fa', 'remove-language');
    await view.answer('remove');
    assert.deepEqual(view.calls, [['remove', 'tinyasr-fa']], 'afterwards it goes');
  }
});

test('a recording in another language stops no removal, and one in Parakeet v3 keeps Parakeet v3', async () => {
  const view = await open();
  view.set({ recordingState: 'recording', activeRecordingTranscriptionSelection: { engine: 'parakeet', language: 'fr' } });
  await view.click('remove', PARAKEET);
  await view.answer('remove');
  assert.deepEqual(view.calls, []);
  await view.press('fa', 'remove-language');
  await view.answer('remove');
  assert.deepEqual([view.calls, view.chosen()], [[['remove', 'tinyasr-fa']], ['en', 'fr']]);
  // Its model stays, so the language of the recording itself can go.
  await view.press('fr', 'remove-language');
  await view.answer('remove');
  assert.deepEqual(view.chosen(), ['en']);
});

test('"All models" removes a used model only after naming the languages that lose it', async () => {
  const view = await open();
  await view.click('remove', PARAKEET);
  const text = await view.answer('remove');
  assert.match(text, /The Parakeet v3 model and its CPU runtime files will be removed from this computer\./);
  assert.match(text, /English and French can’t be transcribed until you download a model for them again\./);
  assert.deepEqual(view.calls, [['remove', 'parakeet']]);
  assert.deepEqual(view.chosen(), ['en', 'fr', 'fa']);
});

test('a Store build has no Qwen3-ASR and says that a removal of Parakeet deletes the model', async () => {
  const view = await open({ store: true, parakeet: { ...PARAKEET_READY, bundledRuntime: true } });
  view.showAll();
  assert.ok(!view.byId('languages-all-list').children.some((card) => card.dataset.modelId === SMALL));
  await view.click('remove', PARAKEET);
  assert.match(await view.answer('cancel'), /The downloaded Parakeet v3 model will be removed from this computer\./);
});

test('a Mac has no choice between processor and NVIDIA card', async () => {
  const view = await open({ parakeet: { ...PARAKEET_READY, device: 'metal', adapterId: 'mlx', availableAdapters: [{ adapterId: 'mlx', device: 'metal' }] } });
  view.showLine('en');
  assert.equal(view.line('en').querySelectorAll('select').length, 0);
  assert.match(view.line('en').textContent, /Runs on: Apple Silicon GPU \(Metal\)/);
});

test('a missing model says "Download needed", and its download is asked with size and source', async () => {
  const view = await open({ tiny: [] });
  view.showLine('fa');
  assert.match(view.line('fa').textContent, /Download needed/);
  await view.press('fa', 'download');
  assert.deepEqual(view.calls, []);
  const question = await view.answer('yes');
  assert.match(question, /Download TinyASR Persian to this computer\?/);
  assert.match(question, /38 MB[\s\S]*huggingface\.co/);
  assert.deepEqual(view.calls, [['setup', 'tinyasr-fa']]);
});

test('a download without space shows the numbers, and "Dismiss" puts the card back', async () => {
  const view = await open({
    tiny: [],
    electronAPI: { setupTranscriptionEngine: async () => ({ ok: false, code: 'INSUFFICIENT_DISK_SPACE', message: 'x', requiredBytes: 46000000, availableBytes: 8000000 }) },
  });
  await view.press('fa', 'download');
  await view.answer('yes');
  assert.match(view.line('fa').textContent, /Not enough free space on this computer\. 46 MB needed · 8 MB free\./);
  assert.deepEqual(view.actions('fa'), ['Set as preferred', 'Try again', 'Dismiss', 'Remove language']);
  assert.match(view.byId('languages-announcer').textContent, /TinyASR Persian: Not enough space\./);
  await view.press('fa', 'skip');
  assert.deepEqual(view.actions('fa'), ['Set as preferred', 'Download', 'Remove language']);
});

test('adding a language: the search finds it, a weak one says so, and its line opens', async () => {
  const view = await open({ languages: ['en'] });
  view.byId('languages-add').click();
  await view.settled();
  const search = view.dialog().querySelectorAll('input').find((input) => input.type === 'search');
  search.value = 'farsi';
  search.fire('input');
  const radios = () => view.dialog().querySelectorAll('input').filter((input) => input.type === 'radio');
  assert.deepEqual(radios().map((input) => input.value), ['fa']);
  assert.match(view.dialog().textContent, /Model: TinyASR Persian/);
  search.value = 'hebrew';
  search.fire('input');
  assert.match(view.dialog().textContent, /Accuracy may be lower for this language\./);
  search.value = 'farsi';
  search.fire('input');
  await view.answer('add');
  assert.deepEqual(view.chosen(), ['en', 'fa']);
  assert.equal(view.line('fa').querySelector('button').getAttribute('aria-expanded'), 'true');
  assert.equal(view.document.activeElement.dataset.focusKey, 'line:fa');
});

test('the vocabulary of Qwen3-ASR is typed in the details of its model and saved', async () => {
  const view = await open({ languages: ['zh'] });
  view.showLine('zh');
  const input = view.line('zh').querySelectorAll('textarea')[0];
  input.value = 'HbA1c';
  input.fire('input');
  assert.equal(view.page.loadSettings().qwen3Asr.contextTerms, 'HbA1c');
  assert.equal(view.line('zh').querySelectorAll('textarea')[0], input, 'the field is not drawn again while typing');
});

test('a progress event of a TinyASR download moves the card by itself, and Pause reaches main', async () => {
  const cancelled = [];
  const view = await open({
    tiny: [],
    electronAPI: { setupTranscriptionEngine: () => new Promise(() => {}), cancelTranscriptionEngineSetup: async (request) => { cancelled.push(request.engine); return { canceled: true }; } },
  });
  await view.press('fa', 'download');
  await view.answer('yes');
  view.page.handleParakeetSetupProgress({ engine: 'tinyasr', modelId: 'tinyasr-fa', operationId: 'op', operation: 'install', label: 'TinyASR Persian', phase: 'downloading-model', percent: 43, downloadedBytes: 43, totalBytes: 100, cancellable: true });
  assert.match(view.line('fa').textContent, /Downloading…43 of 100 B/);
  await view.press('fa', 'cancel');
  assert.deepEqual(cancelled, ['tinyasr']);
});

test('the box for the start language is there only where Auto-detect is a choice, and hiding it changes nothing', async () => {
  const view = await open({ languages: ['en', 'fr'] });
  view.page.setupRecordingAndExportSettings();
  const box = view.byId('settings-default-language');
  const isShown = () => !view.byId('languages-start').hidden;
  assert.deepEqual([isShown(), view.sentence()], [true, 'AvaNevis detects the language automatically (Auto-detect).']);
  box.value = 'fr';
  box.fire('change');
  assert.deepEqual([isShown(), view.sentence()], [true, 'New recordings default to French.']);
  view.page.addLanguage('fa');
  assert.deepEqual([isShown(), view.sentence()], [false, 'New recordings default to English.'], 'the usual language, and "Set as preferred" sets another');
  await view.press('fa', 'remove-language');
  await view.answer('remove');
  assert.deepEqual([isShown(), view.sentence()], [true, 'AvaNevis detects the language automatically (Auto-detect).']);
});

test('a start that "Set as preferred" cannot set keeps its box: a kept Auto-detect, and a fixed language that is not the usual one', async () => {
  const openAgain = async (options) => {
    const view = await open(options);
    view.page.loadTranscriptionPreferences();
    view.page.renderLanguagePage();
    return view;
  };
  const kept = await openAgain({ languages: ['en', 'fa'], settings: { keptAuto: 'parakeet', transcriptionLanguage: 'auto' } });
  assert.equal(kept.byId('languages-start').hidden, false);
  assert.match(kept.sentence(), /^Auto-detect uses Parakeet v3, which doesn’t support Persian\.$/);
  const fixed = await openAgain({ languages: ['en', 'fr', 'fa'], settings: { transcriptionLanguage: 'fr' } });
  assert.equal(fixed.byId('languages-start').hidden, false);
  assert.equal(fixed.sentence(), 'New recordings default to French.');
  assert.equal(fixed.page.loadSettings().transcriptionLanguage, 'fr');
  const earlier = await openAgain({ languages: ['fr', 'fa'], settings: { transcriptionLanguage: 'fr' } });
  assert.deepEqual([earlier.byId('languages-start').hidden, earlier.sentence(), earlier.page.loadSettings().transcriptionLanguage],
    [true, 'New recordings default to French.', 'fr'], 'hidden, and the language that was fixed stays');
  const none = await open({ languages: [] });
  assert.equal(none.byId('languages-start').hidden, true);
});

test('Repair of a model that works says what it fetches when the files of the language check are missing', async () => {
  const repairFacts = facts({ totalBytes: 5814857, parts: [part({ kind: 'language', bytes: 5814857 })] });
  const view = await open({
    electronAPI: {
      getTranscriptionEngineStatus: async ({ engine }) => ({
        parakeet: { ...PARAKEET_READY, bundledRuntime: true, repairFacts },
        'qwen3-asr': qwenStatus(),
        tinyasr: { ...tinyStatus(['tinyasr-fa']), models: [{ ...tinyModel('tinyasr-fa', true), requiredFreeBytes: 99e6, repairFacts }] },
      })[engine],
    },
  });
  for (const [code, name] of [['fa', 'TinyASR Persian'], ['en', 'Parakeet v3']]) {
    await view.press(code, 'repair');
    const text = await view.answer('cancel');
    assert.match(text, new RegExp(`Repair ${name}\\?`));
    assert.match(text, /Download:? 5\.8 MB/);
    assert.doesNotMatch(text, /99 MB|Runtime/);
  }
  assert.deepEqual(view.calls, []);
  // Without anything to fetch there is no question.
  const complete = await open();
  await complete.press('fa', 'repair');
  assert.deepEqual(complete.calls, [['setup', 'tinyasr-fa']]);
});

// ---- A download that was stopped ----

const savedStatus = (ids, savedBytes = 14400000) => {
  const status = tinyStatus([]);
  for (const model of status.models) if (ids.includes(model.id)) model.downloadFacts = { ...modelFacts, savedBytes };
  return status;
};
const openPaused = (options = {}) => {
  const main = { status: savedStatus(['tinyasr-fa', 'tinyasr-he']) };
  return open({
    languages: ['en', 'fa', 'he'], settings: { startedDownloads: ['tinyasr:tinyasr-fa'] }, ...options,
    electronAPI: {
      getTranscriptionEngineStatus: async ({ engine }) => ({ parakeet: PARAKEET_READY, 'qwen3-asr': qwenStatus(), tinyasr: main.status })[engine], ...options.electronAPI,
    },
  }).then((view) => ({ ...view, main }));
};

test('after a restart a stopped download says what is saved and goes on without another question', async () => {
  const view = await openPaused();
  assert.deepEqual(view.calls, [], 'nothing starts by itself');
  assert.ok(view.actions('fa').includes('Resume'));
  assert.match(view.line('fa').textContent, /Paused[\s\S]*Your progress was saved\. Resume where you left off\.14\.4 of 38 MB/);
  assert.equal(view.line('fa').querySelector('.progress-bar').style.width, '38%');
  assert.ok(view.actions('he').includes('Download'), 'a model that only shares a file with it was never started');
  assert.doesNotMatch(view.line('he').textContent, /Paused|14\.4/);
  await view.press('fa', 'download');
  assert.equal(view.dialog(), undefined);
  assert.deepEqual(view.calls, [['setup', 'tinyasr-fa']]);
});

test('Pause keeps the amount on the card, and what is finished is forgotten', async () => {
  let end;
  const view = await openPaused({
    settings: {}, electronAPI: { setupTranscriptionEngine: () => new Promise((resolve) => { end = resolve; }), cancelTranscriptionEngineSetup: async () => ({ ok: true }) },
  });
  const event = { engine: 'tinyasr', modelId: 'tinyasr-fa', operationId: 'op', operation: 'install', phase: 'downloading-model', downloadedBytes: 14400000, totalBytes: 38000000, cancellable: true };
  await view.press('fa', 'download');
  await view.answer('yes');
  view.page.handleParakeetSetupProgress({ ...event, continuedFromBytes: 9000000 });
  assert.match(view.line('fa').textContent, /Continuing from 9 MB…14\.4 of 38 MB/);
  view.page.handleParakeetSetupProgress({ ...event, startedAgain: 'changed' });
  assert.match(view.line('fa').textContent, /The file changed on the server, so the download restarted\./);
  assert.deepEqual(plain(view.page.loadSettings().startedDownloads), ['tinyasr:tinyasr-fa'], 'kept for the next start');
  await view.press('fa', 'cancel');
  view.page.handleParakeetSetupProgress({ ...event, phase: 'cancelled' });
  end({ ok: false, code: 'AI_ADDON_SETUP_CANCELLED', message: 'Stopped.' });
  await view.settled();
  assert.match(view.line('fa').textContent, /Paused\. Resume where you left off\./);
  view.page.handleParakeetSetupProgress({ ...event, phase: 'completed' });
  assert.deepEqual(plain(view.page.loadSettings().startedDownloads), []);
});

test('Remove throws a saved part away after a question, and so does the removal of its language', async () => {
  const view = await openPaused();
  await view.click('remove', 'tinyasr-fa');
  assert.match(await view.answer('remove'), /Remove partial download for TinyASR Persian\?[\s\S]*The next download will start over\./);
  assert.deepEqual([view.calls, plain(view.page.loadSettings().startedDownloads)], [[['remove', 'tinyasr-fa']], []]);

  const other = await openPaused();
  await other.press('fa', 'remove-language');
  await other.answer('remove');
  assert.deepEqual([other.calls, other.chosen()], [[['remove', 'tinyasr-fa']], ['en', 'he']]);
});

test('a pause in the downloads list says where the download goes on', async () => {
  const view = await openPaused({ electronAPI: { setupTranscriptionEngine: () => new Promise(() => {}), cancelTranscriptionEngineSetup: async () => ({ ok: true }) } });
  const event = { engine: 'tinyasr', modelId: 'tinyasr-fa', operationId: 'op', operation: 'install', phase: 'downloading-model', downloadedBytes: 1, totalBytes: 2, cancellable: true };
  view.page.handleParakeetSetupProgress(event);
  await view.page.cancelDownloadFromIndicator('tinyasr:tinyasr-fa');
  view.page.handleParakeetSetupProgress({ ...event, phase: 'cancelled' });
  assert.match(view.byId('app-toast').textContent, /Download paused\. Resume it in Settings\./);
});
