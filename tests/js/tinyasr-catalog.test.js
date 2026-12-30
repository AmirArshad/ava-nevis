'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { LOCK } = require('../../src/main/tinyasr-model-files');
const { TINYASR_LANGUAGES, describeTinyAsrVariant, findTinyAsrLanguage, listTinyAsrModelSpecs } = require('../../src/main/tinyasr-catalog');

test('every language of the app names a pinned model that has its code, and all models but one are used', () => {
  for (const { language, modelId, code } of Object.values(TINYASR_LANGUAGES)) {
    const model = LOCK.models.find(({ id }) => id === modelId);
    assert.ok(model?.languages.includes(code), `${language}: ${modelId} has no ${code}`);
    assert.match(language, /^[a-z]{2,8}(?:-[A-Z][a-z]{3})?$/);
  }
  // Other files have the languages of this one too, and were tested instead.
  const offered = listTinyAsrModelSpecs().map(({ id }) => id);
  assert.deepEqual(LOCK.models.map(({ id }) => id).filter((id) => !offered.includes(id)), ['tinyasr-en-fa']);
});

test('the languages of the phone app have the model and the code they have there', () => {
  // Packages/AvaNevisKit/Tests/AVCoreTests/TinyASRLanguageTests.swift: what is offered, and the special ones.
  const offered = 'fa ar hi id mk ms th tr vi el lv lt et sk sl bg cs fi af am as az be bn bs ckb gu he hy is ka kk km kn ky lo ml mn mr my nb or pa sr sr-Latn ta te tg ur uz';
  for (const language of offered.split(' ')) assert.equal(findTinyAsrLanguage(language)?.language, language);
  for (const [language, modelId, code] of [
    ['bn', 'tinyasr-bn', 'bn'], ['ckb', 'tinyasr-ku', 'ku-Sorani'], ['nb', 'tinyasr-nl-sv-no-da-is-af', 'no-Bokmål'],
    ['uz', 'tinyasr-uz', 'uz-Latn'], ['sr', 'tinyasr-bg-sr-hr-bs-sl-mk', 'sr'], ['sr-Latn', 'tinyasr-bg-sr-hr-bs-sl-mk', 'sr_latn'],
    ['pa', 'tinyasr-gu-bn-pa-si-or-as', 'pa'], ['km', 'tinyasr-en-km', 'km'], ['fa', 'tinyasr-fa', 'fa'],
  ]) assert.deepEqual({ ...findTinyAsrLanguage(language) }, { language, modelId, code });
  assert.equal(describeTinyAsrVariant(findTinyAsrLanguage('fa')), 'fa, beam 1');
});

test('a code is found however it is written, and nothing is guessed', () => {
  assert.equal(findTinyAsrLanguage(' SR_LATN ').language, 'sr-Latn');
  for (const language of [null, undefined, '', 'auto', 'unknown', 'fil', 'mt', 'fa-IR', 'xx', 'constructor']) assert.equal(findTinyAsrLanguage(language), null, String(language));
});

test('a model is named by the languages it has in the app', () => {
  const nameOf = (id) => listTinyAsrModelSpecs().find((model) => model.id === id).displayName;
  assert.equal(nameOf('tinyasr-fa'), 'TinyASR Persian');
  assert.equal(nameOf('tinyasr-lt-lv'), 'TinyASR Latvian and Lithuanian');
  assert.equal(nameOf('tinyasr-zh'), 'TinyASR Chinese');
});
