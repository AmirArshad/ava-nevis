'use strict';

/** Which model takes which language: the table, its pinned files, and what differs from the phone app. */

const test = require('node:test');
const assert = require('node:assert/strict');
const phone = require('../fixtures/phone-language-table.json');
const { LOCK } = require('../../src/main/tinyasr-model-files');
const { getTinyAsrModelSpec } = require('../../src/main/tinyasr-catalog');
const { getQwen3AsrModelSpec } = require('../../src/main/qwen3-asr-catalog');
const { PARAKEET_MODEL_ID, PARAKEET_SUPPORTED_LANGUAGES } = require('../../src/main/transcription-engine-catalog');
const { resolveTranscriptionRequest, validateStoredRequest } = require('../../src/main/transcription-engine-resolver');
const helpers = require('../../src/renderer/language-model-helpers');

const {
  getLanguageName, getLanguageSearchNames, getModelName, getRecommendedModel, isWeakLanguage, listLanguageModels,
  listOfferedLanguages, normalizeLanguageCode, TINYASR_LANGUAGES,
} = helpers;
const STORE = { isStoreBuild: true };
const engineOf = (code, build) => getRecommendedModel(code, build)?.engine;

test('every offered language has an engine, a pinned model with its code, and a request that main accepts, in both builds', () => {
  for (const build of [{}, STORE]) {
    const offered = listOfferedLanguages(build);
    assert.equal(offered.length, build.isStoreBuild ? 70 : 71);
    for (const language of offered) {
      for (const { engine, modelId } of listLanguageModels(language, build)) {
        assert.ok(!build.isStoreBuild || engine !== 'qwen3-asr', language);
        if (engine === 'parakeet') {
          assert.equal(modelId, PARAKEET_MODEL_ID);
          assert.ok(PARAKEET_SUPPORTED_LANGUAGES.includes(language), language);
        } else if (engine === 'qwen3-asr') {
          assert.ok(getQwen3AsrModelSpec(modelId), modelId);
        } else {
          const { code } = TINYASR_LANGUAGES[language];
          assert.ok(getTinyAsrModelSpec(modelId), `${language}: ${modelId}`);
          assert.ok(LOCK.models.find(({ id }) => id === modelId).languages.includes(code), `${language}: ${code}`);
        }
        const target = { platform: 'linux', arch: 'x64', cpuSupportsAvx2: true, device: 'cpu' };
        const { ok, request, message } = resolveTranscriptionRequest({ engine, language, modelId }, target);
        assert.equal(ok, true, `${language}: ${message}`);
        assert.equal(request.language, language);
        assert.equal(validateStoredRequest(request, target).ok, true, language);
      }
    }
  }
});

test('the table of the phone app holds here, except for the languages that are named', () => {
  // On the phone Apple takes ja, ko, zh and yue, and nobody has fil.
  const differences = { ja: 'tinyasr', ko: 'tinyasr', zh: 'qwen3-asr', yue: 'qwen3-asr', fil: 'qwen3-asr' };
  const tiny = new Map(phone.tinyAsr.map((row) => [row.language, row]));
  for (const { language, model, code = language, weak = false } of phone.tinyAsr) {
    assert.deepEqual(getRecommendedModel(language), { engine: 'tinyasr', modelId: `tinyasr-${model}` }, language);
    assert.equal(TINYASR_LANGUAGES[language].code, code);
    assert.equal(isWeakLanguage(language), weak, language);
  }
  for (const language of phone.parakeetLanguages.filter((code) => !tiny.has(code))) assert.equal(engineOf(language), 'parakeet', language);
  assert.deepEqual([...phone.parakeetLanguages].sort(), [...PARAKEET_SUPPORTED_LANGUAGES].sort());
  assert.deepEqual(listOfferedLanguages().filter((code) => engineOf(code) === 'parakeet').sort(), [...phone.detectable].sort());

  const known = new Set([...tiny.keys(), ...phone.parakeetLanguages]);
  assert.deepEqual(listOfferedLanguages().filter((code) => !known.has(code)).sort(), Object.keys(differences).sort());
  for (const [language, engine] of Object.entries(differences)) assert.equal(engineOf(language), engine, language);
  assert.deepEqual(phone.appleFirst.filter((code) => !differences[code]), []);
});

