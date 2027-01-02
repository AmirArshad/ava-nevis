'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');
const { factsOf } = require('./download-facts-fixtures');

const GB = 1024 ** 3;
const INSTALLED = { modelId: 'a', modelName: 'Alpha', installed: true, setupComplete: true, status: 'ready', installedBytes: 4 * GB, fit: { status: 'fits' } };
const AVAILABLE = { modelId: 'b', modelName: 'Beta', installed: false, setupComplete: false, status: 'notConfigured', downloadBytes: 5e9, downloadFacts: factsOf(5e9), fit: { status: 'fits' } };
/** What the block says of a row with that download, and of a row that downloads with no facts. */
const SIZE = ['download-facts-total: Download 5 GB (5,000,000,000 bytes)', 'download-facts-source: huggingface.co · Apache 2.0'];
const REPAIR_IT = 'This model uses the older CUDA 12 runtime. Run Repair to move it to CUDA 13.';
const UNKNOWN = 'download-facts-total: Download size unavailable';
/** The lines of that download in the row's own Details. */
const DETAILS = [
  'download-facts-part: Model: 5,000,000,000 bytes, 1 file',
  `download-facts-line: From AvaNevis's copy · huggingface.co · avanevis/model · revision ${'a'.repeat(40)}`,
  `download-facts-line: Original: huggingface.co · maker/model · revision ${'b'.repeat(40)}`,
  'download-facts-line: License: Apache 2.0',
];
const LARGE = { ...AVAILABLE, modelId: 'c', fit: { status: 'needs_more_memory', blocked: true, reason: 'Needs more.', workingMemoryBytes: 16 * GB, totalMemoryBytes: 8 * GB } };

function open({ models, library = {}, chat = {}, progress = {}, checked, electronAPI = {}, missing } = {}) {
  // Without the place at the top of the card every model stands in the library.
  const loaded = loadRendererPage({ electronAPI, missing: ['summary-model-attention', ...(missing || [])] });
  const { page, set, run, byId } = loaded;
  const calls = [];
  page.refreshAiAddonSettings = async () => { calls.push('refresh settings'); };
  page.refreshChatEligibility = async () => { calls.push('refresh chat'); };
  page.showAppToast = (message, kind) => { calls.push(`toast ${kind}: ${message}`); };
  page.setAiAddonProgressState = (_, patch) => {
    calls.push(['progress', plain(patch)]);
    Object.assign(run('aiAddonDownloadState').summary, patch);
  };
  page.hideAiAddonProgressSoon = (_, delay) => { calls.push(`hide in ${delay}`); };
  set({ __chat: chat, __progress: progress, __checked: checked });
  run('Object.assign(chatState.modelState, __chat); Object.assign(aiAddonDownloadState.summary, __progress);');
  if (checked) run('summaryDeviceCheckSnapshot = new Map(Object.entries(__checked));');
  const state = { defaultModelId: 'a', models, ...library };
  const render = () => page.renderSummaryModelLibrary(state);
  render();
  const root = byId('summary-model-library');
  const card = (id = models[0].modelId) => root.querySelector(`[data-model-id="${id}"]`);
  return { ...loaded, calls, render, root, card, button: (label, id) => card(id).querySelectorAll('button').find((item) => item.textContent === label) };
}

const show = (card) => ({
  card: card.className.replace(/summary-library-model ?/, ''),
  badges: card.querySelectorAll('.summary-library-badge').map((badge) => `${badge.textContent}|${badge.className.replace(/summary-library-(badge|state-badge) ?/g, '')}${badge.hidden ? '|hidden' : ''}`),
  texts: card.querySelectorAll('p').map((p) => `${p.className.replace(/setting-description |summary-library-(card-|model-)?/g, '')}: ${p.textContent}`),
  buttons: card.querySelectorAll('button').map((b) => `${b.textContent}|${b.className.replace(/btn btn-small btn-|summary-library-/g, '')}${b.disabled ? '|off' : ''}`),
});

/** The library with one model checked on this device: `fit` and `storageFit` as the check measured them. */
const FIT = { status: 'tight', totalMemoryBytes: 8 * GB, availableMemoryBytes: 2 * GB, minimumRuntimeBytes: 4 * GB, workingMemoryBytes: 6 * GB, systemTotalBytes: 32 * GB, systemAvailableBytes: 20 * GB };
const LOADED_ONLY = { status: 'needs_more_memory', blocked: true, minimumRuntimeBytes: 4 * GB, totalMemoryBytes: 8 * GB, availableMemoryBytes: 2 * GB };
const LOADED = { status: 'loaded', modelId: 'other', modelName: 'Other' };

