'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage } = require('./renderer-page-helpers');

const IDLE = { visible: false, percent: null, indeterminate: false, text: '' };
const RUNNING = { visible: true, percent: 40, indeterminate: false, text: 'Downloading…' };
const VARIANTS = [
  { adapterId: 'cpu-1', device: 'cpu', label: 'CPU', badge: 'Recommended', detail: 'Model only.', selected: true },
  { adapterId: 'cuda-1', device: 'cuda', label: 'GPU', badge: 'Optional', detail: 'With runtime.', selected: false },
];
const PARAKEET = {
  isReady: false, isBusy: false, isUnsupported: false, canSetup: true, canCancel: false, showVariantPicker: false, variants: [],
  variantTitle: 'Processor (CPU)', variantDetail: 'Model only.', downloadSummary: '600 MB', consentNote: 'Runs here.', gpuNote: '',
  unsupportedMessage: '', errorText: '', progress: IDLE, selectedAdapterId: 'cpu-1', selectedDevice: 'cpu',
};
const QWEN = {
  isBusy: false, anyReady: false, canSetup: true, canCancel: false, selectedModelId: 'q2', fitNote: '', downloadSummary: '1 GB', errorText: '', progress: IDLE,
  variants: [
    { modelId: 'q1', title: 'Small', detail: 'Fast.', fitBadge: '', selected: false, disabled: false },
    { modelId: 'q2', title: 'Large', detail: 'Better.', fitBadge: 'Fits', fitBadgeTone: 'accent', selected: true, disabled: false },
    { modelId: 'q3', title: 'Huge', detail: 'Best.', fitBadge: 'Too big', fitBadgeTone: 'warn', selected: false, disabled: true },
  ],
};

function step(parakeet = {}, qwen = {}, { missing, ...variables } = {}) {
  const loaded = loadRendererPage({ missing });
  let renders = 0;
  loaded.page.renderOnboardingWizard = () => { renders += 1; };
  loaded.set(variables);
  const render = (nextParakeet, nextQwen) => loaded.page.renderOnboardingTranscriptionStep(
    nextParakeet && { ...PARAKEET, ...nextParakeet }, nextQwen && { ...QWEN, ...nextQwen },
  );
  render(parakeet, qwen);
  return { ...loaded, render, renders: () => renders, part: (id) => loaded.byId(`onboarding-${id}`) };
}

/** The parts of one engine that are visible. */
const visible = (part, engine, names) => names.filter((name) => !part(`${engine}-${name}`).hidden);

const PARAKEET_PARTS = ['ready-note', 'variant-title', 'variant-detail', 'variants', 'unsupported', 'download-summary', 'gpu-note',
  'consent-note', 'error', 'progress', 'setup-btn', 'cancel-btn'];

test('each Parakeet state shows its own parts', () => {
  const table = [
    ['new', {}, ['variant-title', 'variant-detail', 'download-summary', 'consent-note', 'setup-btn']],
    ['choice', { showVariantPicker: true, variants: VARIANTS }, ['variant-title', 'variants', 'download-summary', 'consent-note', 'setup-btn']],
    ['choice without variants', { showVariantPicker: true }, ['variant-title', 'download-summary', 'consent-note', 'setup-btn']],
    ['ready', { isReady: true, canSetup: false }, ['ready-note']],
    ['busy', { isBusy: true, canSetup: false, canCancel: true, progress: RUNNING },
      ['variant-title', 'variant-detail', 'download-summary', 'consent-note', 'progress', 'cancel-btn']],
    ['unsupported', { isUnsupported: true, canSetup: false, unsupportedMessage: 'No.', variantDetail: '' }, ['variant-title', 'unsupported']],
    ['notes', { gpuNote: 'Update.', errorText: 'Failed.' },
      ['variant-title', 'variant-detail', 'download-summary', 'gpu-note', 'consent-note', 'error', 'setup-btn']],
    ['empty texts', { variantTitle: '', variantDetail: '', downloadSummary: '', consentNote: '' }, ['setup-btn']],
  ];
  for (const [name, view, parts] of table) {
    const { part } = step(view);
    assert.deepEqual(visible(part, 'parakeet', PARAKEET_PARTS), parts, name);
  }
  const { part } = step({ isReady: true, gpuNote: 'Update.', errorText: 'Failed.', unsupportedMessage: 'No.' });
  assert.deepEqual(['variant-title', 'variant-detail', 'download-summary', 'consent-note', 'gpu-note', 'error', 'unsupported']
    .map((name) => part(`parakeet-${name}`).textContent), ['Processor (CPU)', 'Model only.', '600 MB', 'Runs here.', 'Update.', 'Failed.', 'No.']);
});

