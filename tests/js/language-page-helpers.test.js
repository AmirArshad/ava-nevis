'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const page = require('../../src/renderer/language-page-helpers');

const PARAKEET = 'parakeet-tdt-0.6b-v3';
const SMALL = 'qwen3-asr-0.6b';
const settings = (recordingLanguages, more = {}) => ({
  recordingLanguages, usualLanguage: recordingLanguages[0], languageModels: {}, transcriptionLanguage: recordingLanguages[0], ...more,
});

test('the sentence says what a new recording really does', () => {
  const say = (value) => page.describeStart(value, {});
  assert.equal(say(settings([], { transcriptionLanguage: 'auto' })), 'Add a language to get started.');
  assert.equal(say(settings(['en', 'fr'], { transcriptionLanguage: 'auto' })), 'AvaNevis detects the language automatically (Auto-detect).');
  assert.equal(say(settings(['en', 'fa'], { usualLanguage: 'fa', transcriptionLanguage: 'fa' })), 'New recordings default to Persian.');
  assert.equal(say(settings(['en'], { transcriptionLanguage: 'auto', keptAuto: 'parakeet' })), 'Auto-detect uses Parakeet v3.');
  assert.equal(
    say(settings(['en', 'fa'], { transcriptionLanguage: 'auto', keptAuto: 'parakeet' })),
    'Auto-detect uses Parakeet v3, which doesn’t support Persian.',
  );
});

test('a line per language with its model, its short name, and no Remove for the last one', () => {
  const lines = page.listLanguageLines(settings(['en', 'fa', 'he']), {});
  assert.deepEqual(lines.map(({ name, shortName, isUsual, isWeak, canRemove }) => [name, shortName, isUsual, isWeak, canRemove]), [
    ['English', 'Parakeet v3', true, false, true], ['Hebrew', 'TinyASR', false, true, true], ['Persian', 'TinyASR', false, false, true],
  ]);
  assert.equal(page.listLanguageLines(settings(['en']), {})[0].canRemove, false);
});

test('every model of the build is listed once; a Store build has no Qwen3-ASR', () => {
  const all = page.listAllModels({});
  assert.equal(new Set(all).size, all.length);
  assert.ok(all.includes(PARAKEET) && all.includes(SMALL) && all.includes('tinyasr-fa'));
  assert.ok(!page.listAllModels({ isStoreBuild: true }).includes(SMALL));
});

test('removing a language offers its model only when nothing else needs it', () => {
  const ask = (value, code) => page.describeLanguageRemoval(value, {}, code, { isInstalled: true });
  const persian = ask(settings(['en', 'fa']), 'fa');
  assert.deepEqual([persian.title, persian.offersModel, persian.lines], ['Remove Persian?', true, ['Saved recordings and transcripts stay in Library.']]);
  const usual = ask(settings(['en', 'fr']), 'en');
  assert.deepEqual([usual.offersModel, usual.lines], [false, ['French will become your preferred language.', 'French still uses Parakeet v3. It will stay on this computer.', 'Saved recordings and transcripts stay in Library.']]);
  assert.equal(page.describeLanguageRemoval(settings(['en', 'fa']), {}, 'fa').offersModel, false);
  const loading = (value, code) => page.describeLanguageRemoval(value, {}, code, { isLoading: true });
  assert.deepEqual([persian.offersStop, loading(settings(['en', 'fa']), 'fa').offersStop, loading(settings(['en', 'fa']), 'fa').offersModel], [false, true, false]);
  const shared = loading(settings(['en', 'fr']), 'en');
  assert.deepEqual([shared.offersStop, shared.lines[1]], [false, 'French still uses Parakeet v3. Its download will continue.']);
  assert.equal(ask(settings(['en']), 'en'), null);
});

test('removing a model says which languages lose it', () => {
  const used = page.describeModelRemoval(settings(['en', 'fr', 'fa']), {}, PARAKEET);
  assert.deepEqual(used.lines, ['Parakeet v3 and its GPU runtime will be removed from this computer.', 'English and French can’t be transcribed until you download a model for them again.', 'Saved recordings and transcripts stay in Library.']);
  assert.equal(page.describeModelRemoval(settings(['en']), {}, 'tinyasr-fa').lines[0], 'Not used by any of your selected languages.');
  const auto = settings(['zh'], { transcriptionLanguage: 'auto', keptAuto: 'parakeet' });
  assert.equal(page.describeModelRemoval(auto, {}, PARAKEET).lines[1], 'Auto-detect won’t work until you download it again.');
});