test('each model state shows its badges, texts and buttons', () => {
  const policy = { languages: ['en'], names: { en: 'English' } };
  const table = [
    ['the default model', { ...INSTALLED, tier: 'compact', languageSupport: 'english', languagePolicy: policy, fit: { status: 'fits', workingMemoryBytes: 8 * GB, memoryType: 'graphics memory' } }, {},
      { card: 'is-default', badges: ['Main|is-default', 'Installed|is-installed'],
        texts: ['storage: 4.29 GB on disk · 8 GB graphics memory recommended · Best in English'],
        buttons: ['Check setup|secondary', 'Remove model|danger remove-btn'] }],
    ['another model, in memory', { ...INSTALLED, modelId: 'z' }, { chat: { status: 'loaded', modelId: 'z' } },
      { card: '', badges: ['In memory|', 'Installed|is-installed'], texts: ['storage: 4.29 GB on disk'],
        buttons: ['Use as main model|secondary', 'Check setup|secondary', 'Free memory|secondary', 'Remove model|danger remove-btn'] }],
    ['another model, not in memory', { ...INSTALLED, modelId: 'z' }, { chat: { status: 'idle', modelId: 'z' } },
      { card: '', badges: ['Installed|is-installed'], texts: ['storage: 4.29 GB on disk'],
        buttons: ['Use as main model|secondary', 'Check setup|secondary', 'Remove model|danger remove-btn'] }],
    ['a model that could not be freed', INSTALLED, { chat: { status: 'release_error', modelId: 'a' } },
      { card: 'is-default', badges: ['Main|is-default', 'Installed|is-installed'], texts: ['storage: 4.29 GB on disk'],
        buttons: ['Check setup|secondary', 'Free memory|secondary', 'Remove model|danger remove-btn'] }],
    ['another model that could not be freed', { ...INSTALLED, modelId: 'z' }, { chat: { status: 'release_error', modelId: 'z' } },
      { card: '', badges: ['Installed|is-installed'], texts: ['storage: 4.29 GB on disk'],
        buttons: ['Use as main model|secondary', 'Check setup|secondary', 'Free memory|secondary', 'Remove model|danger remove-btn'] }],
    ['an incomplete removal', { ...INSTALLED, removalPending: true, residualBytes: GB, error: 'Removal is incomplete.', retired: true, languageSupport: 'english', languagePolicy: policy }, {},
      { card: 'is-default', badges: ['Main|is-default', 'No longer recommended|', 'Removal incomplete|is-error'],
        texts: ['storage: 1.07 GB left after removal'], buttons: ['Retry removal|danger remove-btn'] }],
    ['a failed setup of an installed model', { ...INSTALLED, setupComplete: false, status: 'error', error: 'Broken.', downloadFacts: factsOf(4e9, { upperBound: true }) }, {},
      { card: 'is-default', badges: ['Main|is-default', 'Needs attention|is-error'], texts: ['storage: 4.29 GB on disk', 'download-facts-total: Download up to 4 GB (4,000,000,000 bytes)', 'error: Alpha does not work at the moment. Try again. If it still fails, restart AvaNevis.', 'download-facts-source: huggingface.co · Apache 2.0', 'download-facts-part: Model: 4,000,000,000 bytes, 1 file', `download-facts-line: From AvaNevis's copy · huggingface.co · avanevis/model · revision ${'a'.repeat(40)}`, `download-facts-line: Original: huggingface.co · maker/model · revision ${'b'.repeat(40)}`, 'download-facts-line: License: Apache 2.0'],
        buttons: ['Details|secondary error-details-toggle', 'Copy|secondary error-details-copy', 'Check setup|secondary', 'Repair|primary', 'Remove model|danger remove-btn'] }],
    ['an old runtime that cannot be repaired here', { ...INSTALLED, runtimeOutdated: true, repairAvailable: false, repairMessage: REPAIR_IT, repairBlockedReason: 'Old driver.' }, {},
      { card: 'is-default', badges: ['Main|is-default', 'Installed|is-installed'], texts: ['storage: 4.29 GB on disk', UNKNOWN, 'repair: This model uses files of an earlier AvaNevis version. Select Repair to update them. Repair unavailable: Old driver.'],
        buttons: ['Check setup|secondary', 'Repair|secondary|off', 'Remove model|danger remove-btn'] }],
    ['an old runtime whose repair needs the memory of the loaded model', { ...INSTALLED, runtimeOutdated: true, repairMessage: REPAIR_IT, repairFit: { ...LOADED_ONLY, reason: 'Busy.' } }, { chat: LOADED },
      { card: 'is-default', badges: ['Main|is-default', 'Needs repair|is-warning'], texts: ['storage: 4.29 GB on disk', UNKNOWN, 'repair: This model uses files of an earlier AvaNevis version. Select Repair to update them.'],
        buttons: ['Check setup|secondary', 'Repair|primary', 'Remove model|danger remove-btn'] }],
    ['an old runtime in the Store edition', { ...INSTALLED, runtimeBundled: true, runtimeOutdated: true, repairMessage: REPAIR_IT }, {},
      { card: 'is-default', badges: ['Main|is-default', 'Installed|is-installed'], texts: ['storage: 4.29 GB on disk'],
        buttons: ['Check setup|secondary', 'Remove model|danger remove-btn'] }],
    ['a retired model with an old runtime', { ...INSTALLED, retired: true, replacedByModelName: 'Beta', modelWeightsValid: true, runtimeOutdated: true, repairMessage: REPAIR_IT }, {},
      { card: 'is-default', badges: ['Main|is-default', 'No longer recommended|', 'Installed|is-installed'], texts: ['storage: 4.29 GB on disk', UNKNOWN, 'replacement: Suggested replacement: Beta'],
        buttons: ['Check setup|secondary', 'Repair|primary', 'Remove model|danger remove-btn'] }],
    ['a retired model without files', { ...AVAILABLE, retired: true }, {},
      { card: 'is-available-row', badges: ['No longer recommended|', 'Fits|'], texts: ['storage: '], buttons: ['Remove model|danger remove-btn'] }],
    ['a download of unknown size', { ...AVAILABLE, downloadBytes: null, downloadFacts: null, estimatedInstalledBytes: 6 * GB }, {},
      { card: 'is-available-row', badges: ['Fits|'], texts: ['storage: 6.44 GB installed', 'download-facts-total: Download size unavailable'], buttons: ['Download|primary'] }],
    ['a failed download', { ...AVAILABLE, status: 'error', error: 'No network.', estimatedInstalledBytes: 5e9 }, {},
      { card: '', badges: ['Download failed|is-error'], texts: ['storage: ', SIZE[0], 'error: Beta was not set up. Try again. If it still fails, restart AvaNevis.', SIZE[1], ...DETAILS], buttons: ['Details|secondary error-details-toggle', 'Copy|secondary error-details-copy', 'Retry download|primary'] }],
    ['a fit that is not known', { ...AVAILABLE, fit: { status: 'unknown', reason: 'Not checked.' } }, {},
      { card: 'is-available-row', badges: ['Couldn’t check memory|'], texts: ['storage: ', SIZE[0], 'fit: Not checked.', SIZE[1], ...DETAILS], buttons: ['Download|primary'] }],
    ['a model blocked only by the loaded one', { ...AVAILABLE, fit: { ...LOADED_ONLY, reason: 'Memory in use.' } }, { chat: LOADED },
      { card: 'is-available-row', badges: ['Needs more memory|is-error'], texts: ['storage: ', SIZE[0], 'fit: Memory in use. This computer: 8.0 GB memory (2.0 GB free).', SIZE[1], ...DETAILS], buttons: ['Download|primary'] }],
    ['a disk that is too full', { ...AVAILABLE, peakFreeBytes: 9 * GB }, { library: { availableBytes: 6 * GB } },
      { card: 'is-available-row', badges: ['Fits|'],
        texts: ['storage: ', SIZE[0], 'error: Free 3.23 GB to download this model. Remove an installed model above to make room.', SIZE[1], ...DETAILS], buttons: ['Download|secondary|off'] }],
    ['a disk shortfall just above a step rounds up', { ...AVAILABLE, peakFreeBytes: GB + 1 }, { library: { availableBytes: 0 } },
      { card: 'is-available-row', badges: ['Fits|'],
        texts: ['storage: ', SIZE[0], `error: Free ${require('../../src/renderer/formatters').formatBytesRoundedUp(GB + 1)} to download this model. Remove an installed model above to make room.`, SIZE[1], ...DETAILS], buttons: ['Download|secondary|off'] }],
    ['a disk that the main process calls too full', { ...AVAILABLE, storageFit: { blocked: true, reason: 'Disk full.' } }, {},
      { card: 'is-available-row', badges: ['Fits|'], texts: ['storage: ', SIZE[0], 'error: Disk full.', SIZE[1], ...DETAILS], buttons: ['Download|secondary|off'] }],
    ['a model that needs more memory', LARGE, {},
      { card: 'is-unavailable is-restricted-row', badges: [], texts: ['storage: 5 GB download · Needs 16 GB memory · This computer has 8 GB'], buttons: [] }],
    ['the same on a Mac, with fewer facts', { ...LARGE, downloadBytes: null, downloadFacts: null, fit: { status: 'needs_more_memory', blocked: true, minimumRuntimeBytes: 12 * GB, totalMemoryBytes: 8 * GB, memoryType: 'unified memory' } }, {},
      { card: 'is-unavailable is-restricted-row', badges: [], texts: ['storage: Needs 12 GB unified memory · This Mac has 8 GB'], buttons: [] }],
    ['the same with no numbers', { ...LARGE, fit: { status: 'needs_more_memory', blocked: true, reason: 'Too big.' } }, {},
      { card: 'is-unavailable is-restricted-row', badges: [], texts: ['storage: 5 GB download · Too big.'], buttons: [] }],
  ];
  for (const [name, model, options, expected] of table) {
    assert.deepEqual(show(open({ models: [model], ...options }).card()), expected, name);
  }
});

