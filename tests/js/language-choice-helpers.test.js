'use strict';

/** The choices of languages: the upgrade from earlier versions, what a recording starts with, and every change. */

const test = require('node:test');
const assert = require('node:assert/strict');
const choices = require('../../src/renderer/language-choice-helpers');
const { normalizeTranscriptionEnginePreferences, snapshotTranscriptionSelection } = require('../../src/renderer/transcription-engine-helpers');

const PARAKEET = 'parakeet-tdt-0.6b-v3';
const SMALL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';
const STORE = { isStoreBuild: true };

/** As saveSettings stores it: a value that is undefined is gone. */
const store = (settings, change) => JSON.parse(JSON.stringify({ ...settings, ...change }));
/** What a new recording asks for, as the page builds it. */
const record = (settings, context) => {
  const { language, engine, modelId } = choices.resolveTranscriptionModel(settings, undefined, context);
  return [language, engine === 'parakeet' ? 'parakeet' : modelId];
};
/** The settings of an earlier version as it left them. */
const earlier = (values = {}) => ({
  schemaVersion: 1, activeEngine: 'parakeet', transcriptionLanguage: 'auto', whisper: { language: 'en', modelSize: 'small' },
  onboardingCompleted: true, ...values,
});
const convert = (settings, context) => {
  const change = choices.convertEarlierChoices(settings, context);
  return change && store(settings, change);
};

test('an upgrade keeps what a new recording does, for every kind of saved setting', () => {
  const qwen = (modelId) => ({ activeEngine: 'qwen3-asr', qwen3Asr: { modelId } });
  const nvidia = { adapterId: 'parakeet-onnx-linux-cuda-v1', device: 'cuda' };
  for (const [name, settings, context, expected] of [
    ['Parakeet, Auto-detect', earlier({ recordingLanguages: ['en', 'de'] }), { computerLanguage: 'de' },
      { record: ['auto', 'parakeet'], usual: 'de', models: {}, keptAuto: 'parakeet' }],
    ['Parakeet, Auto-detect, a language that TinyASR takes now and one that Parakeet does not know',
      earlier({ recordingLanguages: ['en', 'cs', 'fa'] }), { computerLanguage: 'it' },
      { record: ['auto', 'parakeet'], usual: 'en', models: { cs: PARAKEET }, keptAuto: 'parakeet' }],
    ['Parakeet with a language', earlier({ recordingLanguages: ['en'], transcriptionLanguage: 'bg' }), {},
      { record: ['bg', 'parakeet'], usual: 'bg', models: { bg: PARAKEET }, languages: ['en', 'bg'] }],
    ['NVIDIA chosen', earlier({ recordingLanguages: ['en'], parakeet: nvidia }), {},
      { record: ['auto', 'parakeet'], usual: 'en', models: {}, keptAuto: 'parakeet' }],
    ['Qwen3-ASR 0.6B, Auto-detect', earlier({ ...qwen(SMALL), recordingLanguages: ['en', 'fa', 'zh', 'bg'] }), { computerLanguage: 'fa' },
      { record: ['auto', SMALL], usual: 'fa', models: { en: SMALL, fa: SMALL }, keptAuto: 'qwen3-asr' }],
    ['Qwen3-ASR 1.7B, Persian', earlier({ ...qwen(LARGE), recordingLanguages: ['fa', 'zh'], transcriptionLanguage: 'fa' }), {},
      { record: ['fa', LARGE], usual: 'fa', models: { fa: LARGE } }],
    ['Qwen3-ASR 1.7B, Auto-detect', earlier({ ...qwen(LARGE), recordingLanguages: ['zh'] }), {},
      { record: ['auto', LARGE], usual: 'zh', models: {}, keptAuto: 'qwen3-asr' }],
    ['no engine set up, set-up never finished', earlier({ onboardingCompleted: false, onboardingOpenStep: 'languages', recordingLanguages: ['en'] }), {},
      { record: ['auto', 'parakeet'], usual: 'en', models: {}, keptAuto: 'parakeet' }],
  ]) {
    const before = record(settings, context);
    const after = convert(settings, context);
    assert.deepEqual(record(after, context), expected.record, name);
    assert.deepEqual(before, expected.record, `${name}: the same as before`);
    assert.deepEqual([after.usualLanguage, after.languageModels, after.keptAuto], [expected.usual, expected.models, expected.keptAuto], name);
    if (expected.languages) assert.deepEqual(after.recordingLanguages, expected.languages, name);
    assert.equal(choices.convertEarlierChoices(after, context), null, `${name}: a second time changes nothing`);
    for (const key of ['activeEngine', 'parakeet', 'qwen3Asr', 'whisper']) assert.deepEqual(after[key], settings[key], `${name}: ${key} stays`);
  }
});

