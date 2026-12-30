'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { SUMMARY_LANGUAGE_POLICY_VERSION, SUMMARY_LANGUAGE_NAMES } = require('../../src/summary-language-policy');
const { PARAKEET_SUPPORTED_LANGUAGES } = require('../../src/main/transcription-engine-catalog');
const { QWEN3_ASR_SUPPORTED_LANGUAGES } = require('../../src/main/qwen3-asr-catalog');

// tests/python/test_summary_language.py compares this list with the Python one, and the
// Python one with the languages the text detector knows.
test('a summary can be written in every language of Parakeet v3 and Qwen3-ASR, and in Punjabi', () => {
  const transcribed = new Set([...PARAKEET_SUPPORTED_LANGUAGES, ...QWEN3_ASR_SUPPORTED_LANGUAGES]);
  assert.equal(transcribed.size, 39);
  assert.deepEqual(Object.keys(SUMMARY_LANGUAGE_NAMES).sort(), [...transcribed, 'pa'].sort());
  const names = Object.values(SUMMARY_LANGUAGE_NAMES);
  assert.deepEqual(names, [...names].sort());
  assert.equal(new Set(names).size, names.length);
  assert.equal(SUMMARY_LANGUAGE_POLICY_VERSION, 'summary-language-v6');
});

