'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getFirstLanguage, listLanguages, listModels, listNotes } = require('../../src/renderer/retranscribe-helpers');
const { describeNewChoice } = require('../../src/renderer/transcription-retry-helpers');
const { PARAKEET_MODEL_ID: PARAKEET, listOfferedLanguages } = require('../../src/renderer/language-model-helpers');

const SMALL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';
const preferences = (languages, more = {}) => ({ recordingLanguages: languages, usualLanguage: languages[0], languageModels: {}, ...more });
const ids = (language, context) => listModels(language, context).map((entry) => entry.modelId);

test('every language of the build has models, one is recommended and first, and each has a reason', () => {
  for (const isStoreBuild of [false, true]) {
    const context = { preferences: preferences(['en']), isStoreBuild };
    for (const code of listOfferedLanguages({ isStoreBuild })) {
      const listed = listModels(code, context);
      assert.deepEqual(listed.map((entry) => entry.isRecommended), listed.map((_entry, index) => index === 0), code);
      assert.ok(listed.every((entry) => entry.name && entry.reason), code);
      assert.equal(listed.some((entry) => entry.modelId.startsWith('qwen')) && isStoreBuild, false, code);
    }
  }
  const direct = { preferences: preferences(['en']) };
  assert.deepEqual(ids('fa', direct), ['tinyasr-fa', SMALL, LARGE], 'Parakeet v3 has no Persian');
  assert.deepEqual(ids('el', direct), ['tinyasr-el', PARAKEET, SMALL, LARGE]);
  assert.equal(ids('zh', { preferences: preferences(['zh'], { qwen3Asr: { modelId: LARGE } }) })[0], LARGE);
  const qwenStatus = { models: [{ id: LARGE, installed: true }] };
  assert.equal(ids('zh', { preferences: preferences(['zh']), qwenStatus })[0], LARGE, 'the size that is there');
});

test('Auto-detect is offered with Parakeet v3 alone, and only where the rules allow it', () => {
  const european = { preferences: preferences(['en', 'de']) };
  assert.equal(listLanguages(european)[0], 'auto');
  assert.deepEqual(ids('auto', european), [PARAKEET]);
  assert.ok(!listLanguages({ preferences: preferences(['fa', 'en']) }).includes('auto'));
});

test('the window starts on the language of the transcript, else on the saved one, else on the usual one', () => {
  const context = { preferences: preferences(['de', 'en']) };
  for (const [meeting, language] of [
    [{ transcriptionResult: { engine: 'tinyasr', language: 'fa' }, transcriptionRequest: { language: 'el' } }, 'fa'],
    [{ detectedLanguage: 'fr', transcriptionResult: { engine: 'parakeet', language: 'auto' }, language: 'auto' }, 'fr'],
    [{ transcriptionStatus: 'failed', transcriptionRequest: { engine: 'tinyasr', language: 'el' } }, 'el'],
    [{ language: 'en', model: 'unknown' }, 'de'], [{ language: 'auto' }, 'de'], [{ language: 'xx' }, 'de'], [{}, 'de'],
  ]) assert.equal(getFirstLanguage(meeting, context), language, JSON.stringify(meeting));
});

test('the notes say what the choice loses', () => {
  const context = { preferences: preferences(['en']) };
  const notes = (modelId, language, more = {}) => listNotes({ meeting: {}, modelId, language, context, ...more });
  assert.deepEqual(notes(PARAKEET, 'en'), []);
  assert.deepEqual(notes(SMALL, 'fa'), ['Qwen3-ASR doesn’t add speaker names.']);
  for (const code of ['zh', 'yue']) assert.deepEqual(notes(SMALL, code), ['Qwen3-ASR doesn’t add speaker names. Choose TinyASR for speaker names.']);
  assert.deepEqual(notes('tinyasr-fa', 'fa'), []);
  assert.match(notes('tinyasr-ja', 'ja')[0], /less exact in this language/);
  for (const modelId of [PARAKEET, SMALL]) {
    assert.deepEqual(notes(modelId, 'en', { canFindSpeakers: false }), ['On a computer without an NVIDIA graphics card, no model adds speaker names.']);
  }
  assert.match(notes(PARAKEET, 'en', { isPartlyReadable: true })[0], /will miss words/);
});

test('the choice for main has the device of Settings, and says when it leaves the graphics card or the vocabulary', () => {
  const meeting = { transcriptionRequest: { engine: 'qwen3-asr', modelId: SMALL, language: 'zh', device: 'cuda', contextTerms: 'Kyoto' } };
  const context = { preferences: preferences(['en'], { qwen3Asr: { device: 'cpu', contextTerms: 'Other' } }), parakeetStatus: { device: 'cuda' } };
  const qwen = describeNewChoice(meeting, context, { modelId: LARGE, language: 'ja' });
  assert.deepEqual(qwen.selection, { engine: 'qwen3-asr', modelId: LARGE, language: 'ja', contextTerms: 'Kyoto', device: 'cpu', allowCpu: true });
  assert.match(qwen.note, /^Runs on your processor/);
  const parakeet = describeNewChoice(meeting, context, { modelId: PARAKEET, language: 'auto' });
  assert.deepEqual(parakeet, { selection: { engine: 'parakeet', language: 'auto' }, note: 'Custom vocabulary saved with this recording won’t be used.' });
  const tiny = describeNewChoice(meeting, context, { modelId: 'tinyasr-fa', language: 'fa' });
  assert.deepEqual(tiny.selection, { engine: 'tinyasr', modelId: 'tinyasr-fa', language: 'fa' });
});
