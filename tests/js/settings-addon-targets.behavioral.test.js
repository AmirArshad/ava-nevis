'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const CARD = 'summary-addon-card';
/** The heading of the card, which has the focus when no button of the card takes it. */
const HEADING = 'summary-heading';
const SECTION = 'ai-addons-settings';
const SPEAKER_CARD = 'diarization-addon-card';
const READY = { modelId: 'a', modelName: 'Alpha', installed: true, setupComplete: true, status: 'ready', installedBytes: 1, fit: { status: 'fits' }, languagePolicy: { languages: ['en'], names: { en: 'English' } } };
const BROKEN = { ...READY, setupComplete: false, status: 'error', error: 'Broken.' };
const NEW = { modelId: 'b', modelName: 'Beta', installed: false, setupComplete: false, status: 'notConfigured', fit: { status: 'fits' } };
const FAILED = { ...NEW, modelId: 'c', status: 'error', error: 'Download failed.' };

/** A page whose Settings are still loading. `finish` ends that, after the change it is given. */
function open({ missing, models } = {}) {
  const loaded = loadRendererPage({ missing: ['summary-model-attention', ...(missing || [])] });
  const { page, document, byId, set } = loaded;
  const panes = ['record', 'history', 'chat', 'settings'].map((name) => byId(`${name}-tab`));
  document.querySelectorAll = (selector) => (selector === '.tab-pane' ? panes : []);
  byId('chat-tab').classList.add('active');
  const scrolls = [];
  for (const id of [CARD, SECTION, SPEAKER_CARD]) {
    const element = byId(id);
    if (element) element.scrollIntoView = (options) => { scrolls.push([id, options.block, options.behavior]); };
  }
  // As in index.html: the set-up buttons are off until the status is known.
  const setup = byId('setup-summary-btn');
  setup.disabled = true;
  byId('setup-diarization-btn').disabled = true;
  const actions = document.createElement('div');
  actions.append(setup);
  const heading = document.createElement('h4');
  heading.id = HEADING;
  byId(CARD)?.append(heading, byId('summary-model-library'), actions);
  const draw = (list) => {
    const summaryLibrary = { defaultModelId: 'a', models: list };
    set({ aiAddonStatusSnapshot: { features: {}, summaryLibrary } });
    page.renderSummaryModelLibrary(summaryLibrary);
  };
  let end;
  const promise = new Promise((resolve, reject) => { end = { resolve, reject }; });
  page.initSettingsTab = () => { page.initSettingsTab.promise = promise; return promise; };
  page.refreshStorageUsage = async () => {};
  if (models) draw(models);
  const finish = async (change = () => {}, how = 'resolve') => {
    change();
    end[how](how === 'reject' ? new Error('no status') : undefined);
    await settle();
  };
  const button = (label) => byId(CARD).querySelectorAll('button').find((item) => item.textContent === label);
  return { ...loaded, scrolls, draw, finish, button, setup, card: byId(CARD), heading: () => byId(CARD).querySelector(`#${HEADING}`), focused: () => document.activeElement };
}

// The first opening jumps, because the cards above are drawn during a smooth scroll.
const onCard = [[CARD, 'start', 'auto']];

test('every Summaries & Chat button lands on its card, also after Settings has loaded', async () => {
  const click = (id, wire) => (view) => { view.page[wire](); view.byId(id).fire('click'); };
  const routes = {
    'the set-up button in Chat': click('chat-open-ai-settings-btn', 'setupChatWorkspace'),
    'the banner on Record': click('ai-addon-cta', 'setupHomeAiAddonCTA'),
    'the models button in Chat': ({ page, byId }) => { page.renderChatModelChoice(); byId('chat-manage-models').onclick({ type: 'click' }); },
    'a summary in the downloads list': ({ page }) => page.navigateToDownloadSettings('summary', 'summary'),
    'the button in an empty summary': ({ page, byId, set }) => {
      set({ currentMeetingId: '7' });
      byId('meeting-summary').classList.add('is-empty');
      page.offerSummarySetupInSettings('7', 'Set up a model first.');
      byId('meeting-summary').querySelector('button').fire('click');
    },
    'the models button in the summary window': ({ page, byId }) => {
      byId('generate-summary-btn').focus();
      byId('summary-language-modal').classList.add('hidden');
      page.Option = function Option(text, value) { return Object.assign(page.document.createElement('option'), { textContent: text, value }); };
      for (const id of ['summary-model-select', 'summary-recording-tag']) byId(id).add = (option) => byId(id).append(option);
      void page.prepareRecordingSummary({ id: '7', language: 'en', transcript: '' }, READY.languagePolicy, 'hash', { defaultModelId: 'a', models: [READY] });
      assert.equal(byId('summary-language-modal').classList.contains('hidden'), false);
      byId('summary-manage-models').fire('click');
      assert.equal(byId('summary-language-modal').classList.contains('hidden'), true);
    },
  };
  for (const [name, press] of Object.entries(routes)) {
    const view = open({ models: [READY] });
    press(view);
    assert.equal(view.byId('settings-tab').classList.contains('active'), true, name);
    assert.deepEqual([view.scrolls, view.focused().id], [onCard, HEADING], name);
    await view.finish(() => view.draw([READY]));
    assert.deepEqual([view.scrolls, view.focused().id], [onCard, HEADING], `${name}, loaded`);
  }
});

