'use strict';

// The rules of "Your languages": tests check which message is chosen and with which names, not its wording.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const helpers = require('../../src/renderer/recording-language-helpers');
const engineHelpers = require('../../src/renderer/transcription-engine-helpers');
const { buildMessage } = require('../../src/renderer/summary-language-helpers');
const { getSummaryLanguagePolicy } = require('../../src/summary-language-policy');
const { AI_MODEL_CATALOG } = require('../../src/ai-addon/catalog/model-catalog');
const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource } = require('./renderer-source-helpers');

const {
  RECORDING_LANGUAGES, RECORDING_LANGUAGE_TEXTS, buildFirstRecordingLanguages, buildRecordingLanguageGroups,
  buildRecordingLanguagesChange, buildSummaryLanguageGroups, buildTranscriptionLanguageGroups, getComputerRecordingLanguage,
  getEngineCoverage, needsFirstRecordingLanguages, suggestSummaryModel, suggestTranscriptionEngine,
} = helpers;
const { updateTranscriptionEnginePreferences } = engineHelpers;

const parakeetStatus = { status: 'not-installed' };
const qwenStatus = { status: 'not-installed', supported: true, models: [] };
const STORE_QWEN = { status: 'unsupported', supported: false, code: 'STORE_RUNTIME_DOWNLOAD_DISABLED' };
const suggest = (recordingLanguages, statuses) => suggestTranscriptionEngine({ recordingLanguages, parakeetStatus, qwenStatus, ...statuses });
const summarize = (messages) => messages.map(({ key, values }) => [key, values]);

test('every placeholder of a sentence is filled in', () => {
  const values = { languages: 'A', engine: 'B', covered: 'C', missing: 'D' };
  for (const key of Object.keys(RECORDING_LANGUAGE_TEXTS)) assert.doesNotMatch(buildMessage(RECORDING_LANGUAGE_TEXTS, key, values).text, /[{}]|undefined/);
});

// --- Engines ---

test('each engine says which of the picked languages it covers', () => {
  assert.equal(RECORDING_LANGUAGES.length, 39);
  const [parakeet, qwen] = getEngineCoverage(['fa', 'it', 'BG', 'it', 'xx']);
  assert.deepEqual([parakeet.engine, parakeet.covered, parakeet.missing, parakeet.coversAll], ['parakeet', ['it', 'bg'], ['fa'], false]);
  assert.deepEqual([qwen.engine, qwen.covered, qwen.missing, qwen.coversAll], ['qwen3-asr', ['it', 'fa'], ['bg'], false]);
  assert.equal(parakeet.message.key, 'coversSome');
  assert.deepEqual(getEngineCoverage(['fa']).map(({ message }) => message.key), ['coversNone', 'coversAll']);
  assert.deepEqual(getEngineCoverage([]).map(({ message }) => message), [null, null]);
});

test('the engine that covers every picked language is suggested, Parakeet when both do', () => {
  for (const [languages, engine] of [[[], 'parakeet'], [['it'], 'parakeet'], [['it', 'bg'], 'parakeet'], [['it', 'fa'], 'qwen3-asr'], [['ja'], 'qwen3-asr']]) {
    const result = suggest(languages);
    assert.deepEqual([result.suggestedEngine, result.isChecking, result.messages], [engine, false, []], languages.join());
  }
});

test('when no engine covers all languages, the step says which language needs which engine', () => {
  const result = suggest(['fa', 'bg', 'it']);
  assert.equal(result.suggestedEngine, 'parakeet');
  assert.deepEqual(summarize(result.messages), [
    ['needsEngineOne', { languages: 'Bulgarian', engine: 'Parakeet v3' }],
    ['needsEngineOne', { languages: 'Persian', engine: 'Qwen3-ASR' }],
    ['setUpBoth', {}],
  ]);
  const more = suggest(['fa', 'th', 'bg']);
  assert.equal(more.suggestedEngine, 'qwen3-asr', 'the one that covers more');
  assert.equal(more.messages[1].key, 'needsEngineSeveral');
});