test('what the page sends after the upgrade is what it sent before, with the NVIDIA card, the size and the vocabulary', () => {
  for (const settings of [
    earlier({ recordingLanguages: ['de', 'cs'], parakeet: { adapterId: 'parakeet-onnx-win-cuda-v1', device: 'cuda' } }),
    earlier({ activeEngine: 'qwen3-asr', transcriptionLanguage: 'fa', recordingLanguages: ['fa'], qwen3Asr: { modelId: LARGE, device: 'cuda', contextTerms: 'Ava' } }),
    earlier({ activeEngine: 'qwen3-asr', recordingLanguages: ['bg', 'fa'], qwen3Asr: { modelId: SMALL } }),
  ]) {
    const { preferences } = normalizeTranscriptionEnginePreferences(settings);
    const after = convert(settings);
    assert.deepEqual(snapshotTranscriptionSelection(preferences, choices.resolveTranscriptionModel(after)), snapshotTranscriptionSelection(preferences));
  }
});

test('a Whisper language that Parakeet does not know becomes the usual one, and its model is asked for', () => {
  const saved = { language: 'fa', modelSize: 'medium', hasRecordedBefore: true };
  const { preferences, languageMigrated } = normalizeTranscriptionEnginePreferences(saved);
  assert.deepEqual([preferences.transcriptionLanguage, languageMigrated], ['fa', false]);
  const settings = { ...saved, ...preferences, recordingLanguages: ['fa'] };
  assert.deepEqual(record(settings), ['fa', 'tinyasr-fa']);
  const after = convert(settings);
  assert.deepEqual([after.usualLanguage, after.languageModels, after.keptAuto, record(after)], ['fa', {}, undefined, ['fa', 'tinyasr-fa']]);
});

test('without any language everything stays as before until there is one', () => {
  for (const recordingLanguages of [undefined, [], ['xx']]) {
    const settings = earlier({ activeEngine: 'qwen3-asr', qwen3Asr: { modelId: LARGE }, recordingLanguages });
    assert.equal(choices.convertEarlierChoices(settings), null);
    assert.deepEqual(record(settings), ['auto', LARGE]);
    const after = store(settings, choices.setChosenLanguages(settings, ['fa', 'bg']));
    assert.deepEqual([after.languageModels, after.usualLanguage, after.keptAuto, record(after)],
      [{ fa: LARGE }, 'bg', undefined, ['bg', 'tinyasr-bg-sr-hr-bs-sl-mk']], 'the earlier engine counts for the first languages');
  }
});

test('Store: settings of a Direct build with Qwen3-ASR never ask for it, and stay as they are', () => {
  for (const transcriptionLanguage of ['auto', 'fa', 'en']) {
    for (const recordingLanguages of [[], undefined, ['fa', 'en']]) {
      const settings = earlier({ activeEngine: 'qwen3-asr', qwen3Asr: { modelId: LARGE }, recordingLanguages, transcriptionLanguage });
      const kept = structuredClone(settings);
      const after = convert(settings, STORE) || settings;
      const name = JSON.stringify([transcriptionLanguage, recordingLanguages]);
      for (const seen of [settings, after]) {
        for (const language of ['auto', 'fa', 'en', 'zh', 'ar']) {
          assert.notEqual(choices.resolveTranscriptionModel(seen, language, STORE).engine, 'qwen3-asr', `${name} ${language}`);
        }
        assert.ok(choices.listUsedModels(seen, STORE).every(({ engine }) => engine !== 'qwen3-asr'), name);
      }
      for (const key of ['activeEngine', 'qwen3Asr']) assert.deepEqual(after[key], kept[key], name);
      // The Direct build finds its choice again in what the Store build stored.
      if (transcriptionLanguage === 'fa') assert.deepEqual(record(after), ['fa', LARGE], name);
      if (transcriptionLanguage === 'auto') assert.deepEqual(record(after), ['auto', LARGE], name);
    }
  }
  const empty = earlier({ activeEngine: 'qwen3-asr', recordingLanguages: [] });
  assert.deepEqual([record(empty, STORE), choices.getLanguageModel(empty, 'fa', STORE).modelId], [['auto', 'parakeet'], 'tinyasr-fa']);
});

