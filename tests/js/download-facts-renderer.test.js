'use strict';

/** The block of download facts on the page: made once, updated in place, tied to its button. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');
const { facts, factsOf } = require('./download-facts-fixtures');

function setUp({ electronAPI = {} } = {}) {
  const loaded = loadRendererPage({ electronAPI });
  const { document, page } = loaded;
  const container = document.createElement('div');
  const button = document.createElement('button');
  container.append(button);
  const sync = (options = {}) => page.syncDownloadFacts(container, {
    key: 'example', name: 'Example model', facts: facts(), button, before: button, ...options,
  });
  const texts = (selector) => container.querySelectorAll(selector).map((node) => node.textContent);
  return { ...loaded, container, button, sync, texts };
}

test('one block with the total, the parts and the sources stands before the button', () => {
  const { container, button, sync, texts } = setUp();
  const block = sync();
  assert.deepEqual([container.children.length, container.children[0] === block, container.children[1] === button], [2, true, true]);
  assert.deepEqual([block.className, block.getAttribute('role'), block.getAttribute('aria-label')],
    ['download-facts', 'group', 'Example model download']);
  assert.deepEqual(texts('.download-facts-total'), ['Download 1.02 GB (1,016,823,812 bytes)']);
  assert.deepEqual(texts('.download-facts-exact'), ['(1,016,823,812 bytes)']);
  assert.deepEqual(texts('.download-facts-breakdown'), ['Model 1.01 GB · Runtime 10 MB']);
  assert.deepEqual(texts('.download-facts-source'), ['Model · huggingface.co · Apache 2.0', 'Runtime · github.com · MIT']);
  assert.equal(block.querySelector('[aria-live]'), null);
  assert.equal(block.querySelector('[role="status"]'), null);
});

test('a model with rules of its own links them in the block, before the button, and others have no link', () => {
  const { sync } = setUp();
  assert.equal(sync().querySelector('a'), null);
  const link = sync({ facts: facts({ rulesUrl: 'https://example.com/rules' }) }).querySelector('a');
  assert.deepEqual([link.textContent, link.href, link.target, link.rel],
    ['Usage rules for Example model', 'https://example.com/rules', '_blank', 'noopener noreferrer']);
});

test('the button is described by the total and the source lines, and no more once the block goes', () => {
  const { container, button, sync } = setUp();
  const block = sync();
  const described = button.getAttribute('aria-describedby').split(' ');
  const ids = [block.querySelector('.download-facts-total'), ...block.querySelectorAll('.download-facts-source')].map((node) => node.id);
  assert.deepEqual(described, ids);
  assert.equal(new Set(ids).size, 3);
  assert.equal(sync({ offered: false }), null);
  assert.deepEqual([container.children.length, button.getAttribute('aria-describedby')], [1, null]);
});

test('the disclosure is closed at first and is named with the model, as is the notices button', () => {
  const { sync } = setUp({ electronAPI: { openLegalNotices: async () => ({ success: true }) } });
  const details = sync().querySelector('details');
  assert.equal(details.open || false, false);
  const summary = details.querySelector('summary');
  assert.equal(summary.textContent, 'Download details');
  assert.equal(summary.getAttribute('aria-label'), 'Download details, Example model');
  const notices = details.querySelector('button');
  assert.deepEqual([notices.textContent, notices.getAttribute('aria-label'), notices.type],
    ['Open third-party notices', 'Open third-party notices, Example model', 'button']);
  assert.deepEqual(details.querySelectorAll('.download-facts-part').map((node) => node.textContent),
    ['Model: 1,006,809,760 bytes, 1 file', 'Runtime: 10,014,052 bytes, 1 file']);
  assert.deepEqual(details.querySelectorAll('code').map((node) => node.textContent),
    ['a'.repeat(40), 'b'.repeat(40), 'v0.8.61']);
});

test('a refresh with the same facts rebuilds nothing, and a change keeps the disclosure open and the focus', () => {
  const { document, container, sync } = setUp();
  const block = sync();
  const total = block.querySelector('.download-facts-total');
  const details = block.querySelector('details');
  details.open = true;
  details.fire('toggle');
  block.querySelector('summary').focus();
  assert.equal(sync(), block);
  assert.equal(block.querySelector('.download-facts-total'), total);
  assert.equal(block.querySelector('details'), details);

  assert.equal(sync({ facts: factsOf(2000000000) }), block);
  assert.equal(container.children.length, 2);
  assert.equal(block.querySelector('.download-facts-total').textContent, 'Download 2 GB (2,000,000,000 bytes)');
  assert.equal(block.querySelector('details').open, true);
  assert.equal(document.activeElement, block.querySelector('summary'));
});

test('a block made again for the same download starts as it was left', () => {
  const { document, page, sync } = setUp();
  const details = sync().querySelector('details');
  details.open = true;
  details.fire('toggle');
  const other = document.createElement('div');
  const again = page.syncDownloadFacts(other, { key: 'example', name: 'Example model', facts: facts() });
  assert.equal(again.querySelector('details').open, true);
  const elsewhere = page.syncDownloadFacts(other, { key: 'another', name: 'Another', facts: facts() });
  assert.equal(elsewhere.querySelector('details').open || false, false);
  assert.equal(other.children.length, 2);
});

test('without facts the block says the size is unavailable, and leaves the button usable', () => {
  const { button, sync, texts } = setUp();
  const block = sync({ facts: null });
  assert.deepEqual(texts('.download-facts-total'), ['Download size unavailable']);
  assert.equal(block.querySelector('details'), null);
  assert.equal(button.disabled, false);
});

test('a library row can do without the disclosure and take the detail lines into its own', () => {
  const { document, page, sync } = setUp({ electronAPI: { openLegalNotices: async () => ({ success: true }) } });
  assert.equal(sync({ disclosure: false }).querySelector('details'), null);
  const body = document.createElement('div');
  body.append(...page.buildDownloadDetailNodes(facts(), { name: 'Example model' }));
  assert.equal(body.querySelectorAll('.download-facts-part').length, 2);
  assert.equal(body.querySelector('button').textContent, 'Open third-party notices');
  assert.deepEqual(plain(page.buildDownloadDetailNodes(null, { name: 'Example model' }).length), 0);
});

test('the notices button opens the notices and reports a failure as Settings does', async () => {
  const table = [
    [async () => ({ success: true }), []],
    [async () => ({ success: false, error: 'missing' }), ['Could not open third-party notices: missing']],
    [async () => { throw new Error('refused'); }, ['Could not open third-party notices: refused']],
  ];
  for (const [openLegalNotices, expected] of table) {
    const { page, sync } = setUp({ electronAPI: { openLegalNotices } });
    const logged = [];
    page.addLog = (message) => logged.push(message);
    sync().querySelector('button').fire('click');
    await settle();
    assert.deepEqual(logged, expected);
  }
});

test('a build without the notices channel offers no button', () => {
  const { sync } = setUp();
  assert.equal(sync().querySelector('button'), null);
});

/** The Parakeet card of Settings drawn from `status`, as a refresh draws it. */
function drawParakeet(status) {
  const loaded = loadRendererPage();
  const { document, page } = loaded;
  const card = document.createElement('div');
  const sentence = document.getElementById('parakeet-download-size');
  const setup = document.getElementById('parakeet-setup-btn');
  const repair = document.getElementById('parakeet-repair-btn');
  card.append(sentence, setup, repair);
  const draw = (next) => {
    loaded.set({ parakeetEngineStatus: next });
    page.renderTranscriptionEngineSettings();
  };
  draw(status);
  return { ...loaded, card, sentence, setup, repair, draw };
}