test('an engine that cannot run here is never suggested or offered', () => {
  const tooBig = { id: 'qwen3-asr-0.6b', fit: { status: 'needs_more_memory', hardBlocked: true } };
  const blocked = { ...qwenStatus, models: [tooBig, { ...tooBig, id: 'qwen3-asr-1.7b' }] };
  for (const [status, key] of [
    [STORE_QWEN, 'notInThisBuildOne'],
    [{ status: 'unsupported', supported: false }, 'notOnThisComputerOne'],
    [blocked, 'notOnThisComputerOne'],
  ]) {
    const persian = suggest(['fa'], { qwenStatus: status });
    assert.deepEqual([persian.suggestedEngine, summarize(persian.messages)], [null, [[key, { languages: 'Persian', engine: 'Qwen3-ASR' }]]]);
    const mixed = suggest(['fa', 'bg'], { qwenStatus: status });
    assert.equal(mixed.suggestedEngine, 'parakeet');
    assert.deepEqual(mixed.messages.map((message) => message.key), [key, 'needsEngineOne'], 'and "set up both" is not said');
  }
  const noParakeet = suggest(['it', 'bg'], { parakeetStatus: { status: 'unsupported' } });
  assert.equal(noParakeet.suggestedEngine, 'qwen3-asr');
  assert.deepEqual(summarize(noParakeet.messages), [['notOnThisComputerOne', { languages: 'Bulgarian', engine: 'Parakeet v3' }]]);
  // One model that fits is enough.
  assert.equal(suggest(['fa'], { qwenStatus: { ...blocked, models: [{ id: 'qwen3-asr-0.6b', fit: { status: 'fits' } }, blocked.models[1]] } }).suggestedEngine, 'qwen3-asr');
});

test('nothing is suggested while the status that decides is still read', () => {
  for (const status of [null, { status: 'checking' }, { status: 'unknown' }]) {
    const persian = suggest(['fa'], { qwenStatus: status });
    assert.deepEqual([persian.suggestedEngine, persian.isChecking, persian.messages], [null, true, []]);
    assert.deepEqual([suggest(['it'], { qwenStatus: status }).suggestedEngine, suggest(['it'], { qwenStatus: status }).isChecking], ['parakeet', false]);
  }
});

// --- The start value of Record ---

const change = (previous, next) => buildRecordingLanguagesChange({ recordingLanguages: previous }, next);

test('one picked language makes Record start with it, several or none with Auto-detect', () => {
  assert.deepEqual(change(undefined, ['it']), {
    settings: { recordingLanguages: ['it'] },
    preferences: { transcriptionLanguage: 'it', engineLanguages: { parakeet: 'it', 'qwen3-asr': 'it' } },
  });
  assert.equal(change(['it'], ['it', 'en']).preferences.transcriptionLanguage, 'auto');
  assert.equal(change(['it'], []).preferences.transcriptionLanguage, 'auto', 'an emptied list');
  assert.deepEqual(change(undefined, []), { settings: { recordingLanguages: [] }, preferences: null }, 'still nothing picked');
});

test('the same languages again never change a language chosen on Record afterwards', () => {
  assert.equal(change(['it'], ['it']).preferences, null);
  assert.equal(change(['it', 'en'], ['en', 'it']).preferences, null, 'another order is no other list');
  assert.deepEqual(change(['it', 'en'], ['en', 'it']).settings, { recordingLanguages: ['en', 'it'] });
});

test('a language that only the other engine covers is there after switching to it', () => {
  const { preferences } = change(undefined, ['fa']);
  const saved = { activeEngine: 'parakeet', transcriptionLanguage: 'de', engineLanguages: { parakeet: 'de', 'qwen3-asr': 'ja' } };
  const onParakeet = updateTranscriptionEnginePreferences(saved, preferences);
  assert.equal(onParakeet.transcriptionLanguage, 'auto');
  assert.equal(updateTranscriptionEnginePreferences(onParakeet, { activeEngine: 'qwen3-asr' }).transcriptionLanguage, 'fa');
  const onQwen = updateTranscriptionEnginePreferences({ ...saved, activeEngine: 'qwen3-asr' }, preferences);
  assert.equal(onQwen.transcriptionLanguage, 'fa');
  assert.equal(onQwen.activeEngine, 'qwen3-asr', 'the engine is never switched');
});

// --- Lists ---

const shape = (groups) => groups.map(({ key, options }) => [key, options.map(({ value }) => value)]);

