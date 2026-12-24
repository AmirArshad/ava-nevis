'use strict';

// The rules of the summary window: tests check which message is chosen and with which names, not its wording.
const test = require('node:test');
const assert = require('node:assert/strict');

const helpers = require('../../src/renderer/summary-language-helpers');
const { DEFAULT_SETTINGS_PREFERENCES } = require('../../src/renderer/settings-preferences-helpers');
const { getSummaryLanguagePolicy, SUMMARY_LANGUAGE_NAMES } = require('../../src/summary-language-policy');

const {
  SAME_AS_RECORDING, SUMMARY_LANGUAGE_TEXTS, buildMessage, buildSummaryLanguageRequest, getStartingSummaryChoice,
  getSummaryChoiceMessages, getUnsureSummaryNote, getWeakLanguageNote, resolveLanguageDisplayName, resolveSummaryChoice,
} = helpers;

const policy = getSummaryLanguagePolicy('qwen3.5-9b-q4-k-m', 'linux', 'x64');
const withSummary = (summary, extra) => ({ textLanguage: 'it', language: 'auto', summary: 'Text', ai: { summary }, ...extra });
const start = (meeting, setting = SAME_AS_RECORDING) => getStartingSummaryChoice(meeting, { setting, policy });
const summarize = (messages) => messages.map(({ key, values }) => [key, values]);

test('the setting and the window use the same value for "Same as the recording"', () => {
  assert.equal(DEFAULT_SETTINGS_PREFERENCES.summaryLanguage, SAME_AS_RECORDING);
});

test('every language of a summary has the same name in the window and in the policy', () => {
  for (const [code, name] of Object.entries(SUMMARY_LANGUAGE_NAMES)) assert.equal(resolveLanguageDisplayName(code), name);
});

test('every placeholder of a sentence is filled in', () => {
  const values = { language: 'A', oldLanguage: 'B', recordingLanguage: 'C', model: 'D', betterModel: 'E' };
  for (const key of Object.keys(SUMMARY_LANGUAGE_TEXTS)) assert.doesNotMatch(buildMessage(SUMMARY_LANGUAGE_TEXTS, key, values).text, /[{}]|undefined/);
});

test('a first summary starts with the setting', () => {
  const meeting = { textLanguage: 'it', language: 'auto' };
  assert.equal(start(meeting), 'recording');
  assert.equal(start(meeting, 'en'), 'en');
  for (const setting of [undefined, null, '', 'he', 42]) assert.equal(start(meeting, setting), 'recording');
  assert.equal(start(null), 'recording');
});

test('making a summary again starts with the language of the current summary, not with the setting', () => {
  assert.equal(start(withSummary({ language: 'en', languageSource: 'chosen' })), 'en');
  assert.equal(start(withSummary({ language: 'it', languageSource: 'chosen' }), 'en'), 'it');
  assert.equal(start(withSummary({ language: 'it', languageSource: 'recording' }), 'en'), 'recording');
  // The transcript was made again and is now Italian: a summary that followed the recording still does.
  assert.equal(start(withSummary({ language: 'es', languageSource: 'recording' })), 'recording');
});

test('older summaries, which only say userConfirmed, keep their language', () => {
  assert.equal(start(withSummary({ language: 'it', languageSource: 'userConfirmed' }), 'en'), 'recording');
  assert.equal(start(withSummary({ language: 'es', languageSource: 'userConfirmed' }), 'en'), 'es');
  assert.equal(start(withSummary({ language: 'es' }), 'en'), 'es', 'no source at all');
  assert.equal(start(withSummary({ status: 'completed' }), 'en'), 'en', 'no language: the setting');
});

test('the request always names a language and who chose it, and nothing else', () => {
  const italian = { textLanguage: 'it', language: 'en' };
  assert.deepEqual(buildSummaryLanguageRequest(italian, 'recording', policy), { summaryLanguage: 'it', summaryLanguageSource: 'recording' });
  assert.deepEqual(buildSummaryLanguageRequest(italian, 'en', policy), { summaryLanguage: 'en', summaryLanguageSource: 'chosen' });
  assert.deepEqual(buildSummaryLanguageRequest(italian, 'it', policy), { summaryLanguage: 'it', summaryLanguageSource: 'chosen' });
  assert.deepEqual(buildSummaryLanguageRequest({ language: 'auto' }, 'recording', policy), { summaryLanguage: 'en', summaryLanguageSource: 'recording' });
  assert.deepEqual(resolveSummaryChoice({ language: 'auto' }, 'recording', policy), { language: 'en', source: 'recording', recordingLanguage: null });
});