const blocks = (card) => card.children.filter((child) => child.dataset.downloadFacts === 'parakeet');

test('Settings shows one Parakeet block in place of the size sentence, and follows the device choice', () => {
  const { card, sentence, setup, draw } = drawParakeet({
    status: 'not-installed', device: 'cpu', downloadBytes: 671000000, downloadFacts: factsOf(671000000),
  });
  assert.equal(blocks(card).length, 1);
  const [block] = blocks(card);
  assert.equal(card.children[0], block);
  assert.equal(sentence.hidden, true);
  assert.equal(sentence.textContent, '');
  assert.equal(block.getAttribute('aria-label'), 'Parakeet v3 download');
  assert.equal(block.querySelector('.download-facts-total').textContent, 'Download 671 MB (671,000,000 bytes)');
  assert.match(setup.getAttribute('aria-describedby'), /^download-facts-parakeet-total /);

  draw({ status: 'not-installed', device: 'cuda', downloadBytes: 2550000000, downloadFacts: factsOf(2550000000) });
  assert.equal(blocks(card).length, 1);
  assert.equal(blocks(card)[0].querySelector('.download-facts-total').textContent, 'Download 2.55 GB (2,550,000,000 bytes)');
});

test('the Parakeet block describes the Repair button, and goes once nothing is to be downloaded', () => {
  const { card, setup, repair, draw } = drawParakeet({ status: 'repair-required', downloadFacts: factsOf(4000000, { upperBound: true }) });
  assert.equal(blocks(card)[0].querySelector('.download-facts-total').textContent, 'Download up to 4 MB (4,000,000 bytes)');
  assert.match(repair.getAttribute('aria-describedby'), /^download-facts-parakeet-total /);
  assert.equal(setup.getAttribute('aria-describedby'), null);

  draw({ status: 'ready', downloadFacts: null });
  assert.equal(blocks(card).length, 0);
  assert.equal(repair.getAttribute('aria-describedby'), null);
});