test('every language list shows the first choice, then "Your languages", then the others, in the one order of the app', () => {
  for (const engine of ['parakeet', 'qwen3-asr']) {
    const all = engineHelpers.buildTranscriptionLanguageOptions(engine).map(({ value }) => value);
    const groups = buildTranscriptionLanguageGroups(engine, ['it', 'en']);
    assert.deepEqual(groups.map(({ key }) => key), ['first', 'yourLanguages', 'otherLanguages']);
    assert.deepEqual(shape(groups).slice(0, 2), [['first', ['auto']], ['yourLanguages', ['en', 'it']]]);
    const rest = groups[2].options.map(({ value }) => value);
    assert.deepEqual(rest, engineHelpers.LANGUAGE_ORDER.filter((code) => rest.includes(code)));
    assert.equal(buildTranscriptionLanguageGroups(engine, [])[1].options[0].value, 'en', 'English first when nothing is picked');
    assert.equal(buildTranscriptionLanguageGroups(engine, ['it'])[2].options[0].value, 'en', 'and first of the rest when it is not picked');
    assert.deepEqual(groups.flatMap(({ options }) => options.map(({ value }) => value)).sort(), all.sort(), 'each language once');
  }
});

test('a language the engine cannot transcribe is not in its list', () => {
  assert.deepEqual(shape(buildTranscriptionLanguageGroups('parakeet', ['fa', 'it']))[1], ['yourLanguages', ['it']]);
  assert.deepEqual(buildTranscriptionLanguageGroups('parakeet', ['fa']).map(({ key }) => key), ['first', 'allLanguages']);
});

test('"Your languages" are picked from everything that an engine can transcribe', () => {
  const [all] = buildRecordingLanguageGroups([]);
  assert.deepEqual([all.key, all.options.length], ['allLanguages', 39]);
  const [yours, others] = buildRecordingLanguageGroups(['fa', 'bg']);
  assert.deepEqual([yours.options.map(({ value }) => value), others.options.length], [['bg', 'fa'], 37]);
  // Typing in the list keeps its order, and finds Persian by name.
  const search = (text) => all.options.filter(({ label }) => label.toLowerCase().includes(text)).map(({ value }) => value);
  assert.deepEqual([search('persian'), search('ian').slice(0, 3)], [['fa'], ['it', 'ru', 'uk']]);
});

test('the summary list starts with "Same as the recording", with its language in the window', () => {
  const policy = getSummaryLanguagePolicy('gemma-4-12b', 'win32', 'x64');
  const [first, yours, others] = buildSummaryLanguageGroups(policy, ['it'], 'it');
  assert.deepEqual(first.options.map(({ value }) => value), ['recording']);
  assert.match(first.options[0].label, /Italian/);
  assert.deepEqual([yours.options, others.options.length], [[{ value: 'it', label: 'Italian' }], 39]);
  assert.deepEqual(others.options.map(({ value }) => value), engineHelpers.LANGUAGE_ORDER.filter((code) => code !== 'it'));
  assert.doesNotMatch(buildSummaryLanguageGroups(policy, ['it'])[0].options[0].label, /Italian|[{}]/);
});

// --- The summary model of the set-up ---

function summaryLibrary(fits, extra = {}) {
  return {
    defaultModelId: null,
    models: AI_MODEL_CATALOG.summary.models.map(({ id, label, languageSupport }) => ({
      modelId: id, modelName: label, languageSupport, status: 'notConfigured',
      languagePolicy: getSummaryLanguagePolicy(id, 'win32', 'x64'),
      fit: { status: fits[id] || 'needs_more_memory', blocked: !fits[id] },
      ...extra[id],
    })),
  };
}
const QWEN = 'qwen3.5-9b-q4-k-m';
const SMALL = 'bonsai-2-9b-q2-0';
const suggestModel = (library, options) => {
  const { modelId, note } = suggestSummaryModel(library, options);
  return [modelId, note && note.key];
};

test('with only English or nothing picked, the set-up suggests the model it always did', () => {
  const library = summaryLibrary({ [QWEN]: 'fits' });
  for (const options of [{ recordingLanguages: ['en'] }, { recordingLanguages: [] }, {}, { recordingLanguages: ['en'], summaryLanguage: 'en' }]) {
    assert.deepEqual(suggestSummaryModel(library, options), { modelId: null, note: null });
  }
});