test('Speaker Identification and CUDA buttons keep their place', () => {
  const speaker = open();
  speaker.page.navigateToDownloadSettings('diarization', 'diarization');
  assert.deepEqual([speaker.scrolls.at(-1)[0], speaker.focused().id], [SPEAKER_CARD, SPEAKER_CARD]);

  // The CUDA 12 upgrade is the first card of the section.
  const migration = open();
  migration.page.navigateToDownloadSettings('ai-addons', 'cuda-migration');
  assert.deepEqual(migration.scrolls, [[SECTION, 'start', 'auto']]);
  const wizard = open();
  wizard.page.setupOnboardingWizardControls();
  wizard.byId('onboarding-cuda-open-settings-btn').fire('click');
  assert.deepEqual(wizard.scrolls, [[SECTION, 'start', 'auto']]);
});

test('the focus goes to the one button that repairs the add-on, and otherwise to the heading of the card', async () => {
  const progress = { active: true, modelId: 'b', percent: 5, message: 'Downloading…' };
  for (const [name, models, expected, downloading] of [
    ['not installed: the user has to choose a model', [NEW], null],
    ['ready', [READY, NEW], null],
    ['ready, and another model failed', [READY, FAILED], null],
    ['downloading', [NEW, FAILED], null, progress],
    ['broken', [NEW, BROKEN], 'Repair'],
    ['an old runtime', [{ ...READY, runtimeOutdated: true }, NEW], 'Repair'],
    ['an old runtime that cannot be repaired here', [{ ...BROKEN, runtimeOutdated: true, repairAvailable: false }, NEW], null],
    ['a failed download', [NEW, FAILED], 'Retry download'],
    ['no model fits this computer', [{ ...NEW, fit: { status: 'unavailable', blocked: true } }], null],
  ]) {
    const view = open();
    if (downloading) Object.assign(view.run('aiAddonDownloadState').summary, downloading);
    view.page.openSettingsAtSummaryAddon();
    assert.deepEqual([view.focused().id, view.focused().focusOptions?.preventScroll], [HEADING, true], `${name}, before the status`);
    await view.finish(() => view.draw(models));
    assert.equal(view.focused(), expected ? view.button(expected) : view.heading(), name);
    assert.equal(view.focused().focusOptions.preventScroll, true, name);
    assert.deepEqual(view.scrolls, onCard, name);
  }
});

test('without a model library the set-up button gets the focus when it can be used', () => {
  for (const [state, expected] of [[{ disabled: false }, 'setup-summary-btn'], [{ disabled: true }, HEADING], [{ disabled: false, hidden: true }, HEADING]]) {
    const view = open();
    Object.assign(view.setup, state);
    view.page.openSettingsAtSummaryAddon();
    assert.equal(view.focused().id, expected);
    assert.equal(view.heading().getAttribute('tabindex'), expected === HEADING ? '-1' : null);
  }
});

test('the second focus leaves a user alone who has moved on', async () => {
  const start = () => { const view = open(); view.page.openSettingsAtSummaryAddon(); return view; };
  const moved = start();
  moved.byId('storage-refresh-btn').focus();
  await moved.finish(() => moved.draw([BROKEN]));
  assert.equal(moved.focused().id, 'storage-refresh-btn');

  const left = start();
  left.page.activateTab('history');
  left.document.activeElement = left.document.body;
  await left.finish(() => left.draw([BROKEN]));
  assert.equal(left.focused(), left.document.body);

  // The button that had the focus was drawn again, so the page has none.
  const redrawn = open({ models: [BROKEN] });
  redrawn.page.openSettingsAtSummaryAddon();
  const first = redrawn.focused();
  assert.equal(first.textContent, 'Repair');
  await redrawn.finish(() => { redrawn.draw([BROKEN]); redrawn.document.activeElement = redrawn.document.body; });
  assert.notEqual(redrawn.focused(), first);
  assert.equal(redrawn.focused(), redrawn.button('Repair'));

  const again = start();
  await again.finish();
  again.page.activateTab('history');
  again.page.openSettingsAtSummaryAddon();
  await settle();
  assert.deepEqual(again.scrolls, [...onCard, [CARD, 'start', 'smooth']]);

  const failed = start();
  await failed.finish(undefined, 'reject');
  assert.equal(failed.focused().id, HEADING);
});

test('a card that is not shown falls back to the section', () => {
  const hidden = open();
  hidden.card.hidden = true;
  const gone = open({ missing: [CARD] });
  for (const view of [hidden, gone]) {
    view.page.openSettingsAtSummaryAddon();
    assert.deepEqual([view.scrolls, view.focused().id], [[[SECTION, 'start', 'auto']], SECTION]);
  }
  assert.doesNotThrow(() => open({ missing: [CARD, SECTION] }).page.openSettingsAtSummaryAddon());
});
