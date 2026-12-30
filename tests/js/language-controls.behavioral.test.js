'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain } = require('./renderer-page-helpers');
const { getSummaryLanguagePolicy } = require('../../src/summary-language-policy');

/** The languages as the first set-up stores them. */
function pickLanguages(page, codes) {
  page.saveLanguageChange(page.languageChoiceHelpers.setChosenLanguages(page.getLanguagePreferences(), codes, page.getLanguageContext()));
}

test('a change of the languages keeps the usual one, and puts them before the other options', () => {
  const loaded = loadRendererPage();
  const { page, set, byId } = loaded;
  set({ transcriptionEnginePreferences: page.transcriptionEngineHelpers.normalizeTranscriptionEnginePreferences({}) });
  page.renderTranscriptionEngineSettings = () => {};
  page.setupLanguageSettings();
  pickLanguages(page, ['fa']);
  assert.deepEqual([page.loadSettings().usualLanguage, page.loadSettings().transcriptionLanguage, byId('settings-default-language').value], ['fa', 'fa', 'fa']);
  pickLanguages(page, ['fa', 'it']);
  assert.deepEqual([page.loadSettings().usualLanguage, page.loadSettings().transcriptionLanguage], ['fa', 'fa'], 'the usual one stays');
  assert.deepEqual(plain(page.loadSettings().recordingLanguages), ['it', 'fa']);
  const groups = byId('settings-summary-language').children;
  assert.equal(groups[0].value, 'recording');
  assert.equal(groups[1].label, 'Your languages');
  assert.deepEqual(groups[1].children.map(item => item.value), ['it', 'fa']);
  assert.equal(byId('settings-default-language').children[0].children[0].textContent, 'Italian');
});

test('Prepare summary offers a different model for one summary, leaving settings alone', async () => {
  const { page, byId } = loadRendererPage();
  page.Option = function Option(text, value) {
    return Object.assign(page.document.createElement('option'), { textContent: text, value });
  };
  byId('summary-model-select').add = option => byId('summary-model-select').append(option);
  const policy = getSummaryLanguagePolicy('gemma-4-12b', 'win32', 'x64');
  const model = (modelId, languageSupport) => ({
    modelId, modelName: modelId, languageSupport, languagePolicy: policy, installed: true, setupComplete: true, status: 'ready',
  });
  const library = { defaultModelId: 'Small', models: [model('Small', 'english'), model('Large', 'many')] };
  const meeting = { id: '7', textLanguage: 'it', transcript: 'Buon giorno.' };
  const pending = page.prepareRecordingSummary(meeting, policy, 'hash', library);
  const button = byId('summary-model-advice-action');
  assert.equal(button.textContent, 'Use Large');
  button.onclick();
  assert.equal(byId('summary-model-select').value, 'Large');
  assert.match(byId('summary-model-note').textContent, /Uses Large for this summary only/);
  assert.equal(byId('summary-language-advice').hidden, true);
  byId('summary-language-form').fire('submit');
  assert.deepEqual(plain(await pending), { summaryLanguage: 'it', summaryLanguageSource: 'recording', modelId: 'Large', template: 'other' });
  assert.equal(library.defaultModelId, 'Small');
  assert.deepEqual(plain(page.loadSettings()), {});
  library.models.pop();
  const next = page.prepareRecordingSummary(meeting, policy, 'hash', library);
  assert.equal(button.textContent, 'Browse models');
  assert.equal(byId('summary-language-confirm').disabled, false);
  byId('summary-language-cancel').fire('click');
  assert.equal(await next, null);
});

test('the summary language is saved from Settings, and a removed language is gone', () => {
  const loaded = loadRendererPage();
  const { page, set, byId } = loaded;
  set({ transcriptionEnginePreferences: page.transcriptionEngineHelpers.normalizeTranscriptionEnginePreferences({}) });
  page.renderTranscriptionEngineSettings = () => {};
  page.setupLanguageSettings();
  const inSettings = byId('settings-summary-language');
  inSettings.value = 'fa';
  inSettings.onchange({ target: inSettings });
  assert.equal(page.loadSettings().summaryLanguage, 'fa');

  pickLanguages(page, ['it', 'fa']);
  pickLanguages(page, ['fa']);
  assert.deepEqual(plain(page.loadSettings().recordingLanguages), ['fa']);
});

test('typing Farsi selects Persian without changing the visible names or order', () => {
  const { page, byId } = loadRendererPage({ globals: { Event: class {} } });
  const select = byId('settings-summary-language');
  let changes = 0;
  select.dispatchEvent = () => { changes++; };
  page.fillSummaryLanguages(select, {}, null, null, 'recording');
  for (const [i, key] of [...'Farsi'].entries()) select.fire('keydown', { key, timeStamp: 100 + i * 100 });
  assert.equal(select.value, 'fa');
  assert.ok(changes);
  assert.equal(select.querySelector('option[value="fa"]').textContent, 'Persian');
});