test('the Parakeet choice shows both variants and picking one renders the wizard again', () => {
  const { part, render, renders, run } = step({ showVariantPicker: true, variants: VARIANTS });
  const options = () => part('parakeet-variants').children;
  assert.deepEqual(options().map((label) => label.className), ['onboarding-radio-option is-selected', 'onboarding-radio-option']);
  assert.equal(options()[1].textContent, 'GPUOptionalWith runtime.');
  assert.deepEqual(options().map((label) => label.querySelector('.onboarding-pill').className), ['onboarding-pill is-accent', 'onboarding-pill']);
  const [cpu, gpu] = options().map((label) => label.children[0]);
  assert.deepEqual([[cpu.value, cpu.checked, cpu.disabled], [gpu.value, gpu.checked, gpu.disabled]], [['cpu-1', true, false], ['cuda-1', false, false]]);
  assert.equal(cpu.name, gpu.name);
  gpu.fire('change');
  assert.deepEqual([run('onboardingSelectedParakeetAdapterId'), renders()], ['', 0], 'an unchecked radio changes nothing');
  gpu.checked = true;
  gpu.fire('change');
  assert.deepEqual([run('onboardingSelectedParakeetAdapterId'), renders()], ['cuda-1', 1]);
  render({ showVariantPicker: true, variants: VARIANTS, isBusy: true });
  assert.equal(options()[1].className, 'onboarding-radio-option is-disabled');
  assert.equal(options()[1].children[0].disabled, true);
  render({ showVariantPicker: true, variants: VARIANTS, setupDisabled: true });
  assert.equal(options()[1].children[0].disabled, true);
  render({});
  assert.equal(options().length, 0);
});

test('the Parakeet choice keeps its rows while a download reports, so the focus stays, and shows the choice that counts', () => {
  const { part, render } = step({ showVariantPicker: true, variants: VARIANTS });
  const rows = () => [...part('parakeet-variants').children];
  const [cpu, gpu] = rows();
  render({ showVariantPicker: true, variants: VARIANTS, isBusy: true, progress: RUNNING });
  // A click that the page did not take over does not stay on the screen.
  cpu.children[0].checked = false;
  gpu.children[0].checked = true;
  render({ showVariantPicker: true, variants: VARIANTS });
  assert.ok(rows()[0] === cpu && rows()[1] === gpu, 'the same rows');
  assert.deepEqual(rows().map((row) => [row.className, row.children[0].checked, row.children[0].disabled]),
    [['onboarding-radio-option is-selected', true, false], ['onboarding-radio-option', false, false]]);
  render({ showVariantPicker: true, variants: VARIANTS.map((variant) => ({ ...variant, selected: !variant.selected })) });
  assert.ok(rows()[1] === gpu && gpu.children[0].checked && !cpu.children[0].checked, 'the other choice, in the same rows');
  render({ showVariantPicker: true, variants: [VARIANTS[0], { ...VARIANTS[1], badge: 'Update driver' }] });
  assert.match(rows()[1].textContent, /Update driver/);
});