test('a card repeats no reason that it shows already', () => {
  const reason = 'Not available on this platform yet.';
  const said = (name) => `${name} does not run on this computer.`;
  // The block of a download stands beside these lines and has its own tests.
  const texts = (model, options) => show(open({ models: [model], ...options }).card()).texts.filter((line) => !line.startsWith('download-facts'));
  const blocked = { status: 'unavailable', blocked: true, reason };
  assert.deepEqual(texts({ ...AVAILABLE, status: 'error', error: reason, fit: blocked }), ['storage: ', `fit: ${said('Beta')}`]);
  const old = { ...INSTALLED, runtimeOutdated: true, repairAvailable: false };
  assert.deepEqual(texts({ ...old, fit: blocked, repairMessage: REPAIR_IT }), ['storage: 4.29 GB on disk', `fit: ${said('Alpha')}`, 'repair: This model uses files of an earlier AvaNevis version. Select Repair to update them.']);
  assert.deepEqual(texts({ ...old, error: reason, repairMessage: reason, repairBlockedReason: reason }), ['storage: 4.29 GB on disk', `error: ${said('Alpha')}`]);
  const checked = { b: { fit: { ...blocked }, storageFit: { requiredBytes: 0, reason: 'Disk full.' } } };
  const last = 'device: Last check of this computer · Unavailable · Graphics memory — unknown total, unknown free · System RAM — unknown total, unknown free, minimum unverified · Setup needs no additional disk space';
  assert.deepEqual(texts({ ...AVAILABLE, fit: blocked }, { checked }), ['storage: ', `${last} · ${said('Beta')} · Disk full.`]);
  assert.deepEqual(texts({ ...AVAILABLE, fit: blocked, storageFit: { requiredBytes: 0, blocked: true, reason: 'Disk full.' } }, { checked }), ['storage: ', `${last} · ${said('Beta')} · Disk full.`]);
});

test('the last device check is shown in the details of the card', () => {
  const detail = (fit, storageFit) => show(open({ models: [AVAILABLE], checked: { b: { fit, storageFit } } }).card()).texts.at(-1);
  const system = 'System RAM — 32.0 GB total, 20.0 GB free';
  assert.equal(detail(FIT, { availableBytes: 10 * GB, requiredBytes: 5 * GB, reason: 'Ok.' }),
    `device: Last check of this computer · Tight fit · Graphics memory — 8.0 GB total, 2.0 GB free, 6.0 GB recommended · ${system}, minimum unverified · Storage — 10.74 GB available, 5.37 GB needed for setup · Ok.`);
  assert.equal(detail({ ...FIT, residentModelId: 'x', systemRecommendedBytes: 16 * GB }),
    `device: Last check of this computer · Tight fit · Graphics memory — 8.0 GB total, 2.0 GB free (A local model is loaded. Unloading frees graphics memory.), 6.0 GB recommended · ${system}, 16.0 GB recommended`);
  assert.equal(detail({ ...FIT, memoryType: 'unified memory', residentModelId: 'x', reason: 'Close.' }),
    'device: Last check of this computer · Tight fit · Unified memory — 8.0 GB total, 20.0 GB free, 6.0 GB recommended · Close.');
  assert.equal(detail(undefined), 'device: Last check of this computer · Graphics memory — unknown total, unknown free · System RAM — unknown total, unknown free, minimum unverified');
  const restricted = open({ models: [LARGE], checked: { c: { fit: FIT } } }).card();
  assert.equal(restricted.querySelectorAll('details').length, 1);
});

test('the details stay open over a render and list what the model is', () => {
  const known = { languageSupport: 'many', languagePolicy: { languages: ['en'], names: { en: 'English' } }, makerUrl: 'https://huggingface.co/a/b' };
  const { render, card, root } = open({ models: [{ ...INSTALLED, ...known, description: 'Quick.' }, { ...LARGE, description: 'Big.' }] });
  const details = () => card('a').querySelector('details');
  assert.deepEqual([details().open, details().querySelector('summary').textContent, details().querySelectorAll('svg').length], [false, 'Details', 1]);
  assert.deepEqual(show(card('a')).texts.slice(0, 2), ['reason: Quick.', 'storage: 4.29 GB on disk · Many languages']);
  assert.equal(card('c').querySelector('.summary-library-model-reason').textContent, 'Big.');
  assert.equal(card('c').querySelector('details'), null, 'a restricted model has details only after a device check');
  const restricted = () => root.children.at(-1);
  assert.equal(restricted().querySelector('summary').textContent, 'Needs more memory (1)');
  assert.equal(restricted().querySelector('summary').querySelectorAll('svg').length, 1);
  for (const open of [true, false]) {
    for (const element of [details(), restricted()]) {
      element.open = open;
      element.fire('toggle');
    }
    render();
    assert.deepEqual([details().open, restricted().open], [open, open]);
  }
});