test('the window says when the summary is in another language than the transcript', () => {
  const italian = { textLanguage: 'it' };
  assert.deepEqual(summarize(getSummaryChoiceMessages(italian, 'recording', policy)), []);
  assert.deepEqual(summarize(getSummaryChoiceMessages(italian, 'it', policy)), []);
  assert.deepEqual(summarize(getSummaryChoiceMessages(italian, 'en', policy)), [
    ['differentLanguage', { language: 'English', recordingLanguage: 'Italian' }],
  ]);
  // Nothing says what was spoken, so the sentence must not name a language of the transcript.
  assert.deepEqual(summarize(getSummaryChoiceMessages({ language: 'auto' }, 'de', policy)), [
    ['differentLanguageUnknownRecording', { language: 'German' }],
  ]);
  assert.deepEqual(summarize(getSummaryChoiceMessages({ language: 'auto' }, 'recording', policy)), []);
});

test('the window says which summary is replaced, only when its language is another one', () => {
  const meeting = withSummary({ language: 'it', languageSource: 'userConfirmed' });
  assert.deepEqual(summarize(getSummaryChoiceMessages(meeting, 'en', policy)), [
    ['differentLanguage', { language: 'English', recordingLanguage: 'Italian' }],
    ['replacesSummary', { oldLanguage: 'Italian' }],
  ]);
  assert.deepEqual(summarize(getSummaryChoiceMessages(meeting, 'recording', policy)), [['replacesCurrent', {}]]);
  assert.deepEqual(
    summarize(getSummaryChoiceMessages(withSummary({ language: 'en', languageSource: 'chosen' }), 'recording', policy)),
    [['replacesSummary', { oldLanguage: 'English' }]],
  );
  assert.deepEqual(getSummaryChoiceMessages(withSummary({ status: 'completed' }), 'recording', policy), [], 'an unknown old language is not named');
});

const model = (modelId, languageSupport, extra) => ({ modelId, modelName: modelId.toUpperCase(), languageSupport, languagePolicy: policy, ...extra });
const inkling = model('inkling', 'english');
const bonsai = model('bonsai', 'unstated');
const qwen = model('qwen', 'many');
const gemma = model('gemma', 'many');

test('the note for a weak model shows for other languages than English, and never for a model with many', () => {
  assert.equal(getWeakLanguageNote({ model: inkling, language: 'it' }).key, 'modelBestInEnglish');
  assert.equal(getWeakLanguageNote({ model: bonsai, language: 'it' }).key, 'modelMayVary');
  assert.equal(getWeakLanguageNote({ model: qwen, language: 'it', usableModels: [gemma] }), null);
  assert.equal(getWeakLanguageNote({ model: inkling, language: 'en', usableModels: [qwen] }), null);
  assert.equal(getWeakLanguageNote({ model: null, language: 'it' }), null);
});

test('the button offers an installed model with many languages for this summary', () => {
  const note = getWeakLanguageNote({ model: inkling, language: 'it', usableModels: [inkling, bonsai, qwen] });
  assert.equal(note.key, 'modelBestInEnglishBetter');
  assert.deepEqual(note.values, { model: 'INKLING', language: 'Italian', betterModel: 'QWEN' });
  assert.equal(note.betterModelId, 'qwen');
  assert.equal(note.action.key, 'useBetterModel');
  assert.equal(getWeakLanguageNote({ model: bonsai, language: 'it', usableModels: [qwen] }).key, 'modelMayVaryBetter');
});

test('without a better installed model the note only links to the models', () => {
  const chatOnly = model('chat-only', 'many', { languagePolicy: { languages: [] } });
  for (const usableModels of [undefined, [], [inkling, bonsai], [chatOnly]]) {
    const note = getWeakLanguageNote({ model: inkling, language: 'it', usableModels });
    assert.deepEqual([note.key, note.betterModelId, note.action.key], ['modelBestInEnglish', null, 'showModels']);
  }
});

test('the default model is offered first, and a retired one last', () => {
  const retired = model('old', 'many', { retired: true });
  const offer = (usableModels, defaultModelId) => getWeakLanguageNote({ model: inkling, language: 'it', usableModels, defaultModelId }).betterModelId;
  assert.equal(offer([retired, qwen, gemma], 'gemma'), 'gemma');
  assert.equal(offer([retired, qwen, gemma], 'inkling'), 'qwen');
  assert.equal(offer([retired]), 'old');
});

test('a summary that may be partly in another language has a note', () => {
  const note = getUnsureSummaryNote(withSummary({ language: 'en', languageCheck: 'unsure' }));
  assert.deepEqual([note.key, note.values], ['unsureLanguage', { language: 'English' }]);
  assert.equal(getUnsureSummaryNote(withSummary({ language: 'en', languageCheck: 'passed' })), null);
  assert.equal(getUnsureSummaryNote(withSummary({ language: 'en', languageSource: 'userConfirmed' })), null);
  assert.equal(getUnsureSummaryNote(null), null);
});