test('the setup buttons carry exactly what they will set up', () => {
  const plain = step();
  const setup = plain.part('parakeet-setup-btn');
  assert.deepEqual([setup.textContent, { ...setup.dataset }, setup.disabled],
    ['Set up Parakeet v3', { operation: 'install', adapterId: 'cpu-1', device: 'cpu' }, false]);
  const qwenSetup = plain.part('qwen-setup-btn');
  assert.deepEqual([qwenSetup.textContent, { ...qwenSetup.dataset }, qwenSetup.disabled],
    ['Set up Qwen3-ASR', { operation: 'install', modelId: 'q2' }, false]);
  const repair = { setupOperation: 'repair', setupButtonLabel: 'Repair', cancelButtonLabel: 'Cancelling…', setupDisabled: true };
  const { part } = step({ ...repair, selectedAdapterId: '', selectedDevice: '' }, { ...repair, selectedModelId: '' });
  assert.deepEqual([part('parakeet-setup-btn').textContent, { ...part('parakeet-setup-btn').dataset }], ['Repair', { operation: 'repair', adapterId: '', device: '' }]);
  assert.deepEqual([part('qwen-setup-btn').textContent, { ...part('qwen-setup-btn').dataset }], ['Repair', { operation: 'repair', modelId: 'qwen3-asr-0.6b' }]);
  const busy = { isBusy: true, canCancel: true };
  const stopping = { isBusy: true, canCancel: false };
  for (const engine of ['parakeet', 'qwen']) {
    assert.equal(part(`${engine}-setup-btn`).disabled, true, engine);
    assert.equal(part(`${engine}-cancel-btn`).textContent, 'Cancelling…', engine);
    const running = step(busy, busy).part;
    assert.deepEqual([running(`${engine}-setup-btn`).disabled, running(`${engine}-cancel-btn`).hidden, running(`${engine}-cancel-btn`).disabled],
      [true, false, false], engine);
    assert.equal(running(`${engine}-cancel-btn`).textContent, 'Cancel', engine);
    assert.equal(step(stopping, stopping).part(`${engine}-cancel-btn`).disabled, true, engine);
    assert.equal(plain.part(`${engine}-cancel-btn`).hidden, true, engine);
  }
});

test('both engines show a known progress and an unknown one', () => {
  const unknown = { ...RUNNING, percent: null, indeterminate: true, text: '' };
  for (const engine of ['parakeet', 'qwen']) {
    const { part, render } = step({ progress: RUNNING }, { progress: RUNNING });
    const read = () => [part(`${engine}-progress`).hidden, part(`${engine}-progress-bar`).style.width, part(`${engine}-progress-bar`).className,
      part(`${engine}-progress-track`).getAttribute('aria-valuenow'), part(`${engine}-progress-text`).textContent];
    assert.deepEqual(read(), [false, '40%', '', '40', 'Downloading…'], engine);
    render({ progress: unknown }, { progress: unknown });
    assert.deepEqual(read(), [false, '28%', 'is-indeterminate', null, ''], engine);
  }
});

test('the Qwen drawer shows its models, notes and errors', () => {
  const { part, renders, run } = step({}, { fitNote: 'Needs 4 GB.', errorText: 'Failed.' });
  const options = part('qwen-variants').children;
  assert.deepEqual(options.map((label) => [label.className, label.children[0].value, label.children[0].checked, label.children[0].disabled, label.textContent]), [
    ['onboarding-radio-option', 'q1', false, false, 'SmallFast.'],
    ['onboarding-radio-option is-selected', 'q2', true, false, 'LargeFitsBetter.'],
    ['onboarding-radio-option is-disabled', 'q3', false, true, 'HugeToo bigBest.'],
  ]);
  assert.deepEqual(part('qwen-variants').querySelectorAll('.onboarding-pill').map((pill) => pill.className), ['onboarding-pill is-accent', 'onboarding-pill is-warn']);
  const parts = ['fit-note', 'download-summary', 'error', 'progress', 'setup-btn', 'cancel-btn'];
  assert.deepEqual(visible(part, 'qwen', parts), ['fit-note', 'download-summary', 'error', 'setup-btn']);
  assert.deepEqual(['fit-note', 'download-summary', 'error'].map((name) => part(`qwen-${name}`).textContent), ['Needs 4 GB.', '1 GB', 'Failed.']);
  const ready = step({}, { anyReady: true, canSetup: false, downloadSummary: '' });
  assert.deepEqual(visible(ready.part, 'qwen', parts), []);
  assert.equal(run('onboardingSelectedQwenModelId'), 'q2');
  const small = options[0].children[0];
  small.fire('change');
  assert.equal(renders(), 0);
  small.checked = true;
  small.fire('change');
  assert.deepEqual([run('onboardingSelectedQwenModelId'), renders()], ['q1', 1]);
});