test('a row that downloads states its total and sources, and lists the details inside its own Details', () => {
  const { card, button } = open({ models: [{ ...AVAILABLE, description: 'Big.' }], electronAPI: { openLegalNotices: async () => ({ success: true }) } });
  const row = card('b');
  assert.equal(row.querySelectorAll('details').length, 1);
  assert.equal(row.querySelector('summary').getAttribute('aria-label'), 'Details, Beta');
  assert.deepEqual(row.querySelector('details').querySelectorAll('.download-facts-part').map((node) => node.textContent),
    ['Model: 5,000,000,000 bytes, 1 file']);
  assert.match(button('Download', 'b').getAttribute('aria-describedby'), /^download-facts-summary-b-total download-facts-summary-b-source-0$/);
});

test('the sections, the storage line and the older controls follow the library', () => {
  const failed = { ...AVAILABLE, modelId: 'f', status: 'error' };
  const { page, root, byId } = open({
    models: [{ ...INSTALLED, modelId: 'z' }, INSTALLED, AVAILABLE, LARGE, failed, { ...AVAILABLE, modelId: 'p' }],
    library: { installedBytes: 8 * GB, sharedRuntimeBytes: GB, availableBytes: 20 * GB }, progress: { active: true, modelId: 'p', message: 'Downloading' },
  });
  const layout = () => root.children.map((section) => `${section.dataset.section || section.className}: ${section.querySelectorAll('[data-model-id]').map((item) => `${item.dataset.modelId}/${item.dataset.librarySection}`)}`);
  assert.deepEqual(layout(), ['summary-library-toolbar: ', 'needs-attention: f/needs-attention', 'in-progress: p/in-progress', 'installed: a/installed,z/installed', 'available: b/available', 'restricted: c/restricted']);
  assert.deepEqual(root.querySelectorAll('h4').map((item) => item.textContent), ['Needs attention', 'In progress', 'Installed (2)', 'Available to download (1)']);
  assert.equal(root.querySelector('.summary-library-storage-bar').textContent, '8.59 GB used by models · 1.07 GB shared files · 21.47 GB free');
  assert.ok(root.querySelectorAll('button').filter((button) => button.id !== 'summary-check-device' && button.textContent !== 'Pause').every((button) => button.disabled));
  assert.deepEqual(open({ models: [INSTALLED] }).root.children.map((section) => section.className), ['summary-library-toolbar', 'summary-library-section'], 'an empty section is left out');
  const older = ['summary-footprint', 'summary-status-text', 'setup-summary-btn', 'validate-summary-btn', 'remove-summary-btn', 'summary-progress', 'cancel-summary-btn'];
  const row = page.document.createElement('div');
  row.append(byId('setup-summary-btn'));
  page.renderSummaryModelLibrary({ defaultModelId: null });
  assert.deepEqual([...older.map((id) => byId(id).hidden), row.hidden], Array(8).fill(true));
  assert.deepEqual(['summary-progress', 'cancel-summary-btn', 'summary-footprint'].map((id) => byId(id).style.display), ['none', 'none', undefined]);
  assert.equal(root.querySelector('.summary-library-storage-bar').textContent, '0 MB used by models · 0 MB shared files · Free space unknown');
  page.renderSummaryModelLibrary(null);
  assert.deepEqual([...older.map((id) => byId(id).hidden), row.hidden, root.children.length], [...Array(8).fill(false), 0]);
  assert.doesNotThrow(() => open({ models: [INSTALLED], missing: ['summary-model-library'] }));
});

test('a running setup shows its progress, and can be cancelled once and until it ends', () => {
  const model = { ...AVAILABLE };
  const buttons = (progress) => show(open({ models: [model], progress: { active: true, modelId: 'b', message: 'Downloading', ...progress } }).card()).buttons;
  assert.deepEqual(buttons({}), ['Pause|secondary cancel-btn', 'Download|primary|off']);
  assert.deepEqual(buttons({ cancelling: true }), ['Stopping…|secondary cancel-btn|off', 'Download|primary|off']);
  assert.deepEqual(buttons({ terminal: true }), ['Download|primary|off']);
});

test('only the latest device check shows its result', async () => {
  const finish = [];
  const { page, run, byId, root, calls } = open({ models: [AVAILABLE], electronAPI: {
    getAiAddonStatus: (options) => new Promise((resolve, reject) => { finish.push([resolve, reject]); calls.push(plain(options)); }),
  } });
  page.updateAiAddonSettings = (status) => { calls.push(['settings', status.tag, run('summaryDeviceCheckPending')]); };
  page.updateHomeAiAddonCTA = (status) => { calls.push(['home', status.tag]); };
  const check = root.querySelector('#summary-check-device');
  const label = () => [check.textContent, check.disabled, byId('summary-check-device').textContent, byId('summary-check-device').disabled];
  assert.deepEqual([check.textContent, check.disabled], ['Check this computer', false]);
  check.fire('click');
  check.fire('click');
  assert.equal(finish.length, 1, 'a second click starts nothing');
  assert.deepEqual(label().slice(0, 2), ['Checking computer…', true]);
  finish.pop()[0]({ tag: 1, summaryLibrary: { models: [{ modelId: 'b', fit: FIT, storageFit: { requiredBytes: 0 } }] } });
  await settle();
  assert.deepEqual(calls.splice(0), [{ includeStorageSizes: false, checkDevice: true }, ['settings', 1, false], ['home', 1]]);
  assert.deepEqual(plain(run('[...summaryDeviceCheckSnapshot]')), [['b', { fit: FIT, storageFit: { requiredBytes: 0 } }]]);
  assert.equal(run('aiAddonStatusSnapshot').tag, 1);
  assert.deepEqual(label().slice(2), ['Check this computer', false]);
  assert.equal(run('summaryDeviceCheckPending'), false);

  for (const [stale, settleWith, expected] of [
    [true, ([resolve]) => resolve({ tag: 2 }), []],
    [true, ([, reject]) => reject(new Error('Late.')), []],
    [false, ([, reject]) => reject(new Error('No GPU.')), ['toast error: This computer could not be checked. Try again.']],
    [false, ([, reject]) => reject(new Error('')), ['toast error: This computer could not be checked. Try again.']],
  ]) {
    check.fire('click');
    calls.length = 0;
    if (stale) run('summaryDeviceCheckGeneration += 1');
    settleWith(finish.pop());
    await settle();
    assert.deepEqual(calls.splice(0), expected);
    assert.equal(run('aiAddonStatusSnapshot').tag, 1);
    assert.equal(run('summaryDeviceCheckPending'), false);
  }
});