test('with no language left Record starts with Auto-detect again', () => {
  const loaded = loadRendererPage();
  const { page, set } = loaded;
  set({ transcriptionEnginePreferences: page.transcriptionEngineHelpers.normalizeTranscriptionEnginePreferences({}) });
  page.renderTranscriptionEngineSettings = () => {};
  pickLanguages(page, ['it']);
  assert.equal(page.loadSettings().usualLanguage, 'it');
  pickLanguages(page, []);
  assert.deepEqual([page.loadSettings().usualLanguage, page.loadSettings().transcriptionLanguage], [undefined, 'auto']);
});

test('the set-up shows the facts of the chosen summary model, its fit and its language note', () => {
  const { page, byId } = loadRendererPage();
  page.Option = function Option(text, value) {
    return Object.assign(page.document.createElement('option'), { textContent: text, value });
  };
  const model = (modelId, languageSupport) => ({ modelId, modelName: modelId, languageSupport, languagePolicy: { languages: ['en', 'it'] }, fit: { status: 'fits' }, storageFit: {} });
  page.saveSettings({ recordingLanguages: ['it'] });
  const library = { defaultModelId: null, models: [model('Small', 'english'), model('Large', 'many')] };
  page.summaryLibrary = () => library;
  const options = [
    { modelId: 'Small', modelName: 'Small', tierLabel: 'Compact', fitStatus: 'fits', fitLabel: 'Fits', disabled: false },
    { modelId: 'Large', modelName: 'Large', tierLabel: 'Balanced', fitStatus: 'tight', fitLabel: 'Tight fit', disabled: false },
    { modelId: 'Huge', modelName: 'Huge', disabled: true, memoryBlocked: true, disabledReason: 'Too big.' },
    { modelId: 'Wide', modelName: 'Wide', disabled: true, storageBlocked: true, disabledReason: 'Disk full.' },
  ];
  const field = page.document.createElement('div');
  field.append(byId('onboarding-summary-model-picker'));
  const show = (selectedModelId) => page.renderSetupModelChoice({
    modelOptions: options, selectedModelId, showModelPicker: true, showSetupButton: true, downloadNote: '5 GB download', isBusy: false,
  });
  const facts = () => byId('onboarding-summary-model-facts').textContent;
  show('Small');
  assert.equal(facts(), 'Compact · Best in English · 5 GB download');
  assert.notEqual(byId('onboarding-model-language-note').textContent, '');
  assert.deepEqual(byId('onboarding-summary-model-picker').children.map((item) => [item.textContent, item.disabled]), [
    ['Small', false], ['Large', false], ['Huge · Needs more memory', true], ['Wide · Not enough free disk space', true],
  ]);
  options[0] = { ...options[0], needsRepair: true };
  show('Small');
  assert.equal(byId('onboarding-summary-model-picker').children[0].textContent, 'Small · Needs repair');
  show('Large');
  assert.equal(facts(), 'Balanced · Many languages · Tight fit · 5 GB download');
  assert.equal(byId('onboarding-model-language-note').textContent, '');
});

test('the set-up offers no model menu and says nothing about a model when none can be chosen', () => {
  const { page, byId } = loadRendererPage();
  page.Option = function Option(text, value) {
    return Object.assign(page.document.createElement('option'), { textContent: text, value });
  };
  page.saveSettings({ recordingLanguages: ['it'] });
  const library = { defaultModelId: null, models: ['Old', 'Big'].map((modelId) => ({ modelId, languageSupport: 'english', languagePolicy: { languages: ['en'] }, fit: {} })) };
  page.summaryLibrary = () => library;
  const field = page.document.createElement('div');
  const select = byId('onboarding-summary-model-picker');
  field.append(select);
  const show = (view, ready = false) => {
    page.renderSetupModelChoice({
      modelOptions: [
        { modelId: 'Big', modelName: 'Big', tierLabel: 'Balanced', recommended: true, ready: false },
        { modelId: 'Old', modelName: 'Old', tierLabel: 'Compact', ready },
      ],
      selectedModelId: 'Big', showModelPicker: false, showSetupButton: false, isBusy: false, ...view,
    });
    return [
      field.hidden,
      byId('onboarding-summary-model-facts').textContent,
      byId('onboarding-summary-recommended').hidden,
      byId('onboarding-model-language-note').textContent !== '',
    ];
  };
  assert.deepEqual(show({}), [true, '', true, false]);
  assert.deepEqual(show({ selectedModelId: null }), [true, '', true, false]);
  assert.equal(byId('onboarding-summary-language').value, 'recording', 'the language is still offered');
  // The set-up was opened again during the download of Old, and Big is selected.
  for (const showModelPicker of [true, false]) {
    const running = { isBusy: true, showModelPicker };
    assert.deepEqual(show({ ...running, downloadingModelId: 'Old' }).slice(0, 3), [false, 'Compact · Best in English', true]);
    assert.deepEqual([select.value, select.disabled], ['Old', true], 'a running download shows its own model');
    assert.deepEqual(show({ ...running, downloadingModelId: 'Big' }).slice(0, 3), [false, 'Balanced · Best in English', false]);
    assert.deepEqual(show({ ...running, downloadingModelId: null }), [true, '', true, false], 'an unknown one names no other');
  }
  assert.deepEqual(show({}, true).slice(0, 3), [false, 'Compact · Best in English · Ready for Summaries & Chat', true]);
  assert.equal(select.value, 'Old', 'only the ready model is named');
});