test('the Qwen models are replaced only when one of them changed, so the focus stays', () => {
  const { part, render } = step();
  const first = () => part('qwen-variants').children[0];
  const before = first();
  render({}, { fitNote: 'New note' });
  assert.ok(first() === before);
  for (const change of [{ selected: true }, { disabled: true }, { fitBadge: 'Fits' }, { detail: 'Other.' }]) {
    render({}, { variants: [QWEN.variants[0]] });
    const old = first();
    render({}, { variants: [{ ...QWEN.variants[0], ...change }] });
    assert.ok(first() !== old, JSON.stringify(change));
  }
});

test('the cards follow the chosen engine, and a running setup selects its own', () => {
  const state = ({ part, document, run }) => ['parakeet-v3', 'qwen3-asr'].map((engine) => {
    const card = document.querySelector(`#onboarding-step-transcription .onboarding-engine-card[data-engine="${engine}"]`);
    const trigger = part(engine === 'parakeet-v3' ? 'parakeet-trigger' : 'qwen-trigger');
    return `${card.className}|${trigger.disabled}`;
  }).concat(run('[onboardingSelectedEngineId, onboardingExpandedEngineId].join()'));
  const chosen = { onboardingSelectedEngineId: 'qwen3-asr', onboardingExpandedEngineId: 'parakeet' };
  assert.deepEqual(state(step({}, {}, chosen)), ['is-expanded|false', 'is-selected|false', 'qwen3-asr,parakeet']);
  assert.deepEqual(state(step({ isBusy: true }, {}, { ...chosen, onboardingExpandedEngineId: 'qwen3-asr' })), ['is-selected is-expanded|true', '|true', 'parakeet,parakeet']);
  assert.deepEqual(state(step({}, { isBusy: true })), ['|true', 'is-selected is-expanded|true', 'qwen3-asr,qwen3-asr']);
  assert.deepEqual(state(step()), ['|false', '|false', ',']);
});

test('without a Qwen view the step reads one itself, and without any it leaves the Qwen drawer alone', () => {
  const { page, part, run } = step();
  page.getOnboardingHardwareContext = () => 'hardware';
  page.getOnboardingQwenView = (context) => ({ ...QWEN, selectedModelId: '', fitNote: context });
  page.renderOnboardingTranscriptionStep(PARAKEET);
  assert.equal(part('qwen-fit-note').textContent, 'hardware');
  assert.equal(run('onboardingSelectedQwenModelId'), 'q2', 'the last model stays selected');
  page.getOnboardingQwenView = () => null;
  page.renderOnboardingTranscriptionStep(PARAKEET);
  assert.equal(part('qwen-fit-note').textContent, 'hardware');
  part('parakeet-variant-title').textContent = 'kept';
  page.renderOnboardingTranscriptionStep(null);
  assert.equal(part('parakeet-variant-title').textContent, 'kept');
});

test('the step renders on a page that lacks its elements', () => {
  const ids = [];
  const probe = step();
  const { getElementById } = probe.document;
  probe.document.getElementById = (id) => { ids.push(id); return getElementById(id); };
  probe.render({}, {});
  assert.ok(ids.length > 25);
  assert.doesNotThrow(() => step({ showVariantPicker: true, variants: VARIANTS }, {}, { missing: ids }));
});