test('with another language picked, a model with many languages that fits is suggested', () => {
  const italian = { recordingLanguages: ['en', 'it'] };
  assert.deepEqual(suggestModel(summaryLibrary({ [QWEN]: 'likely_fits', [SMALL]: 'fits', 'gemma-4-12b': 'fits' }), italian), [QWEN, null]);
  assert.deepEqual(suggestModel(summaryLibrary({ [QWEN]: 'tight', 'gemma-4-12b': 'fits' }), italian), ['gemma-4-12b', null]);
  assert.deepEqual(suggestModel(summaryLibrary({ [QWEN]: 'fits' }), { recordingLanguages: ['en'], summaryLanguage: 'it' }), [QWEN, null]);
  const installed = { installed: true, setupComplete: true, status: 'ready' };
  assert.deepEqual(suggestModel(summaryLibrary({ [QWEN]: 'fits', 'gemma-4-12b': 'tight' }, { 'gemma-4-12b': installed }), italian), ['gemma-4-12b', null]);
});

test('if only a small model fits, it is suggested with the note', () => {
  const small = summaryLibrary({ [SMALL]: 'fits' });
  const { modelId, note } = suggestSummaryModel(small, { recordingLanguages: ['it'] });
  assert.equal(modelId, SMALL);
  assert.deepEqual([note.key, note.values.language], ['modelMayVary', 'Italian']);
  // The note is about the language of the summary, which is English here.
  assert.deepEqual(suggestModel(small, { recordingLanguages: ['it'], summaryLanguage: 'en' }), [SMALL, null]);
});

test('a model is not suggested when it cannot be set up, is retired, or is Chat only here', () => {
  const noSpace = { storageFit: { blocked: true } };
  const italian = { recordingLanguages: ['it'] };
  assert.deepEqual(suggestModel(summaryLibrary({ [QWEN]: 'fits', [SMALL]: 'fits' }, { [QWEN]: noSpace }), italian), [SMALL, 'modelMayVary']);
  assert.deepEqual(suggestModel(summaryLibrary({ [QWEN]: 'fits' }, { [QWEN]: { retired: true } }), italian), [null, null]);
  assert.deepEqual(suggestModel(summaryLibrary({ [QWEN]: 'fits' }, { [QWEN]: { languagePolicy: { languages: [] } } }), italian), [null, null]);
  assert.deepEqual(suggestModel(null, italian), [null, null]);
});

// --- The first fill ---

const used = { onboardingCompleted: true, transcriptionLanguage: 'auto' };
const recordings = (...languages) => languages.map((language) => ({ language, model: 'parakeet' }));

test('the first fill takes the languages of two recordings and the default language', () => {
  const fill = (settings, list, computer = 'de-DE') => buildFirstRecordingLanguages({ settings, recordings: list, systemLanguages: [computer], pageLocale: 'en-US' });
  assert.deepEqual(fill(used, recordings('en', 'it', 'it', 'it', 'en', 'fr')), ['en', 'it']);
  assert.deepEqual(fill({ ...used, transcriptionLanguage: 'fr' }, recordings('it', 'it')), ['it', 'fr']);
  assert.deepEqual(fill({ ...used, transcriptionLanguage: 'it' }, recordings('it', 'it')), ['it']);
  assert.deepEqual(fill(used, recordings('auto', 'auto', 'fr')), ['de'], 'both say nothing: the computer');
  assert.deepEqual(fill(used, [], 'he-IL'), [], 'a language that no engine covers');
});

test('the detected language counts before the one on Record, and a guess of the scan does not count', () => {
  const settings = used;
  const detected = [{ language: 'en', detectedLanguage: 'it' }, { language: 'auto', detectedLanguage: 'it' }];
  assert.deepEqual(buildFirstRecordingLanguages({ settings, recordings: detected, systemLanguages: ['fr'] }), ['it']);
  const guessed = [{ language: 'en', model: 'unknown' }, { language: 'en', model: 'unknown' }];
  assert.deepEqual(buildFirstRecordingLanguages({ settings, recordings: guessed, systemLanguages: ['fr'] }), ['fr']);
});