test('a Parakeet model that can be set up without facts says the size is unavailable', () => {
  const { card } = drawParakeet({ status: 'not-installed', downloadBytes: 671000000 });
  assert.equal(blocks(card)[0].querySelector('.download-facts-total').textContent, 'Download size unavailable');
});

/** The Speaker Identification card of Settings drawn for `feature`. */
function drawDiarization(feature) {
  const loaded = loadRendererPage();
  const { document, page, run } = loaded;
  const card = document.createElement('div');
  const footprint = document.getElementById('diarization-footprint');
  const button = document.getElementById('setup-diarization-btn');
  card.append(footprint, button);
  const draw = (next, { active = false } = {}) => {
    run(`aiAddonDownloadState.diarization.active = ${active}`);
    page.updateDiarizationFootprint(next);
  };
  draw(feature);
  const blocksOf = () => card.children.filter((child) => child.dataset.downloadFacts === 'diarization');
  const rows = () => footprint.querySelectorAll('.footprint-label').map((node) => node.textContent);
  return { card, footprint, button, draw, blocksOf, rows };
}

test('Speaker Identification has one block in place of the Download row, outside the live footprint', () => {
  const offering = { status: 'notConfigured', storage: { estimatedDownloadBytes: 31855000, downloadFacts: factsOf(31855000) } };
  const { card, footprint, button, draw, blocksOf, rows } = drawDiarization(offering);
  draw(offering);
  assert.equal(blocksOf().length, 1);
  assert.equal(card.children[0], blocksOf()[0]);
  assert.equal(footprint.querySelector('.download-facts'), null);
  assert.equal(blocksOf()[0].querySelector('.download-facts-total').textContent, 'Download 31.9 MB (31,855,000 bytes)');
  assert.match(button.getAttribute('aria-describedby'), /^download-facts-diarization-total /);
  assert.deepEqual(rows(), ['Installed', 'Hardware', 'Saved data']);
  draw({ ...offering, storage: { ...offering.storage, estimatedInstalledBytes: 31855000 } });
  assert.deepEqual(rows(), ['Estimated installed size', 'Hardware', 'Saved data'], 'an estimate does not read as an installation');
  draw({ ...offering, storage: { ...offering.storage, estimatedInstalledBytes: 31855000, installedBytes: 31855000 } });
  assert.deepEqual(rows(), ['Installed', 'Hardware', 'Saved data']);

  draw(offering, { active: true });
  assert.equal(blocksOf().length, 0);
  assert.equal(button.getAttribute('aria-describedby'), null);
});

test('Speaker Identification offers no block once nothing can be downloaded, and says when a size is unknown', () => {
  const none = [
    { status: 'ready', storage: { downloadFacts: null } },
    { status: 'unsupported', availability: { supported: false } },
    { status: 'notConfigured', cliPresent: false, storage: {} },
    { status: 'downloading', storage: { downloadFacts: factsOf(31855000) } },
  ];
  for (const feature of none) assert.equal(drawDiarization(feature).blocksOf().length, 0, feature.status);
  const unknown = drawDiarization({ status: 'error', storage: { estimatedDownloadBytes: 31855000 } });
  assert.equal(unknown.blocksOf()[0].querySelector('.download-facts-total').textContent, 'Download size unavailable');
});

const IDLE = { visible: false, percent: null, indeterminate: false, text: '' };

/** The page with the named wizard elements together in one box, as the markup has them. */
function openWizard(...ids) {
  const loaded = loadRendererPage({ globals: { Option: function Option(text, value) { return { textContent: text, value }; } } });
  loaded.page.renderOnboardingWizard = () => {};
  const box = loaded.document.createElement('div');
  box.append(...ids.map((id) => loaded.byId(`onboarding-${id}`)));
  const blocksOf = (key) => box.children.filter((child) => child.dataset.downloadFacts === key);
  const totalOf = (key) => blocksOf(key).map((block) => block.querySelector('.download-facts-total').textContent);
  return { ...loaded, box, blocksOf, totalOf };
}