test('a finished summary whose language is not sure says so above the text, and other summaries do not', () => {
  const { page, byId } = loadRendererPage();
  page.renderMarkdownInto = (element, markdown) => { element.textContent = markdown; };
  const notes = (summary) => {
    page.renderSummaryMarkdown('The plan.', { meeting: { id: '7', summary: 'The plan.', ai: { summary } } });
    return byId('meeting-summary').querySelectorAll('.language-advice');
  };
  const [note, ...others] = notes({ language: 'en', languageCheck: 'unsure' });
  assert.equal(others.length, 0);
  assert.equal(note.textContent, 'Parts of this summary may not be in English. Try again or use another model.');
  assert.equal(note.getAttribute('role'), 'status');
  assert.equal(byId('meeting-summary').children[0], note);
  assert.equal(notes({ language: 'en', languageCheck: 'passed' }).length, 0);
});

test('the button of the Summary tab says Regenerate summary once there is a summary, also after a run', () => {
  const { page, byId, set } = loadRendererPage();
  page.renderMarkdownInto = (element, markdown) => { element.textContent = markdown; };
  const button = byId('regenerate-summary-btn');
  page.renderSummaryMarkdown('');
  assert.equal(button.textContent, 'Generate summary');
  set({ currentMeetingId: '7', summaryGenerationMeetingId: '7' });
  page.updateSummaryGenerationButtons();
  const running = button.textContent;
  assert.doesNotMatch(running, /summary$/);
  page.renderSummaryMarkdown('The plan.', { meeting: { id: '7', summary: 'The plan.' } });
  assert.equal(button.textContent, running, 'a run keeps its own text');
  set({ summaryGenerationMeetingId: null });
  page.updateSummaryGenerationButtons();
  assert.equal(button.textContent, 'Regenerate summary');
  page.renderSummaryMarkdown('');
  assert.equal(button.textContent, 'Generate summary');
});

test('a speaker sample has no quotation marks and follows the direction of its own text', () => {
  const { page } = loadRendererPage();
  const { row } = page.buildSpeakerRow('summary-speaker', { speaker: 'Speaker 1', excerpt: 'امروز تصمیم می‌گیریم', startSec: 0 }, {}, null, null);
  const sample = row.querySelector('.speaker-excerpt');
  assert.deepEqual([sample.textContent, sample.getAttribute('dir')], ['امروز تصمیم می‌گیریم', 'auto']);
});

test('the set-up gives the reason of the card for your languages', () => {
  const { page, byId } = loadRendererPage();
  page.Option = function Option(text, value) {
    return Object.assign(page.document.createElement('option'), { textContent: text, value });
  };
  const model = { modelId: 'G', modelName: 'G', description: 'General.', languageNotes: [{ language: 'fa', text: 'Good for Persian.', details: 'Tested with a smaller model.', source: 'A test.' }] };
  page.summaryLibrary = () => ({ defaultModelId: null, models: [model] });
  const field = page.document.createElement('div');
  field.append(byId('onboarding-summary-model-picker'));
  const note = () => {
    page.renderSetupModelChoice({ modelOptions: [{ modelId: 'G', modelName: 'G', disabled: false }], selectedModelId: 'G', showModelPicker: true, showSetupButton: true, isBusy: false });
    return byId('onboarding-model-language-note').textContent;
  };
  page.saveSettings({ recordingLanguages: ['fa'] });
  assert.equal(note(), 'Good for Persian. Tested with a smaller model.');
  page.saveSettings({ recordingLanguages: ['en'] });
  assert.equal(note(), 'General.');
});
