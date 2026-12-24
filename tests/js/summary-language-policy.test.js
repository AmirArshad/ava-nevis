'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { SUMMARY_LANGUAGE_POLICY_VERSION, SUMMARY_LANGUAGE_NAMES, getSummaryLanguagePolicy } = require('../../src/summary-language-policy');
const { PARAKEET_SUPPORTED_LANGUAGES } = require('../../src/main/transcription-engine-catalog');
const { QWEN3_ASR_SUPPORTED_LANGUAGES } = require('../../src/main/qwen3-asr-catalog');

// tests/python/test_summary_language.py compares this list with the Python one, and the
// Python one with the languages the text detector knows.
test('a summary can be written in every language the app can transcribe, and in Panjabi', () => {
  const transcribed = new Set([...PARAKEET_SUPPORTED_LANGUAGES, ...QWEN3_ASR_SUPPORTED_LANGUAGES]);
  assert.equal(transcribed.size, 39);
  assert.deepEqual(Object.keys(SUMMARY_LANGUAGE_NAMES).sort(), [...transcribed, 'pa'].sort());
  const names = Object.values(SUMMARY_LANGUAGE_NAMES);
  assert.deepEqual(names, [...names].sort());
  assert.equal(new Set(names).size, names.length);
  assert.equal(SUMMARY_LANGUAGE_POLICY_VERSION, 'summary-language-v6');
});

test('every supported model on a supported system gets the whole list', () => {
  const policy = getSummaryLanguagePolicy('qwen3.5-9b-q4-k-m', 'linux', 'x64');
  assert.equal(policy.version, 'summary-language-v6');
  assert.deepEqual(policy.languages, Object.keys(SUMMARY_LANGUAGE_NAMES));
  assert.equal(policy.names.fa, 'Persian');
  assert.deepEqual(getSummaryLanguagePolicy('qwen3.5-9b-q4-k-m', 'darwin', 'x64').languages, []);
});