const loadedError = (id) => Object.assign(new Error('Loaded.'), { code: 'SUMMARY_MODEL_LOADED_IN_MEMORY', loadedModelId: id });
const cancelled = () => Object.assign(new Error('Stop.'), { code: 'AI_ADDON_SETUP_CANCELLED' });

/** Clicks one button of the card. `ipc` and `unload` hold the outcome of each call in order. */
async function click(label, { model = AVAILABLE, models = [model], chat, confirm = true, unload = [], ipc = [], replacement, progress, library } = {}) {
  const calls = [];
  const answer = (name) => async (payload) => {
    calls.push([name, ...(payload ? [plain(payload)] : [])]);
    const outcome = ipc.shift();
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  const opened = open({ models, chat, progress, library, electronAPI: Object.fromEntries(['setupSummaryModel', 'setDefaultSummaryModel', 'validateSummaryModel', 'removeSummaryModel'].map((name) => [name, answer(name)])) });
  opened.calls.push = (...items) => Array.prototype.push.apply(calls, items);
  const { page } = opened;
  page.confirm = (text) => { calls.push(`confirm ${text.split('\n').filter((line) => /[?]|default/.test(line)).join(' / ')}`); return confirm; };
  page.confirmUnloadSummaryModel = async (names) => { calls.push(['unload', names.loadedModelName, names.targetModelName]); return unload.shift(); };
  page.chooseSummaryReplacement = async (_, others) => { calls.push(['choose', others.map((item) => item.modelId).join()]); return replacement; };
  page.requireAiAddonSetupSuccess = (feature, result, modelId) => { calls.push(['check result', feature, modelId]); };
  page.beginDownloadsIndicatorAttempt = (...args) => { calls.push(['indicator begin', ...args]); };
  page.clearDownloadsIndicatorEntry = (...args) => { calls.push(['indicator clear', ...args]); };
  page.ensureDownloadsIndicatorError = (...args) => { calls.push(['indicator error', ...args]); };
  page.clearResolvedDownloadFailures = (...args) => { calls.push(['failures clear', ...args]); };
  const button = opened.button(label, model.modelId);
  button.focus();
  const { results } = button.fire('click');
  const disabledDuring = button.disabled;
  page.document.activeElement = page.document.body;
  await Promise.all(results);
  return { calls, button, disabledDuring, refocused: page.document.activeElement === button };
}

const REFRESH = ['refresh settings', 'refresh chat'];
const START = ['progress', { active: true, terminal: false, error: false, cancelling: false, modelId: 'b', percent: 0, message: 'Preparing setup…' }];
const FINISH = [['progress', { terminal: true, cancelling: false }], 'hide in 2500'];
const FREE = [['progress', { active: false, terminal: false, cancelling: false, modelId: null, message: '' }], ['indicator clear', 'summary']];
const setup = (extra) => [['indicator begin', 'summary', 'b'], START, ['setupSummaryModel', { modelId: 'b', ...extra }]];
const ended = (percent, message, modelId = 'b') => [['progress', { active: true, terminal: true, cancelling: false, percent, modelId, message }], 'hide in 5000'];
/** A cancel hides itself; a failure stays until the next try. */
const setupEnded = (percent, message, details) => (percent === 0
  ? [['progress', { active: true, terminal: true, error: false, cancelling: false, percent, modelId: 'b', message }], 'hide in 5000']
  : [['progress', { active: true, terminal: true, error: true, cancelling: false, percent, modelId: 'b', message, details }]]);
const ASK = 'confirm Download Beta?';
const UNLOAD = { unloadLoadedModel: true };

test('a download asks first, unloads another model when that is needed, and reports how it ended', async () => {
  const done = ['check result', 'summary', 'b'];
  const table = [
    ['declined', { confirm: false }, [ASK]],
    ['downloaded', {}, [ASK, ...setup(), done, ...FINISH, ...REFRESH]],
    ['the model itself is loaded', { chat: { status: 'loaded', modelId: 'b' } }, [ASK, ...setup(), done, ...FINISH, ...REFRESH]],
    ['another model is loaded, kept', { chat: LOADED, unload: [false] }, [ASK, ['unload', 'Other', 'Beta']]],
    ['another model is loaded, unloaded', { chat: { ...LOADED, modelName: '', modelId: 'a' }, models: [AVAILABLE, INSTALLED], unload: [true] }, [ASK, ['unload', 'Alpha', 'Beta'], ...setup(UNLOAD), done, ...FINISH, ...REFRESH]],
    ['main finds a loaded model, kept', { ipc: [loadedError('a')], models: [AVAILABLE, INSTALLED], unload: [false] }, [ASK, ...setup(), ...FREE, ['unload', 'Alpha', 'Beta']]],
    ['main finds a loaded model, unloaded', { ipc: [loadedError()], unload: [true] }, [ASK, ...setup(), ...FREE, ['unload', 'A local model', 'Beta'], ...setup(UNLOAD), done, ...FINISH, ...REFRESH]],
    ['main names the loaded model', { ipc: [Object.assign(loadedError('a'), { loadedModelName: 'Named' })], unload: [false] }, [ASK, ...setup(), ...FREE, ['unload', 'Named', 'Beta']]],
    ['the chat state names the loaded model', { chat: { modelName: 'Chat model' }, ipc: [loadedError()], unload: [false] }, [ASK, ...setup(), ...FREE, ['unload', 'Chat model', 'Beta']]],
    ['still loaded after the unload', { chat: LOADED, unload: [true], ipc: [loadedError('a')] }, [ASK, ['unload', 'Other', 'Beta'], ...setup(UNLOAD), ['indicator error', 'summary', 'Loaded.', 'b'], ...setupEnded(100, 'Beta was not set up. Another model is still loaded. Select Free memory on its card, then try again.', 'Loaded.'), ...REFRESH]],
    ['cancelled', { ipc: [cancelled()] }, [ASK, ...setup(), ['indicator clear', 'summary'], ...setupEnded(0, 'Stop.'), ...REFRESH]],
    ['cancelled without a text', { ipc: [Object.assign(cancelled(), { message: '' })] }, [ASK, ...setup(), ['indicator clear', 'summary'], ...setupEnded(0, 'Summaries & Chat setup was canceled.'), ...REFRESH]],
    ['failed', { ipc: [new Error('')] }, [ASK, ...setup(), ['indicator error', 'summary', 'Setup failed.', 'b'], ...setupEnded(100, 'Beta was not set up. Try again. If it still fails, restart AvaNevis.', ''), ...REFRESH]],
  ];
  for (const [name, options, expected] of table) {
    const { calls, button, disabledDuring, refocused } = await click('Download', options);
    assert.deepEqual(calls, expected, name);
    assert.equal(disabledDuring, true, name);
    const stopped = !expected.includes(REFRESH[0]);
    assert.equal(refocused, stopped, `${name}: a button that did nothing gets the focus back`);
    if (stopped) assert.equal(button.disabled, false, name);
  }
});

test('a repair that needs only the runtime says so', async () => {
  const model = { ...INSTALLED, runtimeOutdated: true };
  const { calls } = await click('Repair', { model });
  assert.deepEqual(calls.find(([name]) => name === 'setupSummaryModel'), ['setupSummaryModel', { modelId: 'a', runtimeOnlyRepair: true }]);
  const retired = await click('Repair', { model: { ...INSTALLED, retired: true, modelWeightsValid: true, setupComplete: false } });
  assert.deepEqual(retired.calls.find(([name]) => name === 'setupSummaryModel'), ['setupSummaryModel', { modelId: 'a', runtimeOnlyRepair: true }]);
});

test('a new default model is offered only when it can be used, and may need an unload', async () => {
  const model = { ...INSTALLED, modelId: 'z', modelName: 'Zeta' };
  const send = (extra) => ['setDefaultSummaryModel', { modelId: 'z', ...extra }];
  for (const [name, options, expected] of [
    ['nothing loaded', {}, [send(), ...REFRESH]],
    ['a model is loaded, kept', { chat: LOADED, unload: [false] }, [['unload', 'Other', 'Zeta']]],
    ['the same model is loaded', { chat: { ...LOADED, modelId: 'z', modelName: '' }, unload: [true] }, [['unload', 'Zeta', 'Zeta'], send(UNLOAD), ...REFRESH]],
    ['main finds a loaded model', { ipc: [loadedError('q')], unload: [true] }, [send(), ['unload', 'q', 'Zeta'], send(UNLOAD), ...REFRESH]],
    ['main names the loaded model, kept', { ipc: [Object.assign(loadedError('q'), { loadedModelName: 'Named' })], unload: [false] }, [send(), ['unload', 'Named', 'Zeta']]],
    ['main gives no name', { ipc: [loadedError()], unload: [false] }, [send(), ['unload', 'A local model', 'Zeta']]],
    ['still loaded after the unload', { chat: LOADED, unload: [true], ipc: [loadedError()] }, [['unload', 'Other', 'Zeta'], send(UNLOAD), 'toast error: Zeta could not be changed. Another model is still loaded. Select Free memory on its card, then try again.', REFRESH[0]]],
    ['failed', { ipc: [new Error('')] }, [send(), 'toast error: Zeta could not be changed. Try again. If it still fails, restart AvaNevis.', REFRESH[0]]],
  ]) {
    assert.deepEqual((await click('Use as main model', { model, ...options })).calls, expected, name);
  }
  const offered = (patch, chat) => !open({ models: [{ ...model, ...patch }], chat }).button('Use as main model').disabled;
  assert.deepEqual([offered({}), offered({ setupComplete: false }), offered({ status: 'error' }), offered({ runtimeOutdated: true }), offered({ fit: LOADED_ONLY }), offered({ fit: LOADED_ONLY }, LOADED), offered({ runtimeOutdated: true, fit: LOADED_ONLY }, LOADED)],
    [true, false, false, false, false, true, true]);
});

test('a setup check unloads only another model and closes the progress it started', async () => {
  const send = (extra) => ['validateSummaryModel', { modelId: 'a', ...extra }];
  const model = INSTALLED;
  const progress = { active: true, modelId: 'x', percent: 30 };
  for (const [name, options, expected] of [
    ['passed', {}, [send(), ...REFRESH]],
    ['passed with progress', { progress }, [send(), ...FINISH, ...REFRESH]],
    ['passed, progress closed already', { progress: { ...progress, terminal: true } }, [send(), ...REFRESH]],
    ['the model itself is loaded', { chat: { status: 'loaded', modelId: 'a' } }, [send(), ...REFRESH]],
    ['another model is loaded', { chat: LOADED, unload: [true] }, [['unload', 'Other', 'Alpha'], send(UNLOAD), ...REFRESH]],
    ['main finds a loaded model', { progress, ipc: [loadedError()], unload: [true] }, [send(), ['unload', 'A local model', 'Alpha'], send(UNLOAD), ...FINISH, ...REFRESH]],
    ['failed without progress', { ipc: [new Error('Bad.')] }, [send(), 'toast error: The check of Alpha did not succeed. Try again. If it still fails, restart AvaNevis.', REFRESH[0]]],
    ['failed with progress', { progress, ipc: [Object.assign(new Error('x'), { message: '' })] }, [send(), ['progress', { active: false, terminal: true, cancelling: false, message: '' }], 'toast error: The check of Alpha did not succeed. Try again. If it still fails, restart AvaNevis.', REFRESH[0]]],
    ['cancelled with progress', { progress, ipc: [Object.assign(cancelled(), { message: '' })] }, [send(), ...ended(0, 'Setup check canceled.', 'a'), ...REFRESH]],
  ]) {
    // The button is off while a setup runs, but a click that was already on its way still counts.
    assert.deepEqual((await click('Check setup', { model, ...options })).calls, expected, name);
  }
});

test('a removal names what becomes the default and asks for a choice between several', async () => {
  const other = (modelId, extra) => ({ ...INSTALLED, modelId, modelName: modelId.toUpperCase(), ...extra });
  const send = (modelId, replacementModelId) => [['removeSummaryModel', { modelId, replacementModelId }], ['failures clear', 'summary', modelId], ...REFRESH];
  for (const [name, options, expected] of [
    ['the only model', { model: INSTALLED }, ['confirm Remove Alpha and free about 0 MB? Saved summaries and chats stay available, and no main model will be set.', ...send('a', null)]],
    ['one other', { model: INSTALLED, models: [INSTALLED, other('x')] }, ['confirm Remove Alpha and free about 0 MB? Saved summaries and chats stay available, and X becomes your main model.', ...send('a', 'x')]],
    ['not the default', { model: other('x', { reclaimableBytes: GB }), models: [INSTALLED, other('x'), other('y')].map((item) => (item.modelId === 'x' ? { ...item, reclaimableBytes: GB } : item)) },
      ['confirm Remove X and free about 1.07 GB? Saved summaries and chats stay available.', ...send('x', 'a')]],
    ['declined', { model: other('x'), confirm: false }, ['confirm Remove X and free about 0 MB? Saved summaries and chats stay available.']],
    ['a choice, the suggested one first', { model: INSTALLED, models: [{ ...INSTALLED, replacedByModelId: 'y' }, other('x'), other('y')], replacement: 'x' }, [['choose', 'y,x'], ...send('a', 'x')]],
    ['a choice, closed', { model: INSTALLED, models: [INSTALLED, other('x'), other('y')], replacement: null }, [['choose', 'x,y']]],
    ['failed', { model: INSTALLED, ipc: [new Error('Locked.')] }, ['confirm Remove Alpha and free about 0 MB? Saved summaries and chats stay available, and no main model will be set.', ['removeSummaryModel', { modelId: 'a', replacementModelId: null }], 'toast error: Alpha was not removed. Try again. If it still fails, restart AvaNevis.', REFRESH[0]]],
  ]) {
    assert.deepEqual((await click('Remove model', options)).calls, expected, name);
  }
});

test('the Summaries & Chat badge says Needs repair, not Ready, when only a repair can make a model usable', () => {
  const { page, byId } = loadRendererPage();
  const outdated = { modelId: 'a', modelName: 'A', installed: true, setupComplete: true, status: 'ready', runtimeOutdated: true, fit: { status: 'fits' } };
  const badges = (models, status = 'ready', diarization = 'notConfigured') => {
    page.updateAiAddonSettings({
      features: { summary: { status, setupComplete: true }, diarization: { status: diarization } },
      summaryLibrary: { defaultModelId: 'a', models },
    });
    return ['summary-status-badge', 'ai-addons-status-badge'].map((id) => byId(id).textContent);
  };
  assert.deepEqual(badges([outdated]), ['Needs repair', 'Needs repair']);
  assert.equal(byId('summary-status-badge').className, 'setting-badge disabled');
  // Speaker Identification that is ready does not hide that the models need a repair.
  assert.deepEqual(badges([outdated], 'ready', 'ready'), ['Needs repair', 'Needs repair']);
  // An add-on that was never set up does not count, and a state that is not known is not Ready.
  assert.deepEqual(badges([outdated, { ...outdated, modelId: 'b', runtimeOutdated: false }], 'ready', 'checking'), ['Ready', 'Unknown']);
  assert.deepEqual(badges([], 'notConfigured', 'ready'), ['Not configured', 'Ready']);
  assert.deepEqual(badges([], 'notConfigured', 'unsupported'), ['Not configured', 'Not configured']);
  assert.deepEqual(badges([outdated], 'ready', 'error'), ['Needs repair', 'Error']);
  assert.deepEqual(badges([outdated, { ...outdated, modelId: 'b', status: 'error' }]), ['Error', 'Error']);
  assert.deepEqual(badges([outdated, { ...outdated, modelId: 'b', runtimeOutdated: false }]), ['Ready', 'Ready']);
  assert.deepEqual(badges([outdated], 'downloading'), ['Downloading', 'Downloading']);
  assert.equal(badges([outdated], 'unsupported')[0], 'Unsupported');
});

test('Set up Speaker Identification is gone once it is ready, as in the first set-up', () => {
  const { page, byId } = loadRendererPage();
  const shown = (status) => {
    page.updateAiAddonSettings({ features: { diarization: { status, setupComplete: status === 'ready' } } });
    return !byId('setup-diarization-btn').hidden;
  };
  assert.deepEqual(['notConfigured', 'ready', 'error', 'ready', 'downloading'].map(shown), [true, false, true, false, true]);
});

test('after a Repair the card says nothing of the old files, although an older status read was still running', async () => {
  const old = { ...INSTALLED, runtimeOutdated: true, repairMessage: REPAIR_IT };
  const statusOf = (model) => ({ features: {}, summaryLibrary: { defaultModelId: 'a', models: [model] } });
  let release;
  let reads = 0;
  const { page, byId } = loadRendererPage({
    missing: ['summary-model-attention'],
    electronAPI: {
      // The first read started before the Repair and ends only after it.
      getAiAddonStatus: () => (++reads === 1 ? new Promise((resolve) => { release = () => resolve(statusOf(old)); }) : Promise.resolve(statusOf(INSTALLED))),
      setupSummaryModel: async () => statusOf(INSTALLED),
    },
  });
  page.confirm = () => true;
  page.refreshChatEligibility = async () => {};
  page.hideAiAddonProgressSoon = () => {};
  page.renderSummaryModelLibrary(statusOf(old).summaryLibrary);
  const card = () => byId('summary-model-library').querySelector('[data-model-id="a"]');
  const note = () => card().querySelector('.summary-library-model-repair')?.textContent || '';
  assert.notEqual(note(), '');

  void page.refreshAiAddonSettings();
  await settle();
  card().querySelectorAll('button').find((button) => button.textContent === 'Repair').click();
  await settle();
  release();
  await settle();
  assert.equal(note(), '');

  // The same from the first set-up.
  reads = 0;
  void page.refreshAiAddonSettings();
  await settle();
  const setup = page.startOnboardingSummarySetup();
  await settle();
  release();
  await setup;
  assert.equal(reads, 2, 'the set-up read the status again');
});

const NOTE = { language: 'fa', text: 'Good for Persian.', details: 'Tested with a smaller model.', source: 'A test of 2026-12-29' };
const ownTexts = (root, selector) => root.querySelectorAll(selector).map((node) => node.textContent);
const speaks = (page, languages) => page.saveSettings({ recordingLanguages: languages });

test('the reason stands above Details; host and licence only inside it', () => {
  const { card, button } = open({ models: [{ ...AVAILABLE, description: 'Big.' }] });
  const row = card('b');
  const details = row.querySelector('details');
  const reason = row.querySelector('.summary-library-model-reason');
  assert.equal(reason.textContent, 'Big.');
  assert.equal(reason.closest('details'), null);
  const sources = row.querySelectorAll('.download-facts-source');
  assert.deepEqual(sources.map((node) => node.textContent), ['huggingface.co · Apache 2.0']);
  assert.ok(sources.every((node) => node.closest('details') === details));
  assert.equal(row.querySelector('.download-facts-total').closest('details'), null);
  assert.ok(button('Download', 'b').getAttribute('aria-describedby').includes(sources[0].id));
});

test('an installed model is marked with the drive icon and the word, not with green', () => {
  const mark = (card) => card.querySelector('.summary-library-state-badge');
  const installed = mark(open({ models: [INSTALLED] }).card());
  assert.equal(installed.textContent, 'Installed');
  assert.ok(installed.className.includes('is-installed'));
  assert.equal(installed.hidden, false, 'the main model is marked too');
  assert.equal(installed.querySelectorAll('svg').length, 1);
  assert.equal(installed.querySelector('svg').getAttribute('aria-hidden'), 'true');
  const problems = [
    [{ ...INSTALLED, status: 'error', setupComplete: false }, 'Needs attention', 'is-error'],
    [{ ...INSTALLED, runtimeOutdated: true }, 'Needs repair', 'is-warning'],
  ];
  for (const [model, text, tone] of problems) {
    const badge = mark(open({ models: [model] }).card());
    assert.deepEqual([badge.textContent, badge.className.includes(tone), badge.querySelectorAll('svg').length], [text, true, 0]);
  }
  const fits = mark(open({ models: [AVAILABLE] }).card('b'));
  assert.deepEqual([fits.textContent, fits.className.includes('is-ready')], ['Fits', false]);
  const memory = open({ models: [INSTALLED], chat: { status: 'loaded', modelId: 'a' } }).card();
  assert.ok(memory.querySelectorAll('.summary-library-badge').every((badge) => !badge.className.includes('is-ready')));
});

test('the mark follows a setup that ends, without a new card', () => {
  const { page, card, set, run } = open({ models: [INSTALLED], progress: { active: true, modelId: 'a', message: 'Checking' } });
  const badge = () => card().querySelector('.summary-library-state-badge');
  assert.equal(badge().querySelectorAll('svg').length, 0);
  run('Object.assign(aiAddonDownloadState.summary, { active: false, modelId: null });');
  set({ __library: { defaultModelId: 'a', models: [INSTALLED] } });
  page.updateSummaryModelLibraryProgressInPlace({ defaultModelId: 'a', models: [INSTALLED] });
  assert.deepEqual([badge().textContent, badge().querySelectorAll('svg').length], ['Installed', 1]);
});

test('a note about a language shows only when the person chose it and it has a source', () => {
  const gamma = { ...AVAILABLE, description: 'General.', languageNotes: [NOTE] };
  const shown = (languages, model = gamma) => {
    const loaded = open({ models: [model] });
    speaks(loaded.page, languages);
    loaded.render();
    const row = loaded.card('b');
    return {
      reason: row.querySelector('.summary-library-model-reason').textContent,
      details: ownTexts(row.querySelector('details'), '.summary-library-model-desc'),
    };
  };
  assert.deepEqual(shown(['en', 'fa']), { reason: 'Good for Persian.', details: ['General.', 'Tested with a smaller model.'] });
  assert.deepEqual(shown(['en']), { reason: 'General.', details: [] });
  assert.deepEqual(shown([]), { reason: 'General.', details: [] });
  assert.deepEqual(shown(['fa'], { ...gamma, languageNotes: [{ ...NOTE, source: '' }] }), { reason: 'General.', details: [] });
  assert.deepEqual(shown(['it'], { ...gamma, languageNotes: [{ ...NOTE, language: 'it', text: 'Good for Italian.' }] }).reason, 'Good for Italian.');
});

test('a change of your languages redraws the cards', () => {
  const { page, card } = open({ models: [{ ...AVAILABLE, description: 'General.', languageNotes: [NOTE] }] });
  page.summaryLibrary = () => ({ defaultModelId: null, models: [{ ...AVAILABLE, description: 'General.', languageNotes: [NOTE] }] });
  speaks(page, ['fa']);
  page.syncLanguageSettings();
  assert.equal(card('b').querySelector('.summary-library-model-reason').textContent, 'Good for Persian.');
});

test('the catalogue has one note by language, with its source, and the status hands it on', () => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon/catalog/model-catalog');
  const models = [...AI_MODEL_CATALOG.summary.models, ...AI_MODEL_CATALOG.summary.retiredModels];
  const noted = models.filter((model) => model.languageNotes);
  assert.deepEqual(noted.map((model) => model.id), ['gemma-4-12b']);
  const [note] = noted[0].languageNotes;
  assert.deepEqual([note.language, note.text], ['fa', 'Good for Persian.']);
  assert.match(note.details, /Gemma 4 E4B/);
  assert.ok(note.source);
});