test('the languages of a new person go by the table: Parakeet is stored from the start and is nobody’s choice', () => {
  for (const settings of [{ languageModels: {} }, earlier({ onboardingCompleted: undefined })]) {
    const after = store(settings, choices.setChosenLanguages(settings, ['cs', 'fa']));
    assert.deepEqual([after.languageModels, after.usualLanguage, record(after)], [{}, 'cs', ['cs', 'tinyasr-pl-cs-sk']]);
  }
  assert.deepEqual(record({ languageModels: {} }), ['auto', 'parakeet']);
});

test('Auto-detect starts a recording only when Parakeet takes all languages by the table and nobody chose otherwise', () => {
  const settings = (recordingLanguages, languageModels = {}) => ({ recordingLanguages, languageModels, usualLanguage: recordingLanguages.at(-1) });
  assert.equal(choices.getStartLanguage(settings(['en', 'de'])), 'auto');
  assert.equal(choices.getStartLanguage(settings(['en', 'fa'])), 'fa');
  assert.equal(choices.getStartLanguage(settings(['en', 'cs'], { cs: PARAKEET })), 'cs', 'Parakeet by choice is not by the table');
  assert.equal(choices.getStartLanguage(settings(['en', 'de'], { de: SMALL })), 'de');
  assert.equal(choices.getStartLanguage(settings(['en', 'de'], { de: PARAKEET })), 'auto', 'an entry for the recommended model says nothing');
  assert.equal(choices.getStartLanguage({ ...settings(['fa']), keptAuto: 'qwen3-asr' }), 'auto');
  assert.equal(choices.getStartLanguage({ ...settings(['fa']), keptAuto: 'qwen3-asr' }, STORE), 'fa', 'there is no Qwen3-ASR to go on with');
});

test('a language on Record stays, one that is not among the chosen ones uses the recommended model, and Auto-detect needs to be allowed', () => {
  const settings = { recordingLanguages: ['en', 'fa'], usualLanguage: 'fa', languageModels: { fa: SMALL, ar: SMALL }, transcriptionLanguage: 'en' };
  assert.deepEqual(record(settings), ['en', 'parakeet']);
  assert.deepEqual(record({ ...settings, transcriptionLanguage: 'ar' }), ['ar', 'tinyasr-ar'], 'the entry is for a language that is not chosen');
  assert.deepEqual(record({ ...settings, transcriptionLanguage: 'auto' }), ['fa', SMALL]);
  assert.deepEqual(record({ ...settings, transcriptionLanguage: 'xx' }), ['fa', SMALL]);
  assert.deepEqual(record({ ...settings, transcriptionLanguage: 'fil' }), ['fil', SMALL]);
  assert.deepEqual(record({ ...settings, transcriptionLanguage: 'fil' }, STORE), ['fa', 'tinyasr-fa'], 'the Store build has no Qwen3-ASR');
});

test('damaged settings are not used, and nothing else is written over them', () => {
  for (const languageModels of ['x', [], 7, { fa: 'nothing', en: 3, toString: SMALL, de: 'tinyasr-fa' }]) {
    const settings = { recordingLanguages: ['en', 'fa', 'xx', 7, null], usualLanguage: { a: 1 }, languageModels, keptAuto: 'whisper', transcriptionLanguage: 5 };
    assert.deepEqual(record(settings), ['en', 'parakeet'], JSON.stringify(languageModels));
    assert.equal(choices.convertEarlierChoices(settings), null);
  }
  assert.deepEqual(record({ recordingLanguages: 'fa', usualLanguage: 'fa' }), ['auto', 'parakeet']);
  for (const settings of [null, undefined, {}]) assert.deepEqual(record(settings), ['auto', 'parakeet']);

  const settings = { recordingLanguages: ['fil', 'en', 'xx'], usualLanguage: 'fil', languageModels: { fil: 'later', xx: 'y' }, qwen3Asr: { modelId: LARGE } };
  const after = store(settings, choices.setChosenLanguages(settings, ['en', 'fa'], STORE));
  assert.deepEqual(after.recordingLanguages, ['en', 'fa', 'fil', 'xx'], 'a language that this build does not offer stays stored');
  assert.deepEqual(after.languageModels, settings.languageModels);
});