test('the wizard keeps one block under the Parakeet choice and under the Qwen3-ASR choice', () => {
  const { page, box, byId, blocksOf, totalOf } = openWizard('parakeet-download-summary', 'parakeet-setup-btn', 'qwen-download-summary', 'qwen-setup-btn');
  const draw = (parakeet, qwen) => {
    page.renderOnboardingParakeetDrawer({ canSetup: true, variants: [], progress: IDLE, ...parakeet });
    page.renderOnboardingQwenDrawer({ canSetup: true, variants: [], progress: IDLE, ...qwen });
  };
  draw({ downloadFacts: factsOf(671000000) }, { downloadFacts: factsOf(1006809760) });
  draw({ downloadFacts: factsOf(2550000000) }, { downloadFacts: factsOf(1006809760) });
  assert.deepEqual(totalOf('onboarding-parakeet'), ['Download 2.55 GB (2,550,000,000 bytes)']);
  assert.deepEqual(totalOf('onboarding-qwen'), ['Download 1.01 GB (1,006,809,760 bytes)']);
  assert.equal(box.children[0], blocksOf('onboarding-parakeet')[0]);
  assert.match(byId('onboarding-qwen-setup-btn').getAttribute('aria-describedby'), /^download-facts-onboarding-qwen-total /);

  draw({ canSetup: false, downloadFacts: null }, { canSetup: false, downloadFacts: null });
  assert.deepEqual([...totalOf('onboarding-parakeet'), ...totalOf('onboarding-qwen')], []);
});

test('the wizard keeps one block under each add-on, outside the line that a screen reader announces', () => {
  const { page, byId, document, box, totalOf } = openWizard('diarization-download-note', 'diarization-setup-btn', 'summary-setup-btn');
  const status = document.createElement('p');
  status.append(byId('onboarding-summary-model-facts'));
  const actionRow = byId('onboarding-summary-action-row');
  box.append(status, byId('onboarding-model-language-note'), actionRow);
  const picker = document.createElement('div');
  picker.append(byId('onboarding-summary-model-picker'));

  page.renderOnboardingAddonsStep({
    diarization: { isEligible: true, showSetupButton: true, downloadFacts: factsOf(31855000), progress: IDLE },
    summary: { modelOptions: [], showSetupButton: true, downloadFacts: null, progress: IDLE },
  });
  assert.deepEqual(totalOf('onboarding-diarization'), ['Download 31.9 MB (31,855,000 bytes)']);
  assert.deepEqual(totalOf('onboarding-summary'), ['Download size unavailable']);
  assert.equal(status.querySelector('.download-facts'), null);
  assert.equal(box.children[box.children.indexOf(actionRow) - 1].dataset.downloadFacts, 'onboarding-summary');

  page.renderOnboardingAddonsStep({
    diarization: { showSetupButton: false, downloadFacts: null, progress: IDLE },
    summary: { modelOptions: [{ modelId: 'm', modelName: 'Model' }], selectedModelId: 'm', showSetupButton: true, downloadFacts: factsOf(5e9), progress: IDLE },
  });
  assert.deepEqual(totalOf('onboarding-diarization'), []);
  assert.deepEqual(totalOf('onboarding-summary'), ['Download 5 GB (5,000,000,000 bytes)']);
});

// Only a status read says what a download would fetch: the answer of a removal or a check does not.
for (const [wrapper, act] of [
  ['withAiAddonAction', (page, button, action) => page.withAiAddonAction('diarization', 'remove', button, 'Removing…', action)],
  ['withAiAddonSetupAction', (page, button, action) => page.withAiAddonSetupAction('diarization', button, 'Setting up…', 'Set-up', action)],
]) {
  test(`${wrapper} reads the status again instead of keeping the answer of the action`, async () => {
    const statusWith = (downloadFacts) => ({ features: { diarization: { status: 'notConfigured', storage: { downloadFacts } } } });
    const loaded = loadRendererPage({ electronAPI: { getAiAddonStatus: async () => statusWith(factsOf(5000000)) } });
    const { document, page, run } = loaded;
    // A read that was already under way reports the state from before the action.
    loaded.set({ aiAddonStatusRefreshPromise: Promise.resolve(statusWith(null)) });
    await act(page, document.createElement('button'), async () => statusWith(null));
    assert.equal(run('aiAddonStatusSnapshot.features.diarization.storage.downloadFacts.totalBytes'), 5000000);
  });
}

test('the answer of an action stands where the status cannot be read', async () => {
  const loaded = loadRendererPage({ electronAPI: { getAiAddonStatus: async () => { throw new Error('no answer'); } } });
  const { document, page, run } = loaded;
  await page.withAiAddonAction('diarization', 'remove', document.createElement('button'), 'Removing…', async () => ({ features: {}, marker: 'answer' }));
  assert.equal(run('aiAddonStatusSnapshot.marker'), 'answer');
});
