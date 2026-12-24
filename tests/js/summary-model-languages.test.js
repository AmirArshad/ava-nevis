'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { AI_MODEL_CATALOG } = require('../../src/ai-addon/catalog/model-catalog');
const { resolveExternalUrl } = require('../../src/main-process/url-and-legal-helpers');
const { SUMMARY_LANGUAGE_TEXTS, describeSummaryModelLanguages } = require('../../src/renderer/summary-language-helpers');

const { models, retiredModels } = AI_MODEL_CATALOG.summary;

test('every summary model, retired ones too, has a language label and the page of its maker', () => {
  const all = [...models, ...retiredModels];
  assert.ok(models.length > 0 && retiredModels.length > 0);
  for (const model of all) {
    assert.ok(['many', 'english', 'unstated'].includes(model.languageSupport), `${model.id} has no language label`);
    assert.match(model.makerUrl || '', /^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+$/, `${model.id} has no page of its maker`);
  }
});

test('the app may open the page of every maker, and no other page of that maker', () => {
  const blocked = [...models, ...retiredModels].map(({ makerUrl }) => makerUrl).filter((url) => resolveExternalUrl(url) !== url);
  assert.deepEqual(blocked, [], 'add the exact path to TRUSTED_HUGGING_FACE_PATHS');
  for (const { makerUrl } of [...models, ...retiredModels]) {
    for (const url of [`${makerUrl}/tree/main`, `${makerUrl}-other`, new URL('.', makerUrl).href]) assert.equal(resolveExternalUrl(url), null, url);
  }
});

test('the labels are the ones the makers state', () => {
  const labels = (list) => Object.fromEntries(list.map((model) => [model.id, model.languageSupport]));
  assert.deepEqual(labels(models), {
    'qwen3.5-9b-q4-k-m': 'many', 'bonsai-2-9b-q2-0': 'unstated', 'gemma-4-12b': 'many', 'bonsai-2.5-27b-q2-0': 'unstated',
    'gemma-4-26b-a4b': 'many', 'qwen4-35b-a3b': 'unstated', 'inkling-2-mini': 'english',
  });
  assert.deepEqual(labels(retiredModels), {
    'bonsai-2-27b-q2-0': 'unstated', 'qwen3.5-4b-q4-k-m': 'many', 'ministral-3-14b': 'many', 'qwen3.8-27b': 'unstated', 'gemma-4-e4b': 'many',
  });
});

test('a card shows the label, or that the model is Chat only here, and never a number of languages', () => {
  const makerUrl = 'https://huggingface.co/a/b';
  const card = (extra) => describeSummaryModelLanguages({ languagePolicy: { languages: ['en', 'it'] }, makerUrl, ...extra });
  assert.equal(card({ languageSupport: 'many' }).key, 'labelMany');
  assert.equal(card({ languageSupport: 'english' }).key, 'labelEnglish');
  assert.equal(card({ languageSupport: 'unstated' }).key, 'labelUnstated');
  assert.equal(card({ languageSupport: 'many' }).makerUrl, makerUrl);
  assert.equal(card({ languageSupport: 'many', languagePolicy: { languages: [] } }).key, 'labelChatOnly');
  assert.equal(card({ languageSupport: 'many', qualifiedLanguages: ['en'] }).key, 'labelMany', 'the old list decides nothing');
  assert.equal(card({ languageSupport: 'many', fit: { status: 'unavailable' } }), null);
  assert.equal(describeSummaryModelLanguages(null), null);
  for (const key of ['labelMany', 'labelEnglish', 'labelUnstated', 'labelChatOnly']) assert.doesNotMatch(SUMMARY_LANGUAGE_TEXTS[key], /\d/);
});