test('a change of the languages keeps the usual one, or makes the next one usual, and ends the kept Auto-detect', () => {
  const settings = {
    recordingLanguages: ['en', 'cs', 'fa'], usualLanguage: 'cs', languageModels: { cs: PARAKEET, fa: SMALL }, keptAuto: 'parakeet', transcriptionLanguage: 'auto',
  };
  assert.equal(choices.setChosenLanguages(settings, ['fa', 'cs', 'en']), null, 'the same languages are no change');
  const added = store(settings, choices.setChosenLanguages(settings, ['en', 'cs', 'fa', 'el']));
  assert.deepEqual([added.usualLanguage, added.keptAuto, record(added), added.languageModels.el], ['cs', undefined, ['cs', 'parakeet'], undefined]);
  const removed = store(settings, choices.setChosenLanguages(settings, ['en', 'fa']));
  assert.deepEqual([removed.usualLanguage, removed.languageModels, record(removed)], ['fa', { fa: SMALL }, ['fa', SMALL]]);
  const first = store(removed, choices.setChosenLanguages(removed, ['en']));
  assert.deepEqual([first.usualLanguage, record(first)], ['en', ['auto', 'parakeet']]);
  const none = store(first, choices.setChosenLanguages(first, []));
  assert.deepEqual([none.recordingLanguages, none.usualLanguage, record(none)], [[], undefined, ['auto', 'parakeet']]);
  const again = store(none, choices.setChosenLanguages({ ...none, activeEngine: 'qwen3-asr' }, ['fa']));
  assert.deepEqual(record(again), ['fa', 'tinyasr-fa'], 'an earlier engine does not come back');
});

test('another model is stored for its language only, and the recommended one removes the entry', () => {
  const settings = { recordingLanguages: ['en', 'fa'], usualLanguage: 'en', languageModels: {}, transcriptionLanguage: 'en' };
  const other = store(settings, choices.setLanguageModel(settings, 'fa', LARGE));
  assert.deepEqual([other.languageModels, other.usualLanguage], [{ fa: LARGE }, 'en']);
  assert.deepEqual(choices.listBetterModels(other), [{
    language: 'fa', used: { engine: 'qwen3-asr', modelId: LARGE }, recommended: { engine: 'tinyasr', modelId: 'tinyasr-fa' },
  }]);
  assert.deepEqual(choices.listUsedModels(other).map(({ modelId, languages, forAuto }) => [modelId, languages, forAuto]), [[PARAKEET, ['en'], false], [LARGE, ['fa'], false]]);
  assert.deepEqual(other.declinedLanguageModels, { fa: 'tinyasr-fa' }, 'a choice by hand turns the recommended model down');
  const back = store(other, choices.setRecommendedModel(other, 'fa'));
  assert.deepEqual([back.languageModels, back.declinedLanguageModels], [{}, {}]);
  assert.deepEqual(choices.listBetterModels(back), []);
  for (const [code, modelId, context] of [['fa', PARAKEET], ['de', PARAKEET], ['fa', 'x'], ['fa', LARGE, STORE], ['auto', PARAKEET]]) {
    assert.equal(choices.setLanguageModel(settings, code, modelId, context), null, `${code} ${modelId}`);
  }
  assert.equal(choices.setUsualLanguage(settings, 'de'), null);
  assert.deepEqual(record(store(settings, choices.setUsualLanguage(settings, 'fa'))), ['fa', 'tinyasr-fa']);
});

test('a choice before the upgrade has run does not lose what the earlier version stored', () => {
  const settings = earlier({ activeEngine: 'qwen3-asr', qwen3Asr: { modelId: LARGE }, recordingLanguages: ['en', 'fa', 'tr'] });
  const after = store(settings, choices.setLanguageModel(settings, 'tr', 'tinyasr-tr-az'));
  assert.deepEqual([after.languageModels, after.keptAuto, after.recordingLanguages], [{ en: LARGE, fa: LARGE }, undefined, ['en', 'fa', 'tr']]);
  assert.deepEqual(after.declinedLanguageModels, {}, 'what the earlier version stored turned nothing down');
  assert.equal('declinedLanguageModels' in convert(settings), false);
});

test('Qwen3-ASR has the size that was chosen, else an installed 1.7B, else 0.6B', () => {
  const size = (qwen3Asr, installedQwenModels) => choices.getQwenModelId({ qwen3Asr }, { installedQwenModels });
  assert.equal(size({ modelId: SMALL }, [LARGE]), SMALL);
  assert.equal(size(undefined, [LARGE]), LARGE);
  assert.equal(size({ contextTerms: 'Ava' }, [LARGE]), LARGE);
  assert.equal(size(undefined, [SMALL, LARGE]), LARGE, 'a second download changes nothing');
  assert.equal(size(undefined, [SMALL]), SMALL);
  assert.equal(size({ modelId: 'x' }), SMALL);
  assert.deepEqual(record({ recordingLanguages: ['zh'], usualLanguage: 'zh' }, { installedQwenModels: [LARGE] }), ['zh', LARGE]);
});
