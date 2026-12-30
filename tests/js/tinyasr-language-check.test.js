'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const TABLE = require('../../build/tinyasr/tinyasr-language-check.json');
const { files } = require('../../package.json').build;
const { LOCK } = require('../../src/main/tinyasr-model-files');
const { QWEN3_ASR_SUPPORTED_LANGUAGES } = require('../../src/main/qwen3-asr-catalog');
const { PARAKEET_SUPPORTED_LANGUAGES } = require('../../src/main/transcription-engine-catalog');

// Where a TinyASR model or the detector has another code than the app.
const APP_CODES = { 'ku-Sorani': 'ckb', 'no-Bokmål': 'nb', sr_latn: 'sr-Latn', 'uz-Latn': 'uz', 'zh-Hans': 'zh', no: 'nb', tl: 'fil' };
const appCode = (code) => APP_CODES[code] || code;
const OFFERED = new Set([
  ...PARAKEET_SUPPORTED_LANGUAGES,
  ...QWEN3_ASR_SUPPORTED_LANGUAGES,
  ...LOCK.models.flatMap((model) => model.languages).map(appCode),
]);

test('the warning about a wrong language names only languages that the app offers', () => {
  assert.ok(Object.keys(TABLE.languages).length > 60);
  for (const [chosen, heard] of Object.entries(TABLE.languages)) {
    assert.ok(OFFERED.has(chosen), chosen);
    assert.ok(heard.length > 0 && new Set(heard).size === heard.length, chosen);
    for (const code of heard) {
      assert.ok(OFFERED.has(appCode(code)), `${chosen}: ${code}`);
      assert.notEqual(appCode(code), chosen);
    }
  }
});

test('languages and pairs that did not pass the measurement never warn', () => {
  for (const language of ['is', 'ky', 'mt']) assert.equal(TABLE.languages[language], undefined, language);
  for (const [chosen, heard] of [['ur', 'hi'], ['hi', 'ur'], ['ms', 'id'], ['sr', 'bs'], ['sr-Latn', 'bs'], ['hr', 'sr'], ['lo', 'th'], ['el', 'es']]) {
    assert.ok(!TABLE.languages[chosen].includes(heard), `${chosen} heard as ${heard}`);
  }
});

test('the table belongs to the pinned detector, has a strict rule and ships with the app', () => {
  assert.equal(TABLE.detector, LOCK.languageDetector.sha256);
  assert.ok(TABLE.rule.minCertainty >= 0.8 && TABLE.rule.minCertainty < 1);
  assert.ok(TABLE.rule.minSpeechSeconds >= 5);
  assert.ok(files.includes('build/tinyasr/*.json'));
});