test('a download that was stopped shows how much of it is saved, and one that runs does not say it twice', () => {
  const downloadFacts = { ...factsOf(5e9), savedBytes: 2e9 };
  const saved = (view) => show(view.card('b')).texts.filter((text) => text.startsWith('saved: '));
  const view = open({ models: [{ ...AVAILABLE, downloadFacts }] });
  assert.deepEqual(saved(view), [], 'nobody started this one');
  view.run("startedDownloads = new Set(['summary:b'])");
  view.render();
  assert.deepEqual(saved(view), ['saved: Your progress was saved. Resume where you left off. 2 of 5 GB']);
  Object.assign(view.run('aiAddonDownloadState').summary, { active: true, modelId: 'b', message: 'Downloading…' });
  view.render();
  assert.deepEqual(saved(view), []);
});

test('a stopped download can be removed, and is then offered as a new one even when a shared part comes back', async () => {
  const removed = [];
  const downloadFacts = { ...factsOf(5e9), savedBytes: 2e9 };
  const view = open({ models: [{ ...AVAILABLE, downloadFacts }], electronAPI: { removeSummaryModel: async (request) => { removed.push(plain(request)); return {}; } } });
  assert.equal(view.button('Remove', 'b'), undefined, 'nobody started this one');
  view.run("startedDownloads = new Set(['summary:b'])");
  view.render();
  const questions = [];
  view.page.confirm = (question) => { questions.push(question); return questions.length > 1; };
  view.button('Remove', 'b').click();
  await settle();
  assert.deepEqual(removed, [], 'Cancel removes nothing');
  view.button('Remove', 'b').click();
  await settle();
  assert.match(questions[1], /^Remove the saved part of Beta\?/);
  assert.deepEqual(removed, [{ modelId: 'b', replacementModelId: null }]);
  view.render();
  assert.ok(view.button('Download', 'b'), 'another model saved a part of the files that both use');
});