test('the first fill leaves an existing list alone, also an empty one, and leaves a new user to the set-up', () => {
  for (const recordingLanguages of [[], ['fa']]) {
    assert.equal(needsFirstRecordingLanguages({ recordingLanguages }), false);
    assert.equal(buildFirstRecordingLanguages({ settings: { ...used, recordingLanguages }, recordings: recordings('it', 'it') }), null);
  }
  assert.equal(buildFirstRecordingLanguages({ settings: {}, recordings: [], systemLanguages: ['it'] }), null);
  assert.deepEqual(buildFirstRecordingLanguages({ settings: {}, recordings: recordings('it', 'it') }), ['it'], 'recordings make an old user');
  assert.deepEqual(buildFirstRecordingLanguages({ settings: { hasRecordedBefore: true }, recordings: [], systemLanguages: ['it'] }), ['it']);
});

test('the language of the computer is the preferred one of the system, and the page locale only without that list', () => {
  for (const [locale, code] of [['it-IT', 'it'], ['pt_BR', 'pt'], ['tl-PH', 'fil'], ['fil', 'fil'], ['it.UTF-8', 'it'], ['zh-Hans-CN', 'zh'], ['he', null], ['', null], [undefined, null]]) {
    assert.equal(getComputerRecordingLanguage({ systemLanguages: [locale, 'en-US'].slice(0, locale ? 2 : 0), pageLocale: '' }), code);
    assert.equal(getComputerRecordingLanguage({ pageLocale: locale }), code);
  }
  assert.equal(getComputerRecordingLanguage({ systemLanguages: ['it-IT', 'en-US'], pageLocale: 'en-US' }), 'it');
  assert.equal(getComputerRecordingLanguage({ systemLanguages: ['he-IL'], pageLocale: 'en-US' }), null, 'a known language is not replaced by the locale');
  assert.equal(getComputerRecordingLanguage(), null);
});

function createFirstFill({ settings, listMeetings, getSystemInfo = async () => ({ systemLanguages: ['it-IT', 'en-US'] }) }) {
  const store = { settings, saves: [], lists: 0, warnings: [] };
  const context = vm.createContext({
    needsFirstRecordingLanguages, buildFirstRecordingLanguages,
    loadSettings: () => store.settings,
    saveSettings: (patch) => { store.saves.push(patch); store.settings = { ...store.settings, ...patch }; },
    navigator: { language: 'en-US' },
    window: { electronAPI: { listMeetings: () => { store.lists += 1; return listMeetings(store); }, getSystemInfo } },
    console: { warn: (...args) => store.warnings.push(args) },
  });
  vm.runInContext(`async ${extractTopLevelFunctionSource(readAppSource(), 'fillRecordingLanguagesOnce').replace(/^async /, '')}`, context);
  return { store, run: () => context.fillRecordingLanguagesOnce() };
}

test('at start-up the list is filled in once and only the list is saved', async () => {
  const { store, run } = createFirstFill({ settings: { ...used, transcriptionLanguage: 'de' }, listMeetings: async () => recordings('en', 'en') });
  await run();
  await run();
  assert.equal(JSON.stringify(store.saves), JSON.stringify([{ recordingLanguages: ['en', 'de'] }]));
  assert.equal(store.lists, 1);

  store.settings = { ...store.settings, recordingLanguages: [] };
  await run();
  assert.equal(store.saves.length, 1, 'an emptied list stays empty');
});

test('at start-up the language of the system is used, and the page locale when main does not send it', async () => {
  const fill = async (getSystemInfo) => {
    const { store, run } = createFirstFill({ settings: used, listMeetings: async () => [], ...(getSystemInfo ? { getSystemInfo } : {}) });
    await run();
    return JSON.stringify(store.saves);
  };
  assert.equal(await fill(), '[{"recordingLanguages":["it"]}]', 'and nothing else is saved');
  assert.equal(await fill(async () => ({ app: '0.5.4' })), '[{"recordingLanguages":["en"]}]');
});

test('at start-up a failed list saves nothing, and languages picked meanwhile win', async () => {
  const failing = createFirstFill({ settings: used, listMeetings: async () => { throw new Error('no list'); } });
  await failing.run();
  assert.deepEqual([failing.store.saves.length, failing.store.warnings.length], [0, 1]);

  const picking = createFirstFill({
    settings: used,
    listMeetings: async (store) => { store.settings = { ...store.settings, recordingLanguages: ['fa'] }; return recordings('it', 'it'); },
  });
  await picking.run();
  assert.equal(picking.store.saves.length, 0);
});