test('the Microsoft Store build has no Qwen3-ASR: Chinese and Cantonese go to TinyASR, and Filipino is not offered', () => {
  assert.deepEqual(getRecommendedModel('zh', STORE), { engine: 'tinyasr', modelId: 'tinyasr-zh' });
  assert.deepEqual(getRecommendedModel('yue', STORE), { engine: 'tinyasr', modelId: 'tinyasr-yue' });
  assert.equal(getRecommendedModel('fil', STORE), null);
  assert.deepEqual(listLanguageModels('fil', STORE), []);
  for (const code of ['si', 'ku', 'zh-Hant', 'auto', '', 'constructor', undefined]) assert.equal(getRecommendedModel(code), null, String(code));
});

test('the other models of a language come after the recommended one, and only those that know it', () => {
  const ids = (code, build) => listLanguageModels(code, build).map(({ modelId }) => modelId);
  const PARAKEET = 'parakeet-tdt-0.6b-v3';
  assert.deepEqual(ids('fa'), ['tinyasr-fa', 'qwen3-asr-0.6b', 'qwen3-asr-1.7b']);
  assert.deepEqual(ids('cs'), ['tinyasr-pl-cs-sk', PARAKEET, 'qwen3-asr-0.6b', 'qwen3-asr-1.7b']);
  assert.deepEqual(ids('mt'), [PARAKEET]);
  assert.deepEqual(ids('bn'), ['tinyasr-bn']);
  assert.deepEqual(ids('zh', { qwenModelId: 'qwen3-asr-1.7b' }), ['qwen3-asr-1.7b', 'tinyasr-zh', 'qwen3-asr-0.6b']);
  assert.deepEqual(ids('en', STORE), [PARAKEET, 'tinyasr-en-es-it-pt']);
  for (const [codes, file] of [
    ['en es pt it', 'en-es-it-pt'], ['de fr', 'fr-de'], ['ru uk', 'en-ru-uk'], ['hr', 'bg-sr-hr-bs-sl-mk'], ['hu', 'hu-fi-et'],
    ['pl', 'pl-cs-sk'], ['nl da sv', 'nl-sv-no-da-is-af'], ['ro', 'ro-sq'],
  ]) for (const code of codes.split(' ')) assert.equal(ids(code)[1], `tinyasr-${file}`, code);
  assert.deepEqual(listLanguageModels('fa').map(({ isRecommended }) => isRecommended), [true, false, false]);
});

test('every offered language has a name of its own, one place in the order, and other names for the search', () => {
  const offered = listOfferedLanguages();
  const names = offered.map(getLanguageName);
  assert.equal(new Set(names).size, offered.length);
  assert.ok(names.every(Boolean));
  assert.equal(offered.join(' ').startsWith('en it es pt de fr ru uk pl nl sk cs ro hr bg fi sv hu et da lt mt el lv sl af am ar hy '), true);
  const others = names.slice(PARAKEET_SUPPORTED_LANGUAGES.length);
  assert.deepEqual(others, [...others].sort((left, right) => left.localeCompare(right, 'en')));
  assert.deepEqual(getLanguageSearchNames('fa'), ['Persian', 'Farsi']);
  assert.deepEqual(getLanguageSearchNames('zh'), ['Chinese', 'Mandarin']);
});

test('a code keeps its script however it is written, and models have names', () => {
  for (const [written, code] of [['SR_latn', 'sr-Latn'], [' FA ', 'fa'], ['uz-CYRL', 'uz-Cyrl'], ['ckb', 'ckb'], [null, ''], ['auto', 'auto']]) {
    assert.equal(normalizeLanguageCode(written), code);
  }
  assert.deepEqual(['parakeet-tdt-0.6b-v3', 'qwen3-asr-1.7b', 'tinyasr-lt-lv', 'tinyasr-ku', 'nothing'].map(getModelName),
    ['Parakeet v3', 'Qwen3-ASR 1.7B', 'TinyASR Latvian and Lithuanian', 'TinyASR Kurdish', '']);
});
