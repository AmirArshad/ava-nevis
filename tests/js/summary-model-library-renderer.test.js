const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { readAppSource, readRendererFile, readStyles } = require('./renderer-source-helpers');
const { formatAiAddonProgressText } = require('../../src/renderer/formatters');
const {
  getIpcErrorMessage,
  getRetiredSummaryModelNotice,
  isRetiredSummaryRuntimeRepairOffered,
  isSetupCancelError,
  resolveAiAddonSetupOutcome,
} = require('../../src/renderer/ai-addon-ui-helpers');
const { facts, part, runtimePart } = require('./download-facts-fixtures');

// A Mac has sentences of its own, and these tests are about the others, wherever they run.
Object.defineProperty(globalThis.navigator, 'platform', { value: 'Linux x86_64', configurable: true });

const source = readAppSource();
/** The facts main sends for a model download of these sizes; a size of 0 is a part that is not downloaded. */
const downloadOf = (modelBytes, runtimeBytes = 0) => facts({
  totalBytes: modelBytes + runtimeBytes,
  parts: [...(modelBytes ? [part({ bytes: modelBytes })] : []), ...(runtimeBytes ? [runtimePart({ bytes: runtimeBytes })] : [])],
});
const libraryFile = readRendererFile('summary-model-library.js');
/** The model library, then the add-on settings from the Chat eligibility up to `next`. */
function librarySource(next) {
  const start = source.indexOf('async function refreshChatEligibility(');
  const end = source.indexOf(next, start);
  assert.ok(start >= 0 && end > start, next);
  return `${libraryFile}\n${source.slice(start, end)}`;
}
const helpers = source.slice(source.indexOf('function summaryLibrary()'), source.indexOf('function renderSummaryModelLibrary('));
const requireSetupSuccessSource = source.slice(
  source.indexOf('function requireAiAddonSetupSuccess('),
  source.indexOf('async function withAiAddonSetupAction('),
);
const cancelSetupSource = source.slice(
  source.indexOf('async function cancelAiAddonSetup('),
  source.indexOf('async function refreshAiAddonSettings('),
);
const setupOutcomeGlobals = { getIpcErrorMessage, isSetupCancelError, resolveAiAddonSetupOutcome };

// Same shape as main's setup-summary-model result: the add-on status, with the outcome of this run on it.
function makeSummaryStatus({ modelId, status = 'ready', error = null, setupOutcome = { state: 'ready', modelId, message: '' } }) {
  const ready = status === 'ready';
  return {
    features: { summary: { modelId, status, setupComplete: ready, error } },
    summaryLibrary: {
      defaultModelId: ready ? modelId : null,
      models: [{ modelId, installed: ready, setupComplete: ready, status, error, runtimeOutdated: false }],
    },
    setupOutcome,
  };
}

function libraryContext(globals) {
  return vm.createContext({
    // The nodes of the download block have their own tests, on the real page.
    syncSummaryDownloadFacts: () => [],
    // Details have their own tests, on the real page.
    setErrorDetailsAfter() {},
    resolveDownloadsIndicatorModelLabel: () => '',
    describeFeatureReason: () => ({ message: '', details: '' }),
    isDownloadStarted: () => false, getStartedDownloadKey: (engine, modelId) => `${engine}:${modelId}`,
    forgetStartedDownload() {}, clearResolvedDownloadFailures() {},
    ...globals,
    window: {
      ...globals.window,
      summaryLanguageHelpers: require('../../src/renderer/summary-language-helpers'),
      downloadFactsHelpers: require('../../src/renderer/download-facts-helpers'),
      formatters: require('../../src/renderer/formatters'),
      errorMessageHelpers: require('../../src/renderer/error-message-helpers'),
      aiAddonErrorHelpers: require('../../src/renderer/ai-addon-error-helpers'),
      aiAddonUiHelpers: require('../../src/renderer/ai-addon-ui-helpers'),
    },
  });
}

const context = libraryContext({ getRetiredSummaryModelNotice, isRetiredSummaryRuntimeRepairOffered, aiAddonStatusSnapshot: null });
vm.runInContext(helpers, context);

test('model choices include only installed, checked, ready models', () => {
  const library = { defaultModelId: 'a', models: [
    { modelId: 'a', modelName: 'First', installed: true, setupComplete: true, status: 'ready' },
    { modelId: 'b', installed: true, setupComplete: false, status: 'error' },
    { modelId: 'c', installed: false, setupComplete: true, status: 'ready' },
  ] };
  assert.deepEqual(Array.from(context.usableSummaryModels(library), (model) => model.modelId), ['a']);
  assert.equal(context.summaryModelName('a', library), 'First');
  assert.equal(context.summaryModelName('removed', library), 'removed');
  assert.equal(context.usableSummaryModels({ models: [] }).length, 0);
});

test('partial removal stays in managed storage and blocked models cannot be selected', () => {
  assert.equal(context.summaryModelHasFiles({ installed: false, installedBytes: 42 }), true);
  assert.equal(context.summaryModelHasFiles({ installed: false, error: 'Removal is incomplete. Retry removal.' }), true);
  assert.equal(context.summaryModelHasFiles({ installed: false, installedBytes: 0 }), false);
  const library = { models: [{ modelId: 'a', installed: true, setupComplete: true, status: 'ready', fit: { status: 'needs_more_memory', blocked: true } }] };
  assert.equal(context.usableSummaryModels(library).length, 0);
  assert.equal(context.summaryFitLabel('unknown'), 'Couldn’t check memory');
});

test('usableSummaryModels keeps an outdated model that has no reachable Repair', () => {
  const library = {
    models: [
      { modelId: 'repairable', installed: true, setupComplete: true, status: 'ready', runtimeOutdated: true, repairAvailable: true },
      { modelId: 'retired', installed: true, setupComplete: true, status: 'ready', runtimeOutdated: true, retired: true },
      { modelId: 'cannot-upgrade', installed: true, setupComplete: true, status: 'ready', runtimeOutdated: true, repairAvailable: false },
    ],
  };
  assert.deepEqual(
    Array.from(context.usableSummaryModels(library), (model) => model.modelId),
    ['retired', 'cannot-upgrade'],
  );
});

test('replacement dialog uses modal structure, traps keyboard focus, and restores it on cancel', async () => {
  const makeElement = (tag) => ({ tag, children: [], attributes: {}, append(...items) { this.children.push(...items); }, appendChild(item) { this.children.push(item); }, setAttribute(k, v) { this.attributes[k] = v; }, remove() { this.removed = true; }, focus() { document.activeElement = this; } });
  const prior = makeElement('button'); prior.isConnected = true;
  const document = { activeElement: prior, body: makeElement('body'), createElement: makeElement };
  const dialogSource = libraryFile.slice(libraryFile.indexOf('function chooseSummaryReplacement('));
  const ctx = libraryContext({ getRetiredSummaryModelNotice, isRetiredSummaryRuntimeRepairOffered, document, formatBytes: () => '1 GB', Option: function Option(name, value) { this.text = name; this.value = value; } });
  // The dialog only needs the native select's add method in addition to ordinary elements.
  document.createElement = (tag) => { const element = makeElement(tag); if (tag === 'select') element.add = (item) => element.children.push(item); return element; };
  vm.runInContext(dialogSource, ctx);
  const pending = ctx.chooseSummaryReplacement({ modelName: 'First', reclaimableBytes: 1 }, [{ modelName: 'Second', modelId: 'b' }]);
  const overlay = document.body.children[0];
  const dialog = overlay.children[0];
  const [header, body, actions] = dialog.children;
  assert.equal(header.className, 'modal-header');
  assert.equal(header.children[0].tag, 'h2');
  assert.equal(header.children[0].textContent, 'Remove model');
  assert.equal(body.className, 'modal-body');
  const [, field] = body.children;
  assert.equal(field.className, 'ai-addon-field');
  const [label, select] = field.children;
  assert.equal(label.tag, 'label');
  assert.equal(actions.className, 'modal-actions');
  const [cancel, remove] = actions.children;
  assert.equal(cancel.type, 'button');
  assert.equal(remove.type, 'button');
  assert.equal(document.activeElement, select);
  let prevented = false;
  overlay.onkeydown({ key: 'Tab', shiftKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(document.activeElement, remove);
  cancel.onclick();
  assert.equal(await pending, null);
  assert.equal(document.activeElement, prior);
});

test('model controls are present once and summary model precedes language', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../src/renderer/index.html'), 'utf8');
  for (const id of ['summary-model-library', 'summary-model-select', 'chat-model-select', 'chat-manage-models']) {
    assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, id);
  }
  assert.ok(html.indexOf('id="summary-model-select"') < html.indexOf('id="summary-transcript-language"'));
  assert.match(html, /id="chat-model-label" class="chat-composer-model-label"/);
  assert.doesNotMatch(html, /id="chat-model-label" class="chat-model-pill"/);
  assert.match(html, /Gemma 4/);
  assert.match(html, /Inkling 2 Mini/);
});

test('available library cards show plain fit badges and button hierarchy without raw enum strings', () => {
  const elements = [];
  const makeElement = (tag) => ({
    tag, className: '', children: [], hidden: false, textContent: '', dataset: {},
    appendChild(child) { this.children.push(child); }, replaceChildren() { this.children = []; },
    setAttribute() {}, addEventListener() {},
  });
  const container = makeElement('div');
  const document = {
    createElement: (tag) => { const e = makeElement(tag); elements.push(e); return e; },
    getElementById: (id) => id === 'summary-model-library' ? container : null,
  };
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document,
    aiAddonDownloadState: { summary: { active: false } },
    chatState: { modelState: {} },
    formatBytes: (n) => `${n} B`,
    usableSummaryModels: (lib) => (lib?.models || []).filter((m) => m.installed && m.setupComplete && m.status === 'ready'),
  });
  vm.runInContext(source.slice(source.indexOf('function summaryModelNeedsRepair('), source.indexOf('function chooseSummaryReplacement(')), ctx);
  ctx.renderSummaryModelLibrary({
    defaultModelId: 'a',
    models: [
      { modelId: 'a', modelName: 'Installed Model', installed: true, setupComplete: true, status: 'ready', installedBytes: 10, fit: { status: 'fits' } },
      { modelId: 'b', modelName: 'Available Fit', tier: 'compact', installed: false, setupComplete: false, status: 'notConfigured', downloadBytes: 20, fit: { status: 'fits' } },
      { modelId: 'c', modelName: 'Gated Model', tier: 'high-capability', installed: false, setupComplete: false, status: 'unsupported', downloadBytes: 30, fit: { status: 'unavailable', blocked: true, reason: 'Not available on macOS yet.' } },
    ],
  });
  const texts = elements.map((el) => el.textContent);
  assert.ok(texts.includes('Fits'));
  assert.ok(texts.includes('Unavailable'));
  assert.equal(texts.includes('notConfigured'), false);
  assert.equal(texts.includes('unsupported'), false);
  assert.deepEqual(elements.filter((el) => String(el.className || '').includes('summary-library-tier-heading')).map((el) => el.textContent), ['Compact', 'Large']);
  const downloadBtn = elements.find((el) => el.tag === 'button' && el.textContent === 'Download');
  const removeBtn = elements.find((el) => el.tag === 'button' && el.textContent === 'Remove model');
  assert.match(downloadBtn.className, /\bbtn-primary\b/);
  assert.match(removeBtn.className, /\bbtn-danger\b/);
});


test('advisory memory fit permits selection and confirmation separates download and storage', () => {
  const advisory = { modelId: 'a', modelName: 'A', installed: true, setupComplete: true, status: 'ready', fit: { status: 'needs_more_memory', blocked: false } };
  assert.equal(context.usableSummaryModels({ models: [advisory] }).length, 1);
  assert.equal(context.summaryFitLabel('runtime_needed'), 'Setup needed');
  assert.equal(context.summaryFitLabel('unavailable'), 'Unavailable');
  context.formatBytes = (value) => `${value} bytes`;
  const text = context.summaryDownloadConfirmation({ modelName: 'A', downloadFacts: facts(), peakFreeBytes: 30 }, { availableBytes: 20 });
  assert.match(text, /^Model download: 1\.01 GB \(1,006,809,760 bytes\)$/m);
  assert.match(text, /^Runtime download: 10 MB \(10,014,052 bytes\)$/m);
  assert.match(text, /^Total additional download: 1\.02 GB \(1,016,823,812 bytes\)$/m);
  assert.match(text, /Free another 10 B before setup\./);

  const unknown = context.summaryDownloadConfirmation({ modelName: 'A', downloadBytes: 10, additionalDownloadBytes: 15 }, {});
  assert.match(unknown, /^Model download: size unavailable$/m);
  assert.match(unknown, /^Total additional download: size unavailable$/m);
  assert.doesNotMatch(unknown, /Runtime download|\b1[05] bytes/);

  // Shortfalls just above a step must round up so freeing what is named is always enough.
  const base = context.window.formatters.formatBytes(1000) === '1 KB' ? 1000 : 1024;
  const parse = (label) => {
    const [, amount, unit] = label.match(/^(\d+(?:\.\d+)?)\s+(B|KB|MB|GB|TB)$/);
    return Number(amount) * (base ** ['B', 'KB', 'MB', 'GB', 'TB'].indexOf(unit));
  };
  const shortfall = 1024 ** 3 + 1;
  const confirmShortfall = context.summaryDownloadConfirmation(
    { modelName: 'A', downloadFacts: facts(), peakFreeBytes: shortfall },
    { availableBytes: 0 },
  );
  const confirmMatch = confirmShortfall.match(/Free another (\d+(?:\.\d+)?\s+(?:B|KB|MB|GB|TB)) before setup\./);
  assert.ok(confirmMatch, confirmShortfall);
  assert.ok(parse(confirmMatch[1]) >= shortfall, `${confirmMatch[1]} is less than ${shortfall}`);
});

test('active setup card shows progress and cancellation only until terminal state', async () => {
  const elements = [];
  const makeElement = (tag) => ({ tag, children: [], hidden: false, textContent: '', appendChild(child) { this.children.push(child); }, replaceChildren() { this.children = []; }, setAttribute() {}, addEventListener(type, fn) { this[type] = fn; } });
  const container = makeElement('div');
  const document = { createElement: (tag) => { const e = makeElement(tag); elements.push(e); return e; }, getElementById: (id) => id === 'summary-model-library' ? container : null };
  let cancelled = 0;
  const state = { active: true, terminal: false, cancelling: false, modelId: 'a', percent: 45, message: 'Downloading' };
  const ctx = libraryContext({ getRetiredSummaryModelNotice, isRetiredSummaryRuntimeRepairOffered, document, aiAddonDownloadState: { summary: state }, chatState: { modelState: {} }, formatBytes: (n) => `${n} bytes`, setAiAddonProgressState: (_feature, patch) => Object.assign(state, patch), window: { electronAPI: { cancelSummaryModelSetup: async () => { cancelled += 1; return { canceled: true }; } } } });
  vm.runInContext(cancelSetupSource, ctx);
  vm.runInContext(source.slice(source.indexOf('function summaryModelNeedsRepair('), source.indexOf('function chooseSummaryReplacement(')), ctx);
  const library = { models: [{ modelId: 'a', modelName: 'A', status: 'notConfigured', fit: { status: 'unknown' } }] };
  ctx.renderSummaryModelLibrary(library);
  assert.ok(elements.some((el) => el.textContent === 'Downloading · 45%'));
  const cancel = elements.find((el) => el.textContent === 'Pause');
  assert.ok(cancel);
  await cancel.click();
  assert.equal(cancelled, 1);
  assert.equal(state.cancelling, true);
  elements.length = 0;
  Object.assign(state, { terminal: true, cancelling: false, message: 'Ready' });
  ctx.renderSummaryModelLibrary(library);
  assert.equal(elements.some((el) => el.textContent === 'Pause'), false);
});

test('incomplete removal offers retry and reports remaining bytes', () => {
  const elements = [];
  const makeElement = () => ({ children: [], textContent: '', appendChild(child) { this.children.push(child); }, replaceChildren() { this.children = []; }, setAttribute() {}, addEventListener(type, fn) { this[type] = fn; } });
  const container = makeElement();
  const document = { createElement: () => { const e = makeElement(); elements.push(e); return e; }, getElementById: (id) => id === 'summary-model-library' ? container : null };
  const ctx = libraryContext({ getRetiredSummaryModelNotice, isRetiredSummaryRuntimeRepairOffered, document, aiAddonDownloadState: { summary: { active: false } }, chatState: { modelState: {} }, formatBytes: (n) => `${n} bytes`, usableSummaryModels: () => [] });
  vm.runInContext(source.slice(source.indexOf('function summaryModelNeedsRepair('), source.indexOf('function chooseSummaryReplacement(')), ctx);
  ctx.renderSummaryModelLibrary({ models: [{ modelId: 'a', modelName: 'A', status: 'error', removalPending: true, residualBytes: 20, fit: { status: 'unknown' } }] });
  assert.ok(elements.some((el) => el.textContent === 'Retry removal'));
  assert.ok(elements.some((el) => el.textContent === '20 bytes left after removal'));
});

test('in-place progress updates preserve Cancel button node, hide legacy summary progress, and display language capabilities', async () => {
  function makeDomElement(tag = 'div') {
    return {
      tag,
      className: '',
      children: [],
      dataset: {},
      style: {},
      hidden: false,
      disabled: false,
      textContent: '',
      classList: { toggle() {}, add() {}, remove() {} },
      get firstChild() { return this.children[0] || null; },
      appendChild(child) { this.children.push(child); return child; },
      insertBefore(child, ref) {
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      },
      replaceChildren(...items) { this.children = [...items]; },
      remove() { this.removed = true; },
      setAttribute() {},
      addEventListener(type, fn) { this[type] = fn; },
      matchesClass(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : sel;
        return this.className.split(/\s+/).includes(cls);
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const child of node.children || []) {
            if (sel === 'button' ? child.tag === 'button' : child.matchesClass?.(sel)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
  }
  const byId = {
    'summary-model-library': makeDomElement('div'),
    'summary-progress': makeDomElement('div'),
    'cancel-summary-btn': makeDomElement('button'),
    'summary-addon-card': makeDomElement('div'),
    'summary-status-badge': makeDomElement('span'),
    'ai-addons-status-badge': makeDomElement('span'),
    'summary-profile-select': makeDomElement('select'),
    'summary-status-text': makeDomElement('p'),
    'setup-summary-btn': makeDomElement('button'),
    'validate-summary-btn': makeDomElement('button'),
    'remove-summary-btn': makeDomElement('button'),
    'summary-footprint': makeDomElement('div'),
  };
  const legacyActions = makeDomElement('div');
  legacyActions.appendChild(byId['setup-summary-btn']);
  byId['setup-summary-btn'].parentElement = legacyActions;

  const library = {
    defaultModelId: 'gemma-4-e4b',
    models: [
      {
        modelId: 'gemma-4-e4b',
        modelName: 'Gemma 4 E4B',
        description: 'Follow-ups.',
        installed: true,
        setupComplete: true,
        status: 'ready',
        languageSupport: 'english', languagePolicy: { languages: ['en'], names: { en: 'English' } },
        fit: { status: 'fits' },
      },
      {
        modelId: 'qwen3.5-9b-q4-k-m',
        modelName: 'Qwen3.5 9B',
        description: 'Everyday choice.',
        installed: false,
        setupComplete: false,
        status: 'notConfigured',
        languageSupport: 'many', languagePolicy: { languages: ['en', 'es'], names: { en: 'English', es: 'Spanish' } },
        fit: { status: 'fits' },
      },
    ],
  };
  const state = { active: true, terminal: false, cancelling: false, modelId: 'qwen3.5-9b-q4-k-m', percent: 10, message: 'Downloading' };
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document: {
      createElement: (tag) => makeDomElement(tag),
      getElementById: (id) => byId[id] || null,
    },
    aiAddonDownloadState: { summary: state, diarization: { active: false } },
    aiAddonStatusSnapshot: { summaryLibrary: library },
    chatState: { modelState: {}, activeThread: null, pendingModelId: null },
    formatBytes: (n) => `${n} B`,
    DEFAULT_SUMMARY_PROFILE: 'balanced',
    isAiAddonSetupLockingControls: ({ progressActive }) => Boolean(progressActive),
    resolveAiAddonsHeaderStatus: require('../../src/renderer/ai-addon-ui-helpers').resolveAiAddonsHeaderStatus,
    ...setupOutcomeGlobals,
    setStatusBadge: (el, status) => { if (el) el.textContent = status; },
    buildAiAddonControlState: () => ({ canConfigure: false }),
    loadSettings: () => ({ summaryProfile: 'balanced' }),
    applyAiAddonButtonState: () => {},
    getSummarySetupButtonLabel: () => 'Enable',
    getAiAddonValidateButtonLabel: () => 'Check',
    getAiAddonRemoveButtonLabel: () => 'Remove',
    getSummarySetupMessage: () => '',
    isAiAddonTerminalStatus: () => false,
    updateSummaryFootprint: () => {},
    updateAiAddonFootprintWarning: () => {},
    updateSummaryGenerationButtons: () => {},
    summaryFactsMeeting: null,
    openSettingsAtSummaryAddon: () => {},
    renderChatOnboardingAndComposer: () => {},
    window: { electronAPI: { cancelSummaryModelSetup: async () => {} } },
  });
  vm.runInContext(
    source.slice(source.indexOf('function renderAiAddonProgress('), source.indexOf('const aiAddonProgressHideTimers'))
    + '\n'
    + librarySource('async function refreshAiAddonSettings('),
    ctx,
  );
  ctx.renderSummaryModelLibrary(library);
  const cancelBtnBefore = byId['summary-model-library'].querySelector('.summary-library-cancel-btn');
  assert.ok(cancelBtnBefore);
  assert.equal(byId['summary-progress'].hidden, true);
  assert.equal(byId['cancel-summary-btn'].hidden, true);
  assert.equal(legacyActions.hidden, true);
  const facts = byId['summary-model-library'].querySelectorAll('.summary-library-model-storage').map((el) => el.textContent);
  assert.ok(facts.some((text) => text.includes('Best in English')), facts.join(' | '));
  assert.ok(facts.some((text) => text.includes('Many languages')), facts.join(' | '));

  ctx.setAiAddonProgressState('summary', { percent: 65, message: 'Downloading weights' });
  const cancelBtnAfter = byId['summary-model-library'].querySelector('.summary-library-cancel-btn');
  assert.equal(cancelBtnAfter, cancelBtnBefore);
  assert.equal(byId['summary-model-library'].querySelector('.progress-text').textContent, 'Downloading weights · 65%');
  assert.equal(byId['summary-progress'].style.display, 'none');

  // When setup finishes and a usable library model is ready, badges and profile select reflect summaryLibrary.
  ctx.setAiAddonProgressState('summary', { active: false, terminal: false });
  ctx.updateAiAddonSettings({
    summaryLibrary: library,
    features: { summary: { status: 'notConfigured' } },
  });
  assert.equal(byId['summary-status-badge'].textContent, 'ready');
  assert.equal(byId['ai-addons-status-badge'].textContent, 'ready');
  assert.equal(byId['summary-profile-select'].disabled, false);
});

test('renderChatModelChoice implements 0/1/2+ usable model UX without duplicate default entries', async () => {
  function makeControl(tag) {
    return { tag, hidden: false, disabled: false, textContent: '', value: '', children: [], add(o) { this.children.push(o); }, replaceChildren(...items) { this.children = [...items]; } };
  }
  const els = {
    'chat-model-select': makeControl('select'),
    'chat-model-label': makeControl('span'),
    'chat-manage-models': makeControl('button'),
  };
  let library = { defaultModelId: null, models: [] };
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document: { getElementById: (id) => els[id] || null },
    Option: function Option(text, value) { this.text = text; this.value = value; },
    aiAddonStatusSnapshot: null,
    chatState: { activeThread: null, pendingModelId: null, sending: false },
    chatThreadDetailPending: () => false,
    openSettingsAtSummaryAddon: () => {},
    renderChatOnboardingAndComposer: () => {},
  });
  vm.runInContext(
    source.slice(source.indexOf('function summaryLibrary()'), source.indexOf('function formatSummaryModelStateBadge('))
    + '\n'
    + source.slice(source.indexOf('function renderChatModelChoice('), source.indexOf('function updateAiAddonSettings(')),
    ctx,
  );

  // 0 usable models
  ctx.aiAddonStatusSnapshot = { summaryLibrary: library };
  ctx.renderChatModelChoice();
  assert.equal(els['chat-model-select'].hidden, true);
  assert.equal(els['chat-model-label'].hidden, true);
  assert.equal(els['chat-manage-models'].hidden, false);
  assert.equal(els['chat-manage-models'].textContent, 'Set up Summaries & Chat');

  // 1 usable model
  library = { defaultModelId: 'a', models: [{ modelId: 'a', modelName: 'Qwen3.5 9B', installed: true, setupComplete: true, status: 'ready' }] };
  ctx.aiAddonStatusSnapshot = { summaryLibrary: library };
  ctx.renderChatModelChoice();
  assert.equal(els['chat-model-select'].hidden, true);
  assert.equal(els['chat-model-label'].hidden, false);
  assert.equal(els['chat-model-label'].textContent, 'Qwen3.5 9B');

  // 2+ usable models: no duplicate default entry
  library = {
    defaultModelId: 'a',
    models: [
      { modelId: 'a', modelName: 'Qwen3.5 9B', installed: true, setupComplete: true, status: 'ready' },
      { modelId: 'b', modelName: 'Gemma 4 E4B', installed: true, setupComplete: true, status: 'ready' },
    ],
  };
  ctx.aiAddonStatusSnapshot = { summaryLibrary: library };
  ctx.renderChatModelChoice();
  assert.equal(els['chat-model-select'].hidden, false);
  assert.equal(els['chat-model-label'].hidden, true);
  assert.deepEqual(els['chat-model-select'].children.map((o) => [o.text, o.value]), [
    ['Qwen3.5 9B · Main', ''],
    ['Gemma 4 E4B', 'b'],
  ]);

  // A change that fails is told in plain words, by the function that keeps the raw text behind Details.
  const failures = [];
  const failure = new Error("Error invoking remote method 'chat-thread-update-model': Error: EBUSY: C:\\Users\\Someone\\threads.json");
  ctx.showChatFailure = (error, sentence) => failures.push([error, sentence]);
  ctx.window = { electronAPI: { updateChatThreadModel: async () => { throw failure; } } };
  ctx.chatState.activeThread = { id: 't', modelId: null };
  els['chat-model-select'].value = 'b';
  await els['chat-model-select'].onchange();
  ctx.chatState.activeThread = { id: 't', modelId: 'removed' };
  ctx.renderChatModelChoice();
  await new Promise(setImmediate);
  assert.deepEqual(failures, [
    [failure, 'The model could not be changed. Try again.'],
    [failure, 'This chat’s model could not be changed. Choose one in Chat.'],
  ]);
});

test('device check refreshes all model measurements and remains separate from setup validation', async () => {
  const elements = [];
  const makeElement = (tag) => ({ tag, children: [], dataset: {}, textContent: '', appendChild(child) { this.children.push(child); }, replaceChildren() { this.children = []; }, setAttribute() {}, addEventListener(type, fn) { this[type] = fn; } });
  const container = makeElement('div');
  const document = { createElement: (tag) => { const el = makeElement(tag); elements.push(el); return el; }, getElementById: (id) => id === 'summary-model-library' ? container : null };
  const model = { modelId: 'a', modelName: 'A', fit: { memoryType: 'graphics memory', totalMemoryBytes: 8, availableMemoryBytes: 4, workingMemoryBytes: 6, systemTotalBytes: 32, systemAvailableBytes: 20, systemRecommendedBytes: 16, reason: 'Not enough free graphics memory.' }, storageFit: { availableBytes: 10, requiredBytes: 12, blocked: true, reason: 'Free 2 bytes and check again.' } };
  const status = { summaryLibrary: { models: [model] } };
  let options;
  let updated;
  const ctx = libraryContext({ getRetiredSummaryModelNotice, isRetiredSummaryRuntimeRepairOffered, document, aiAddonDownloadState: { summary: { active: false } }, chatState: { modelState: {} }, formatBytes: (n) => `${n} B`, window: { electronAPI: { getAiAddonStatus: async (value) => { options = value; return status; } } }, updateAiAddonSettings: (value) => { updated = value; }, updateHomeAiAddonCTA() {}, showAppToast() {} });
  vm.runInContext(source.slice(source.indexOf('function summaryModelNeedsRepair('), source.indexOf('function chooseSummaryReplacement(')), ctx);
  ctx.renderSummaryModelLibrary(status.summaryLibrary);
  assert.equal(elements.some((el) => /System RAM —/.test(el.textContent)), false);
  assert.ok(elements.some((el) => el.textContent === 'Free 2 bytes and check again.'));
  assert.equal(elements.find((el) => el.textContent === 'Download').disabled, true);
  await elements.find((el) => el.textContent === 'Check this computer').click();
  ctx.renderSummaryModelLibrary(status.summaryLibrary);
  assert.ok(elements.some((el) => /Last check of this computer ·.*Not enough free graphics memory/.test(el.textContent)));
  assert.ok(elements.some((el) => /Graphics memory — 8 B total, 4 B free, 6 B recommended/.test(el.textContent)));
  assert.ok(elements.some((el) => /System RAM — 32 B total, 20 B free, 16 B recommended/.test(el.textContent)));
  assert.ok(elements.some((el) => /Storage — 10 B available, 12 B needed/.test(el.textContent)));
  assert.equal(options.checkDevice, true);
  assert.equal(options.includeStorageSizes, false);
  assert.equal(updated, status);
});

test('device check survives a passive rerender and uses model-specific storage', async () => {
  const elements = [];
  const makeElement = (tag) => ({ tag, children: [], dataset: {}, textContent: '', appendChild(child) { this.children.push(child); }, replaceChildren() { this.children = []; }, setAttribute() {}, addEventListener(type, fn) { this[type] = fn; } });
  const container = makeElement('div');
  const findById = (node, id) => {
    if (!node) return null;
    if (node.id === id) return node;
    for (const child of node.children || []) {
      const hit = findById(child, id);
      if (hit) return hit;
    }
    return null;
  };
  const document = { createElement: (tag) => { const el = makeElement(tag); elements.push(el); return el; }, getElementById: (id) => id === 'summary-model-library' ? container : findById(container, id) };
  let resolveCheck;
  let calls = 0;
  const model = { modelId: 'mac', modelName: 'Mac', peakFreeBytes: 20, fit: { memoryType: 'unified memory', totalMemoryBytes: 32, systemAvailableBytes: 12, reason: 'Device check explanation.' }, storageFit: { availableBytes: 30, requiredBytes: 20, blocked: false } };
  const library = { availableBytes: 1, models: [model] };
  const ctx = libraryContext({ getRetiredSummaryModelNotice, isRetiredSummaryRuntimeRepairOffered, document, aiAddonDownloadState: { summary: { active: false } }, chatState: { modelState: {} }, formatBytes: (n) => `${n} B`, window: { electronAPI: { getAiAddonStatus: () => { calls++; return new Promise((resolve) => { resolveCheck = resolve; }); } } }, updateAiAddonSettings: (status) => ctx.renderSummaryModelLibrary(status.summaryLibrary), updateHomeAiAddonCTA() {}, showAppToast() {} });
  vm.runInContext(source.slice(source.indexOf('function summaryModelNeedsRepair('), source.indexOf('function chooseSummaryReplacement(')), ctx);
  ctx.renderSummaryModelLibrary(library);
  assert.equal(elements.find((el) => el.textContent === 'Download').disabled, false);
  const pending = document.getElementById('summary-check-device').click();
  ctx.renderSummaryModelLibrary(library);
  const current = document.getElementById('summary-check-device');
  assert.equal(current.disabled, true);
  await current.click();
  assert.equal(calls, 1);
  resolveCheck({ summaryLibrary: library });
  await pending;
  assert.equal(document.getElementById('summary-check-device').disabled, false);
  assert.ok(elements.some((el) => /Last check of this computer · Unified memory — 32 B total, 12 B free.*Device check explanation/.test(el.textContent)));
  assert.equal(elements.some((el) => /Last check of this computer ·.*System RAM —/.test(el.textContent)), false);
});

test('rerender after device check reflects live storageFit and confirmation falls back when requiredBytes is 0', async () => {
  const elements = [];
  const makeElement = (tag) => ({ tag, children: [], dataset: {}, textContent: '', appendChild(child) { this.children.push(child); }, replaceChildren() { this.children = []; }, setAttribute() {}, addEventListener(type, fn) { this[type] = fn; } });
  const container = makeElement('div');
  const document = { createElement: (tag) => { const el = makeElement(tag); elements.push(el); return el; }, getElementById: (id) => id === 'summary-model-library' ? container : null };
  const initialModel = { modelId: 'a', modelName: 'A', fit: { memoryType: 'unified memory', totalMemoryBytes: 32, systemAvailableBytes: 16 }, storageFit: { availableBytes: 10, requiredBytes: 20, blocked: true, reason: 'Free 10 B.' } };
  const installedModel = { modelId: 'a', modelName: 'A', installed: true, setupComplete: true, status: 'ready', fit: initialModel.fit, storageFit: { availableBytes: null, requiredBytes: 0, blocked: false, reason: null } };
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document,
    aiAddonDownloadState: { summary: { active: false } },
    chatState: { modelState: {} },
    formatBytes: (n) => `${n} B`,
    usableSummaryModels: (lib) => (lib?.models || []).filter((item) => item.installed && item.setupComplete),
    window: { electronAPI: { getAiAddonStatus: async () => ({ summaryLibrary: { availableBytes: 50, models: [initialModel] } }) } },
    updateAiAddonSettings: (status) => ctx.renderSummaryModelLibrary(status.summaryLibrary),
    updateHomeAiAddonCTA() {},
    showAppToast() {},
  });
  vm.runInContext(source.slice(source.indexOf('function summaryModelNeedsRepair('), source.indexOf('function chooseSummaryReplacement(')), ctx);
  ctx.renderSummaryModelLibrary({ availableBytes: 50, models: [initialModel] });
  await elements.find((el) => el.textContent === 'Check this computer').click();
  elements.length = 0;
  ctx.renderSummaryModelLibrary({ availableBytes: 50, models: [installedModel] });
  assert.ok(elements.some((el) => /Last check of this computer ·.*Setup needs no additional disk space/.test(el.textContent)));
  assert.equal(elements.some((el) => /Free 10 B\./.test(el.textContent)), false);
  const confirmText = ctx.summaryDownloadConfirmation(installedModel, { availableBytes: 50 });
  assert.match(confirmText, /Peak free space needed: 0 MB \(Available: 50 B\)/);
});

test('usableSummaryModels retains ready model blocked only by loaded Chat model while rejecting total VRAM shortfall', () => {
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    aiAddonStatusSnapshot: null,
    chatState: { modelState: { status: 'loaded', modelId: 'loaded-chat' } },
  });
  vm.runInContext(helpers, ctx);
  const library = {
    models: [
      {
        modelId: 'blocked-only-by-loaded',
        installed: true,
        setupComplete: true,
        status: 'ready',
        fit: {
          status: 'needs_more_memory',
          blocked: true,
          memoryType: 'graphics memory',
          minimumRuntimeBytes: 6,
          totalMemoryBytes: 8,
          availableMemoryBytes: 3,
        },
      },
      {
        modelId: 'vram-shortfall',
        installed: true,
        setupComplete: true,
        status: 'ready',
        fit: {
          status: 'needs_more_memory',
          blocked: true,
          memoryType: 'graphics memory',
          minimumRuntimeBytes: 10,
          totalMemoryBytes: 8,
          availableMemoryBytes: 3,
        },
      },
      {
        modelId: 'unified-blocked',
        installed: true,
        setupComplete: true,
        status: 'ready',
        fit: {
          status: 'needs_more_memory',
          blocked: true,
          memoryType: 'unified memory',
          minimumRuntimeBytes: 6,
          totalMemoryBytes: 8,
          availableMemoryBytes: 3,
        },
      },
    ],
  };
  assert.deepEqual(Array.from(ctx.usableSummaryModels(library), (model) => model.modelId), ['blocked-only-by-loaded']);
  ctx.chatState.modelState.status = 'unloaded';
  assert.deepEqual(ctx.usableSummaryModels(library), []);
});

test('syncSummaryRuntimeCheckingPoll schedules refresh on runtime_checking and stops once resolved', () => {
  const scheduled = [];
  const cleared = [];
  let nextId = 1;
  let refreshes = 0;
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    aiAddonStatusSnapshot: null,
    rendererQuitCommitted: false,
    setTimeout(fn, delay) {
      const handle = { id: nextId++, fn, delay, unrefCalled: false, unref() { this.unrefCalled = true; } };
      scheduled.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      cleared.push(handle.id);
    },
    refreshAiAddonSettings: async () => {
      refreshes += 1;
    },
  });
  vm.runInContext(helpers, ctx);

  const pendingStatus = { summaryLibrary: { models: [{ modelId: 'a', fit: { status: 'runtime_checking' } }] } };
  ctx.syncSummaryRuntimeCheckingPoll(pendingStatus);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 600);
  assert.equal(scheduled[0].unrefCalled, true);

  // Duplicate call while timer is active does not schedule another timer.
  ctx.syncSummaryRuntimeCheckingPoll(pendingStatus);
  assert.equal(scheduled.length, 1);

  // Firing timer invokes refreshAiAddonSettings and allows the next poll.
  scheduled[0].fn();
  assert.equal(refreshes, 1);

  // Pending status schedules again, and resolving clears the pending timer.
  ctx.syncSummaryRuntimeCheckingPoll(pendingStatus);
  assert.equal(scheduled.length, 2);
  ctx.syncSummaryRuntimeCheckingPoll({ summaryLibrary: { models: [{ modelId: 'a', fit: { status: 'fits' } }] } });
  assert.deepEqual(cleared, [2]);

  // Resolved status or quit state does not schedule.
  ctx.syncSummaryRuntimeCheckingPoll(null);
  ctx.rendererQuitCommitted = true;
  ctx.syncSummaryRuntimeCheckingPoll(pendingStatus);
  assert.equal(scheduled.length, 2);
});

test('retired library cards show No longer recommended badge, replacement text, conditional Repair, prioritize replacement, and migrate uninstalled Chat model choice', async () => {
  const elements = [];
  const makeElement = (tag = 'div') => ({
    tag,
    className: '',
    children: [],
    dataset: {},
    hidden: false,
    disabled: false,
    textContent: '',
    value: '',
    add(item) { this.children.push(item); },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...items) { this.children = [...items]; },
    setAttribute() {},
    addEventListener(type, fn) { this[type] = fn; },
  });
  const container = makeElement('div');
  const chatEls = {
    'summary-model-library': container,
    'chat-model-select': makeElement('select'),
    'chat-model-label': makeElement('span'),
    'chat-manage-models': makeElement('button'),
  };
  let replacementCandidates = null;
  const removedPayloads = [];
  const threadUpdates = [];
  const toasts = [];
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document: {
      createElement: (tag) => { const el = makeElement(tag); elements.push(el); return el; },
      getElementById: (id) => chatEls[id] || null,
    },
    Option: function Option(text, value) { this.text = text; this.value = value; },
    aiAddonDownloadState: { summary: { active: false } },
    aiAddonStatusSnapshot: null,
    chatState: { modelState: {}, activeThread: null, pendingModelId: null, sending: false },
    chatThreadDetailPending: () => false,
    formatBytes: (n) => `${n} B`,
    refreshAiAddonSettings: async () => {},
    refreshChatEligibility: async () => {},
    openSettingsAtSummaryAddon: () => {},
    renderChatOnboardingAndComposer: () => {},
    showAppToast: (msg) => { toasts.push(msg); },
    window: {
      confirm: () => true,
      electronAPI: {
        removeSummaryModel: async (payload) => { removedPayloads.push({ ...payload }); },
        updateChatThreadModel: async (payload) => {
          threadUpdates.push({ ...payload });
          return { thread: { id: payload.threadId, modelId: payload.modelId } };
        },
      },
    },
  });
  vm.runInContext(
    librarySource('function updateAiAddonSettings('),
    ctx,
  );
  ctx.chooseSummaryReplacement = (_model, others) => {
    replacementCandidates = others.map((item) => item.modelId);
    return others[0]?.modelId || null;
  };

  // 1. Retired error/installed card without verified weights renders "No longer recommended", names its replacement, omits Repair, and sorts Bonsai 2.5 first on Remove model.
  const retiredLibrary = {
    defaultModelId: 'bonsai-2-27b-q2-0',
    models: [
      {
        modelId: 'bonsai-2-27b-q2-0',
        modelName: 'Bonsai 2 27B',
        retired: true,
        replacedByModelId: 'bonsai-2.5-27b-q2-0',
        replacedByModelName: 'Bonsai 2.5 27B',
        installed: true,
        setupComplete: false,
        status: 'error',
        installedBytes: 100,
        reclaimableBytes: 100,
        fit: { status: 'fits' },
      },
      {
        modelId: 'gemma-4-e4b',
        modelName: 'Gemma 4 E4B',
        installed: true,
        setupComplete: true,
        status: 'ready',
        installedBytes: 50,
        fit: { status: 'fits' },
      },
      {
        modelId: 'bonsai-2.5-27b-q2-0',
        modelName: 'Bonsai 2.5 27B',
        installed: true,
        setupComplete: true,
        status: 'ready',
        installedBytes: 120,
        fit: { status: 'fits' },
      },
    ],
  };
  ctx.aiAddonStatusSnapshot = { summaryLibrary: retiredLibrary };
  ctx.renderSummaryModelLibrary(retiredLibrary);
  assert.ok(elements.some((el) => el.textContent === 'No longer recommended'));
  assert.ok(elements.some((el) => el.textContent === 'Suggested replacement: Bonsai 2.5 27B'));
  assert.equal(elements.some((el) => el.textContent === 'Repair'), false);
  // When a retired model has valid weights and an outdated runtime, runtime-only Repair is offered.
  elements.length = 0;
  retiredLibrary.models[0].modelWeightsValid = true;
  retiredLibrary.models[0].runtimeOutdated = true;
  ctx.renderSummaryModelLibrary(retiredLibrary);
  assert.ok(elements.some((el) => el.tag === 'button' && el.textContent === 'Repair'));
  const removeButtons = elements.filter((el) => el.tag === 'button' && el.textContent === 'Remove model');
  assert.equal(removeButtons.length, 3);
  await removeButtons[0].click();
  assert.deepEqual(toasts, []);
  assert.deepEqual(replacementCandidates, ['bonsai-2.5-27b-q2-0', 'gemma-4-e4b']);
  assert.deepEqual(removedPayloads, [{ modelId: 'bonsai-2-27b-q2-0', replacementModelId: 'bonsai-2.5-27b-q2-0' }]);

  // A retired record whose files are gone is never offered a download (its weights are
  // never downloaded again); it can only be removed.
  for (const status of ['error', 'notConfigured']) {
    elements.length = 0;
    removedPayloads.length = 0;
    const goneLibrary = {
      defaultModelId: 'bonsai-2.5-27b-q2-0',
      models: [
        { ...retiredLibrary.models[0], installed: false, installedBytes: 0, reclaimableBytes: 0, status, modelWeightsValid: false, runtimeOutdated: false },
        retiredLibrary.models[2],
      ],
    };
    ctx.renderSummaryModelLibrary(goneLibrary);
    const labels = elements.filter((el) => el.tag === 'button').map((el) => el.textContent);
    assert.equal(labels.includes('Retry download') || labels.includes('Download'), false, status);
    assert.equal(labels.filter((label) => label === 'Check setup').length, 1, `${status}: only the installed model offers Check setup`);
    const goneRemove = elements.filter((el) => el.tag === 'button' && el.textContent === 'Remove model');
    assert.equal(goneRemove.length, 2, status);
    // One with an error stands first, under Needs attention.
    await goneRemove[status === 'error' ? 0 : 1].click();
    assert.deepEqual(removedPayloads.map((payload) => payload.modelId), ['bonsai-2-27b-q2-0'], status);
  }

  // 2. Uninstalled Bonsai 2 27B Chat thread migrates to ready Bonsai 2.5 27B (and clears pendingModelId when Bonsai 2.5 is default).
  const activeLibrary = {
    defaultModelId: 'gemma-4-e4b',
    models: [
      {
        modelId: 'gemma-4-e4b',
        modelName: 'Gemma 4 E4B',
        installed: true,
        setupComplete: true,
        status: 'ready',
        fit: { status: 'fits' },
      },
      {
        modelId: 'bonsai-2.5-27b-q2-0',
        modelName: 'Bonsai 2.5 27B',
        installed: true,
        setupComplete: true,
        status: 'ready',
        fit: { status: 'fits' },
      },
    ],
  };
  ctx.aiAddonStatusSnapshot = { summaryLibrary: activeLibrary };
  ctx.chatState.activeThread = { id: 'thread-legacy', modelId: 'bonsai-2-27b-q2-0' };
  ctx.renderChatModelChoice();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(threadUpdates, [{ threadId: 'thread-legacy', modelId: 'bonsai-2.5-27b-q2-0' }]);
  assert.equal(ctx.chatState.activeThread.modelId, 'bonsai-2.5-27b-q2-0');
  assert.deepEqual(toasts, ['Bonsai 2 27B was replaced by Bonsai 2.5 27B.']);

  // When Bonsai 2.5 27B is the library default, pendingModelId migrates cleanly to null (default).
  activeLibrary.defaultModelId = 'bonsai-2.5-27b-q2-0';
  ctx.chatState.activeThread = null;
  ctx.chatState.pendingModelId = 'bonsai-2-27b-q2-0';
  ctx.renderChatModelChoice();
  assert.equal(ctx.chatState.pendingModelId, null);
});

test('canceling unload confirmation skips settings rerender, restores button focus, and prevents duplicate overlays', async () => {
  const elements = [];
  let activeElement = null;
  const makeElement = (tag = 'div') => ({
    tag,
    className: '',
    children: [],
    dataset: {},
    attributes: {},
    hidden: false,
    disabled: false,
    isConnected: true,
    textContent: '',
    append(...items) { this.children.push(...items); },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...items) { this.children = [...items]; },
    remove() {
      this.removed = true;
      const idx = document.body.children.indexOf(this);
      if (idx !== -1) document.body.children.splice(idx, 1);
    },
    setAttribute(k, v) { this.attributes[k] = v; },
    focus() { if (!this.disabled) activeElement = this; },
    addEventListener(type, fn) { this[type] = fn; },
  });
  const container = makeElement('div');
  const document = {
    get activeElement() { return activeElement; },
    body: makeElement('body'),
    createElement: (tag) => { const el = makeElement(tag); elements.push(el); return el; },
    getElementById: (id) => (id === 'summary-model-library' ? container : null),
  };
  let refreshCalls = 0;
  let eligibilityCalls = 0;
  let validateCalls = 0;
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document,
    aiAddonDownloadState: { summary: { active: false } },
    aiAddonStatusSnapshot: null,
    chatState: { modelState: { status: 'loaded', modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B' } },
    formatBytes: (n) => `${n} B`,
    refreshAiAddonSettings: async () => { refreshCalls += 1; },
    refreshChatEligibility: async () => { eligibilityCalls += 1; },
    showAppToast: () => {},
    window: {
      confirm: () => true,
      electronAPI: {
        validateSummaryModel: async () => { validateCalls += 1; },
      },
    },
  });
  vm.runInContext(
    source.slice(source.indexOf('function summaryLibrary()'), source.indexOf('function chooseSummaryReplacement(')),
    ctx,
  );

  // Opening a second unload modal dismisses the first so duplicate IDs never coexist.
  const firstPrompt = ctx.confirmUnloadSummaryModel({ loadedModelName: 'Qwen3.5 9B', targetModelName: 'Gemma 4 E4B' });
  const secondPrompt = ctx.confirmUnloadSummaryModel({ loadedModelName: 'Qwen3.5 9B', targetModelName: 'Bonsai 2 9B' });
  assert.equal(await firstPrompt, false);
  assert.equal(document.body.children.length, 1);
  const [, , firstActions] = document.body.children[0].children[0].children;
  firstActions.children[0].onclick();
  assert.equal(await secondPrompt, false);
  assert.equal(document.body.children.length, 0);

  // Clicking Check setup while focused and canceling the unload modal keeps focus on the enabled button without rerendering.
  ctx.renderSummaryModelLibrary({
    defaultModelId: 'qwen3.5-9b-q4-k-m',
    models: [
      { modelId: 'gemma-4-e4b', modelName: 'Gemma 4 E4B', installed: true, setupComplete: true, status: 'ready', fit: { status: 'fits' } },
    ],
  });
  const checkSetupBtn = elements.find((el) => el.tag === 'button' && el.textContent === 'Check setup');
  checkSetupBtn.focus();
  const clickPromise = checkSetupBtn.click();
  assert.equal(document.body.children.length, 1);
  const [, , modalActions] = document.body.children[0].children[0].children;
  modalActions.children[0].onclick();
  await clickPromise;
  assert.equal(validateCalls, 0);
  assert.equal(refreshCalls, 0);
  assert.equal(eligibilityCalls, 0);
  assert.equal(checkSetupBtn.disabled, false);
  assert.equal(document.activeElement, checkSetupBtn);
});

test('library progress text avoids duplicate percentages, preserves 95% extracting-runtime, and does not auto-hide mid-download', () => {
  function makeDomElement(tag = 'div') {
    return {
      tag,
      className: '',
      children: [],
      dataset: {},
      style: {},
      attributes: {},
      hidden: false,
      disabled: false,
      textContent: '',
      classList: { toggle() {}, add() {}, remove() {} },
      get firstChild() { return this.children[0] || null; },
      appendChild(child) { this.children.push(child); return child; },
      insertBefore(child, ref) {
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      },
      replaceChildren(...items) { this.children = [...items]; },
      remove() { this.removed = true; },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      addEventListener() {},
      matchesClass(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : sel;
        return this.className.split(/\s+/).includes(cls);
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const child of node.children || []) {
            if (sel === 'button' ? child.tag === 'button' : child.matchesClass?.(sel)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
  }
  const byId = {
    'summary-model-library': makeDomElement('div'),
    'summary-progress': makeDomElement('div'),
    'cancel-summary-btn': makeDomElement('button'),
    'summary-addon-card': makeDomElement('div'),
    'summary-status-badge': makeDomElement('span'),
    'ai-addons-status-badge': makeDomElement('span'),
    'summary-profile-select': makeDomElement('select'),
    'summary-status-text': makeDomElement('p'),
    'setup-summary-btn': makeDomElement('button'),
    'validate-summary-btn': makeDomElement('button'),
    'remove-summary-btn': makeDomElement('button'),
    'summary-footprint': makeDomElement('div'),
  };
  let hideCalls = 0;
  const library = {
    defaultModelId: 'qwen3.5-9b-q4-k-m',
    models: [
      { modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B', installed: true, setupComplete: true, status: 'ready', fit: { status: 'fits' } },
      { modelId: 'gemma-4-e4b', modelName: 'Gemma 4 E4B', installed: false, setupComplete: false, status: 'notConfigured', fit: { status: 'fits' } },
    ],
  };
  const state = { active: true, terminal: false, cancelling: false, modelId: 'gemma-4-e4b', percent: 0, message: 'Preparing setup…' };
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document: {
      createElement: (tag) => makeDomElement(tag),
      getElementById: (id) => byId[id] || null,
    },
    aiAddonDownloadState: { summary: state, diarization: { active: false } },
    aiAddonStatusSnapshot: { summaryLibrary: library },
    chatState: { modelState: {}, activeThread: null, pendingModelId: null },
    formatBytes: (n) => `${n} B`,
    formatAiAddonProgressText,
    isAiAddonProgressPhase: (p) => p.phase === 'downloading' || p.phase === 'extracting-runtime' || p.phase === 'validating',
    DEFAULT_SUMMARY_PROFILE: 'balanced',
    isAiAddonSetupLockingControls: ({ progressActive }) => Boolean(progressActive),
    resolveAiAddonsHeaderStatus: require('../../src/renderer/ai-addon-ui-helpers').resolveAiAddonsHeaderStatus,
    ...setupOutcomeGlobals,
    setStatusBadge: () => {},
    buildAiAddonControlState: () => ({ canConfigure: false }),
    loadSettings: () => ({ summaryProfile: 'balanced' }),
    applyAiAddonButtonState: () => {},
    getSummarySetupButtonLabel: () => 'Enable',
    getAiAddonValidateButtonLabel: () => 'Check',
    getAiAddonRemoveButtonLabel: () => 'Remove',
    getSummarySetupMessage: () => '',
    isAiAddonTerminalStatus: (s) => s === 'ready' || s === 'notConfigured',
    updateSummaryFootprint: () => {},
    updateAiAddonFootprintWarning: () => {},
    updateSummaryGenerationButtons: () => {},
    summaryFactsMeeting: null,
    openSettingsAtSummaryAddon: () => {},
    renderChatOnboardingAndComposer: () => {},
    window: { electronAPI: { cancelSummaryModelSetup: async () => {} } },
  });
  vm.runInContext(
    source.slice(source.indexOf('const aiAddonProgressLogState ='), source.indexOf('function renderFootprintRows('))
    + '\n'
    + librarySource('async function refreshAiAddonSettings('),
    ctx,
  );
  ctx.hideAiAddonProgressSoon = () => { hideCalls += 1; };

  ctx.renderSummaryModelLibrary(library);
  ctx.handleAiAddonProgress({
    feature: 'summary',
    phase: 'downloading',
    modelId: 'gemma-4-e4b',
    message: 'Downloading',
    downloadedBytes: 50,
    totalBytes: 100,
    percent: 50,
  });
  const text = byId['summary-model-library'].querySelector('.progress-text').textContent;
  assert.equal(text, 'Downloading 50 B of 100 B (50%)');
  assert.equal(byId['summary-model-library'].querySelector('.progress-bar-container').attributes['aria-valuenow'], '50');
  assert.equal(byId['summary-model-library'].querySelector('.progress-bar-container').attributes['aria-label'], 'Gemma 4 E4B setup progress');

  ctx.handleAiAddonProgress({
    feature: 'summary',
    phase: 'extracting-runtime',
    modelId: 'gemma-4-e4b',
    message: 'Installing',
    downloadedBytes: 95,
    totalBytes: 100,
    percent: 95,
  });
  assert.equal(ctx.aiAddonDownloadState.summary.percent, 95);

  ctx.updateAiAddonSettings({
    summaryLibrary: library,
    features: { summary: { status: 'ready' } },
  });
  assert.equal(hideCalls, 0);
});

function createLibraryLifecycleHarness(overrides = {}) {
  function makeDomElement(tag = 'div') {
    return {
      tag,
      className: '',
      children: [],
      dataset: {},
      style: {},
      attributes: {},
      hidden: false,
      disabled: false,
      textContent: '',
      isConnected: true,
      classList: { toggle() {}, add() {}, remove() {} },
      get firstChild() { return this.children[0] || null; },
      appendChild(child) { this.children.push(child); return child; },
      insertBefore(child, ref) {
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      },
      replaceChildren(...items) { this.children = [...items]; },
      remove() { this.removed = true; },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      focus() {},
      addEventListener(type, fn) { this[type] = fn; },
      matchesClass(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : sel;
        return this.className.split(/\s+/).includes(cls);
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const child of node.children || []) {
            if (sel === 'button' ? child.tag === 'button' : child.matchesClass?.(sel)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
  }

  const byId = {
    'summary-model-library': makeDomElement('div'),
    'summary-progress': makeDomElement('div'),
    'cancel-summary-btn': makeDomElement('button'),
    'summary-addon-card': makeDomElement('div'),
    'summary-status-badge': makeDomElement('span'),
    'ai-addons-status-badge': makeDomElement('span'),
    'summary-profile-select': makeDomElement('select'),
    'summary-status-text': makeDomElement('p'),
    'setup-summary-btn': makeDomElement('button'),
    'validate-summary-btn': makeDomElement('button'),
    'remove-summary-btn': makeDomElement('button'),
    'summary-footprint': makeDomElement('div'),
  };
  const legacyActions = makeDomElement('div');
  legacyActions.appendChild(byId['setup-summary-btn']);
  byId['setup-summary-btn'].parentElement = legacyActions;

  let nextTimerId = 1;
  const timers = new Map();
  const fakeSetTimeout = (fn, delayMs) => {
    const id = nextTimerId++;
    timers.set(id, { fn, delayMs });
    return id;
  };
  const fakeClearTimeout = (id) => {
    timers.delete(id);
  };
  const flushTimers = () => {
    const pending = [...timers.entries()];
    timers.clear();
    for (const [, entry] of pending) {
      entry.fn();
    }
  };

  const toasts = [];
  const library = overrides.library || {
    defaultModelId: 'qwen3.5-9b-q4-k-m',
    models: [
      { modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B', installed: true, setupComplete: true, status: 'ready', fit: { status: 'fits' } },
      { modelId: 'gemma-4-e4b', modelName: 'Gemma 4 E4B', installed: false, setupComplete: false, status: 'notConfigured', downloadBytes: 100, fit: { status: 'fits' } },
    ],
  };

  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document: {
      activeElement: null,
      createElement: (tag) => makeDomElement(tag),
      getElementById: (id) => byId[id] || null,
    },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    aiAddonDownloadState: {
      summary: { active: false, terminal: false, cancelling: false, modelId: null, percent: 0, message: '' },
      diarization: { active: false, terminal: false, cancelling: false, modelId: null, percent: 0, message: '' },
    },
    aiAddonStatusSnapshot: { summaryLibrary: library, features: { summary: { status: 'ready' } } },
    chatState: { modelState: {}, activeThread: null, pendingModelId: null },
    formatBytes: (n) => `${n} B`,
    formatAiAddonProgressText,
    isAiAddonProgressPhase: (p) => p.phase === 'downloading' || p.phase === 'extracting-runtime' || p.phase === 'validating',
    DEFAULT_SUMMARY_PROFILE: 'balanced',
    isAiAddonSetupLockingControls: ({ progressActive }) => Boolean(progressActive),
    resolveAiAddonsHeaderStatus: require('../../src/renderer/ai-addon-ui-helpers').resolveAiAddonsHeaderStatus,
    ...setupOutcomeGlobals,
    setStatusBadge: () => {},
    buildAiAddonControlState: () => ({ canConfigure: false }),
    loadSettings: () => ({ summaryProfile: 'balanced' }),
    applyAiAddonButtonState: () => {},
    getSummarySetupButtonLabel: () => 'Enable',
    getAiAddonValidateButtonLabel: () => 'Check',
    getAiAddonRemoveButtonLabel: () => 'Remove',
    getSummarySetupMessage: () => '',
    isAiAddonTerminalStatus: (s) => s === 'ready' || s === 'notConfigured' || s === 'error',
    updateSummaryFootprint: () => {},
    updateAiAddonFootprintWarning: () => {},
    updateSummaryGenerationButtons: () => {},
    updateHomeAiAddonCTA: () => {},
    refreshAiAddonSettings: async () => {},
    refreshChatEligibility: async () => {},
    showAppToast: (message, tone) => { toasts.push({ message, tone }); },
    summaryFactsMeeting: null,
    openSettingsAtSummaryAddon: () => {},
    renderChatOnboardingAndComposer: () => {},
    window: {
      confirm: () => true,
      electronAPI: {
        setupSummaryModel: async ({ modelId }) => makeSummaryStatus({ modelId }),
        validateSummaryModel: async () => {},
        cancelSummaryModelSetup: async () => ({ canceled: true }),
        ...overrides.electronAPI,
      },
    },
  });

  vm.runInContext(
    source.slice(source.indexOf('const aiAddonProgressLogState ='), source.indexOf('function renderFootprintRows('))
    + '\n'
    + librarySource('async function refreshAiAddonSettings(')
    + '\n'
    + requireSetupSuccessSource,
    ctx,
  );
  ctx.updateHomeAiAddonCTA = () => {};

  return { ctx, byId, library, toasts, flushTimers };
}

test('late downloading progress after Cancel setup preserves cancelling state and cancel UI', async () => {
  const { ctx, byId, library } = createLibraryLifecycleHarness();
  ctx.setAiAddonProgressState('summary', {
    active: true,
    terminal: false,
    cancelling: false,
    modelId: 'gemma-4-e4b',
    percent: 40,
    message: 'Downloading 40 B of 100 B (40%)',
  });
  ctx.renderSummaryModelLibrary(library);

  const cancelBtn = byId['summary-model-library'].querySelector('.summary-library-cancel-btn');
  assert.ok(cancelBtn);
  await cancelBtn.click();

  assert.equal(ctx.aiAddonDownloadState.summary.cancelling, true);
  assert.equal(cancelBtn.disabled, true);
  assert.equal(cancelBtn.textContent, 'Stopping…');
  assert.equal(byId['summary-model-library'].querySelector('.progress-text').textContent, 'Stopping…');

  ctx.handleAiAddonProgress({
    feature: 'summary',
    phase: 'downloading',
    modelId: 'gemma-4-e4b',
    message: 'Downloading',
    downloadedBytes: 55,
    totalBytes: 100,
    percent: 55,
  });

  assert.equal(ctx.aiAddonDownloadState.summary.cancelling, true);
  assert.equal(cancelBtn.disabled, true);
  assert.equal(cancelBtn.textContent, 'Stopping…');
  assert.equal(byId['summary-model-library'].querySelector('.progress-text').textContent, 'Stopping…');
});

test('Cancel setup followed by AI_ADDON_SETUP_CANCELLED rejection suppresses error toast and re-enables library buttons on timer fire', async () => {
  let rejectSetup;
  const setupPromise = new Promise((_resolve, reject) => {
    rejectSetup = reject;
  });
  const { ctx, byId, library, toasts, flushTimers } = createLibraryLifecycleHarness({
    electronAPI: {
      setupSummaryModel: () => setupPromise,
    },
  });
  ctx.renderSummaryModelLibrary(library);

  const downloadBtn = byId['summary-model-library'].querySelectorAll('button').find((btn) => btn.textContent === 'Download');
  assert.ok(downloadBtn);
  const clickPromise = downloadBtn.click();
  await Promise.resolve();

  const cancelBtn = byId['summary-model-library'].querySelector('.summary-library-cancel-btn');
  assert.ok(cancelBtn);
  await cancelBtn.click();
  assert.equal(ctx.aiAddonDownloadState.summary.cancelling, true);

  const cancelError = new Error('Summaries & Chat setup was canceled.');
  cancelError.code = 'AI_ADDON_SETUP_CANCELLED';
  rejectSetup(cancelError);
  await clickPromise;

  assert.equal(ctx.aiAddonDownloadState.summary.cancelling, false);
  assert.equal(ctx.aiAddonDownloadState.summary.terminal, true);
  assert.equal(toasts.length, 0);

  flushTimers();
  assert.equal(ctx.aiAddonDownloadState.summary.active, false);
  const buttons = byId['summary-model-library'].querySelectorAll('button');
  assert.ok(buttons.some((btn) => btn.textContent === 'Download' && btn.disabled === false));
});

test('a failed model download keeps its message and frees every button, and a retry locks them again', async () => {
  const modelId = 'gemma-4-e4b';
  const message = 'Download failed: could not connect to the download server.';
  let finishRetry;
  let attempts = 0;
  const harness = createLibraryLifecycleHarness({
    electronAPI: {
      setupSummaryModel: () => {
        attempts += 1;
        if (attempts > 1) return new Promise((resolve) => { finishRetry = () => resolve(makeSummaryStatus({ modelId })); });
        harness.ctx.handleAiAddonProgress({ feature: 'summary', phase: 'error', status: 'error', message, modelId });
        return Promise.reject(new Error(message));
      },
    },
  });
  const { ctx, byId, library, flushTimers } = harness;
  const container = byId['summary-model-library'];
  const buttons = () => container.querySelectorAll('button').filter((btn) => btn.id !== 'summary-check-device');
  const named = (text) => buttons().find((btn) => btn.textContent === text);
  const headings = () => container.querySelectorAll('.summary-library-section-title').map((node) => node.textContent);
  ctx.renderSummaryModelLibrary(library);
  await named('Download').click();
  library.models[1].status = 'error';
  library.models[1].error = message;
  flushTimers();
  ctx.renderSummaryModelLibrary(library);

  assert.equal(ctx.aiAddonDownloadState.summary.error, true, 'the message stays until the next try');
  assert.deepEqual(buttons().filter((btn) => btn.disabled).map((btn) => btn.textContent), []);
  assert.ok(headings().includes('Needs attention'), headings().join());
  assert.ok(!headings().includes('In progress'));

  const retry = named('Retry download').click();
  await new Promise(setImmediate);
  flushTimers();
  assert.equal(ctx.aiAddonDownloadState.summary.error, false);
  assert.equal(ctx.aiAddonDownloadState.summary.active, true, 'no timer of the failure ends the retry');
  ctx.renderSummaryModelLibrary(library);
  assert.ok(headings().includes('In progress'));
  assert.ok(buttons().filter((btn) => btn.textContent !== 'Pause').every((btn) => btn.disabled));
  finishRetry();
  await retry;
});

test('a failed setup check of an installed model leaves the buttons of its card usable', () => {
  const { ctx, byId, library } = createLibraryLifecycleHarness();
  ctx.renderSummaryModelLibrary(library);
  const modelId = library.models[0].modelId;
  ctx.handleAiAddonProgress({ feature: 'summary', phase: 'validating', modelId, message: 'Checking model', percent: 95 });
  const disabled = () => byId['summary-model-library'].querySelectorAll('button')
    .filter((btn) => btn.disabled && btn.id !== 'summary-check-device').map((btn) => btn.textContent);
  assert.ok(disabled().includes('Check setup'), 'locked while the check runs');
  ctx.handleAiAddonProgress({ feature: 'summary', phase: 'error', status: 'error', modelId, message: 'Broken.' });
  assert.deepEqual(disabled(), []);
});

test('the timer of a failed setup check does not end a download that starts right after it', async () => {
  let finish;
  const harness = createLibraryLifecycleHarness({
    electronAPI: {
      validateSummaryModel: async ({ modelId }) => {
        harness.ctx.handleAiAddonProgress({ feature: 'summary', phase: 'error', status: 'error', modelId, message: 'Broken.' });
        throw new Error('Broken.');
      },
      setupSummaryModel: ({ modelId }) => new Promise((resolve) => { finish = () => resolve(makeSummaryStatus({ modelId })); }),
    },
  });
  const { ctx, byId, library, flushTimers } = harness;
  const named = (text) => byId['summary-model-library'].querySelectorAll('button').find((btn) => btn.textContent === text);
  ctx.renderSummaryModelLibrary(library);
  await named('Check setup').click();
  const download = named('Download').click();
  await new Promise(setImmediate);
  flushTimers();
  assert.equal(ctx.aiAddonDownloadState.summary.active, true);
  assert.equal(named('Check setup').disabled, true);
  finish();
  await download;
});

test('Check setup transitions terminal and hides progress bar on notConfigured progress or validation error', async () => {
  const { ctx, byId, library, toasts, flushTimers } = createLibraryLifecycleHarness({
    electronAPI: {
      validateSummaryModel: async () => {
        ctx.handleAiAddonProgress({
          feature: 'summary',
          phase: 'validating',
          modelId: 'qwen3.5-9b-q4-k-m',
          message: 'Checking model',
          percent: 95,
        });
        ctx.handleAiAddonProgress({
          feature: 'summary',
          phase: 'notConfigured',
          status: 'notConfigured',
          modelId: 'qwen3.5-9b-q4-k-m',
          message: 'Model is not configured.',
        });
      },
    },
  });
  ctx.renderSummaryModelLibrary(library);

  const checkBtn = byId['summary-model-library'].querySelectorAll('button').find((btn) => btn.textContent === 'Check setup');
  assert.ok(checkBtn);
  await checkBtn.click();

  assert.equal(ctx.aiAddonDownloadState.summary.terminal, true);
  assert.equal(ctx.aiAddonDownloadState.summary.cancelling, false);
  flushTimers();
  assert.equal(ctx.aiAddonDownloadState.summary.active, false);
  assert.equal(byId['summary-model-library'].querySelector('.summary-library-card-progress').hidden, true);
  assert.equal(toasts.length, 0);

  const errorHarness = createLibraryLifecycleHarness({
    electronAPI: {
      validateSummaryModel: async () => {
        throw new Error('Validation check failed.');
      },
    },
  });
  errorHarness.ctx.renderSummaryModelLibrary(errorHarness.library);
  const errCheckBtn = errorHarness.byId['summary-model-library'].querySelectorAll('button').find((btn) => btn.textContent === 'Check setup');
  errorHarness.ctx.handleAiAddonProgress({
    feature: 'summary',
    phase: 'validating',
    modelId: 'qwen3.5-9b-q4-k-m',
    message: 'Checking model',
    percent: 95,
  });
  await errCheckBtn.click();

  assert.equal(errorHarness.ctx.aiAddonDownloadState.summary.terminal, true);
  assert.equal(errorHarness.ctx.aiAddonDownloadState.summary.cancelling, false);
  assert.equal(errorHarness.toasts.length, 1);
  assert.equal(errorHarness.toasts[0].message, 'The check of Qwen3.5 9B did not succeed. Try again. If it still fails, restart AvaNevis.');
  assert.equal(errorHarness.ctx.aiAddonDownloadState.summary.active, false, 'the card does not call a failed check cancelled');
  errorHarness.flushTimers();
  assert.equal(errorHarness.ctx.aiAddonDownloadState.summary.active, false);
  const errorProgressBox = errorHarness.byId['summary-model-library'].querySelector('.summary-library-card-progress');
  assert.ok(!errorProgressBox || errorProgressBox.hidden === true);
});

test('Store-mode summaryDownloadConfirmation and updateSummaryFootprint show Runtime: Included with app', () => {
  const footprintRows = [];
  const makeFootprintEl = () => ({
    replaceChildren() { footprintRows.length = 0; },
    appendChild(child) { footprintRows.push(child); },
  });
  const makeNode = (tagName) => ({
    tagName,
    className: '',
    textContent: '',
    children: [],
    appendChild(child) {
      this.children.push(child);
      return child;
    },
  });
  const readPairs = () => footprintRows.map((row) => {
    assert.equal(row.className, 'footprint-row');
    assert.equal(row.children.length, 2);
    assert.equal(row.children[0].className, 'footprint-label');
    assert.ok(row.children[1].className.split(' ').includes('footprint-value'));
    return `${row.children[0].textContent}: ${row.children[1].textContent}`;
  });
  const footprintEl = makeFootprintEl();
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document: {
      getElementById: (id) => (id === 'summary-footprint' ? footprintEl : null),
      createElement: (tag) => makeNode(tag),
    },
    clearElement: (el) => el.replaceChildren(),
    getUnsupportedAiAddonFootprintRows: () => null,
    aiAddonDownloadState: { summary: { active: false } },
    cachedDistributionMode: { distributionMode: 'store', isStoreBuild: true },
    formatBytes: (n) => `${n} B`,
  });
  vm.runInContext([
    source.slice(source.indexOf('function renderFootprintRows('), source.indexOf('function updateAiAddonFootprintWarning(')),
    source.slice(source.indexOf('function summaryDownloadConfirmation('), source.indexOf('function formatSummaryModelStateBadge(')),
  ].join('\n'), ctx);

  const confirmStore = ctx.summaryDownloadConfirmation(
    { modelName: 'Gemma 4 E4B', downloadFacts: downloadOf(100000000), peakFreeBytes: 100, runtimeBundled: true },
    { availableBytes: 500 },
  );
  assert.match(confirmStore, /Model download: 100 MB \(100,000,000 bytes\)/);
  assert.match(confirmStore, /Runtime: Included with app/);
  assert.match(confirmStore, /Summaries & Chat run on this computer\. Your recordings stay on this computer\./);
  assert.doesNotMatch(confirmStore, /no account/i);
  assert.equal(confirmStore.includes('Runtime download:'), false);

  ctx.updateSummaryFootprint({
    artifact: { label: 'Gemma 4 E4B', acceleration: 'cuda' },
    runtimeCache: { bundledRuntime: true },
    storage: { estimatedModelBytes: 100, estimatedRuntimeBytes: 0, installedBytes: 0, estimatedInstalledBytes: 100, bundledRuntime: true },
  });
  const storePairs = readPairs();
  assert.ok(storePairs.includes('Runtime: Included with app'));
  assert.equal(storePairs.some((line) => line.startsWith('Runtime download:')), false);

  // Direct mode keeps Runtime download
  ctx.cachedDistributionMode = { distributionMode: 'direct', isStoreBuild: false };
  const confirmDirect = ctx.summaryDownloadConfirmation(
    { modelName: 'Gemma 4 E4B', downloadFacts: downloadOf(100000000, 50000000), peakFreeBytes: 200 },
    { availableBytes: 500 },
  );
  assert.match(confirmDirect, /Runtime download: 50 MB \(50,000,000 bytes\)/);
  ctx.updateSummaryFootprint({
    artifact: { label: 'Gemma 4 E4B', acceleration: 'cuda' },
    storage: { estimatedModelBytes: 100, estimatedRuntimeBytes: 50, installedBytes: 0, estimatedInstalledBytes: 150 },
  });
  assert.ok(readPairs().includes('Runtime download: 50 B'));
});

function createRepairRendererHarness({ distributionMode = { distributionMode: 'direct', isStoreBuild: false }, activeDownload = false } = {}) {
  const elements = [];
  const makeElement = (tag = 'div') => ({
    tag,
    className: '',
    children: [],
    dataset: {},
    hidden: false,
    disabled: false,
    textContent: '',
    listeners: {},
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...items) { this.children = [...items]; },
    setAttribute() {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    async click() {
      if (this.disabled) return undefined;
      if (typeof this.listeners.click === 'function') return this.listeners.click();
      return undefined;
    },
  });
  const container = makeElement('div');
  const confirms = [];
  const setupCalls = [];
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document: {
      createElement: (tag) => { const el = makeElement(tag); elements.push(el); return el; },
      getElementById: (id) => (id === 'summary-model-library' ? container : null),
    },
    cachedDistributionMode: distributionMode,
    ...setupOutcomeGlobals,
    aiAddonDownloadState: { summary: { active: activeDownload } },
    chatState: { modelState: {} },
    formatBytes: (n) => `${n} B`,
    setAiAddonProgressState: () => {},
    hideAiAddonProgressSoon: () => {},
    refreshAiAddonSettings: async () => {},
    refreshChatEligibility: async () => {},
    showAppToast: () => {},
    window: {
      confirm: (msg) => { confirms.push(msg); return true; },
      electronAPI: {
        setupSummaryModel: async (payload) => {
          setupCalls.push({ ...payload });
          return makeSummaryStatus({ modelId: payload.modelId });
        },
      },
    },
  });
  vm.runInContext(
    source.slice(source.indexOf('function usableSummaryModels('), source.indexOf('function chooseSummaryReplacement('))
    + '\n'
    + requireSetupSuccessSource,
    ctx,
  );
  return { ctx, elements, confirms, setupCalls };
}

test('installed ready model with outdated legacy runtime shows repairMessage, Repair button, and runtime-only confirmation', async () => {
  const { ctx, elements, confirms, setupCalls } = createRepairRendererHarness();
  ctx.renderSummaryModelLibrary({
    defaultModelId: 'qwen3.5-4b-q4-k-m',
    availableBytes: 500000000,
    models: [
      {
        modelId: 'qwen3.5-4b-q4-k-m',
        modelName: 'Qwen3.5 4B',
        installed: true,
        setupComplete: true,
        modelWeightsValid: true,
        remainingModelDownloadBytes: 0,
        status: 'ready',
        installedBytes: 2740937888,
        downloadBytes: 2740937888,
        runtimeDownloadBytes: 17087465,
        additionalDownloadBytes: 17087465,
        downloadFacts: downloadOf(0, 17087465),
        peakFreeBytes: 61234559,
        runtimeOutdated: true,
        repairAvailable: true,
        repairMessage: 'This model uses an older macOS Metal runtime. Run Repair to upgrade to the shared llama.cpp b13368 runtime.',
        fit: { status: 'fits', blocked: false },
        repairFit: { status: 'fits', blocked: false },
      },
      {
        modelId: 'qwen3.5-9b-q4-k-m',
        modelName: 'Qwen3.5 9B',
        installed: false,
        setupComplete: false,
        status: 'notConfigured',
        downloadBytes: 5680522464,
        runtimeDownloadBytes: 17087465,
        additionalDownloadBytes: 5697609929,
        downloadFacts: downloadOf(5680522464, 17087465),
        runtimeOutdated: true,
        repairMessage: 'This model uses an older macOS Metal runtime. Run Repair to upgrade to the shared llama.cpp b13368 runtime.',
        fit: { status: 'fits', blocked: false },
      },
    ],
  });

  // Installed outdated card shows repairMessage and enabled Repair button; uninstalled card does not.
  const repairNotes = elements.filter((el) => el.className.includes('summary-library-model-repair'));
  assert.equal(repairNotes.length, 1);
  assert.match(repairNotes[0].textContent, /^This model uses files of an earlier AvaNevis version\. Select Repair to update them\./);
  const repairButtons = elements.filter((el) => el.tag === 'button' && el.textContent === 'Repair');
  assert.equal(repairButtons.length, 1);
  assert.equal(repairButtons[0].disabled, false);

  await repairButtons[0].click();
  assert.equal(confirms.length, 1);
  assert.match(confirms[0], /^Repair Qwen3\.5 4B\?/);
  assert.match(confirms[0], /Model download: 0 bytes \(already installed\)/);
  assert.match(confirms[0], /Runtime download: 17\.1 MB \(17,087,465 bytes\)/);
  assert.match(confirms[0], /Total additional download: 17\.1 MB \(17,087,465 bytes\)/);
  assert.deepEqual(setupCalls, [{ modelId: 'qwen3.5-4b-q4-k-m', runtimeOnlyRepair: true }]);
});

test('Repair UI handles CUDA 12 copy, incomplete weights, Linux replacement eligibility, busy state, non-default models, and Store mode', async () => {
  // 1. Windows/Linux CUDA 12 outdated ready model + non-default outdated model.
  {
    const { ctx, elements, confirms, setupCalls } = createRepairRendererHarness();
    ctx.renderSummaryModelLibrary({
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      availableBytes: 5000000000,
      models: [
        {
          modelId: 'qwen3.5-9b-q4-k-m',
          modelName: 'Qwen3.5 9B',
          installed: true,
          setupComplete: true,
          modelWeightsValid: true,
          remainingModelDownloadBytes: 0,
          status: 'ready',
          installedBytes: 5680522464,
          downloadBytes: 5680522464,
          runtimeDownloadBytes: 677951134,
          additionalDownloadBytes: 677951134,
          downloadFacts: downloadOf(0, 677951134),
          peakFreeBytes: 1500000000,
          runtimeOutdated: true,
          legacyCudaMajor: 12,
          repairAvailable: true,
          repairMessage: 'This model uses the older CUDA 12 runtime. Run Repair to move it to CUDA 13.',
          fit: { status: 'fits', blocked: false },
          repairFit: { status: 'fits', blocked: false },
        },
        {
          modelId: 'gemma-4-e4b',
          modelName: 'Gemma 4 E4B',
          installed: true,
          setupComplete: true,
          modelWeightsValid: true,
          remainingModelDownloadBytes: 0,
          status: 'ready',
          installedBytes: 4590807392,
          downloadBytes: 4590807392,
          runtimeDownloadBytes: 677951134,
          additionalDownloadBytes: 677951134,
          downloadFacts: downloadOf(0, 677951134),
          peakFreeBytes: 1500000000,
          runtimeOutdated: true,
          legacyCudaMajor: 12,
          repairAvailable: true,
          repairMessage: 'This model uses the older CUDA 12 runtime. Run Repair to move it to CUDA 13.',
          fit: { status: 'fits', blocked: false },
          repairFit: { status: 'fits', blocked: false },
        },
      ],
    });
    const notes = elements.filter((el) => el.className.includes('summary-library-model-repair'));
    assert.equal(notes.length, 2);
    assert.match(notes[0].textContent, /^This model uses files of an earlier AvaNevis version\. Select Repair to update them\./);
    const repairButtons = elements.filter((el) => el.tag === 'button' && el.textContent === 'Repair');
    assert.equal(repairButtons.length, 2);
    assert.equal(repairButtons[0].disabled, false);
    assert.equal(repairButtons[1].disabled, false);

    // Click non-default model's Repair button.
    await repairButtons[1].click();
    assert.equal(confirms.length, 1);
    assert.match(confirms[0], /^Repair Gemma 4 E4B\?/);
    assert.match(confirms[0], /Model download: 0 bytes \(already installed\)/);
    assert.deepEqual(setupCalls, [{ modelId: 'gemma-4-e4b', runtimeOnlyRepair: true }]);
  }

  // 2. Incomplete/partial weights with outdated runtime must NOT claim 0 B (already installed) and must NOT pass runtimeOnlyRepair.
  {
    const { ctx, elements, confirms, setupCalls } = createRepairRendererHarness();
    ctx.renderSummaryModelLibrary({
      defaultModelId: null,
      availableBytes: 20000000000,
      models: [{
        modelId: 'qwen4-35b-a3b',
        modelName: 'Qwen4 35B',
        installed: true,
        setupComplete: false,
        modelWeightsValid: false,
        remainingModelDownloadBytes: 11520258240,
        status: 'error',
        installedBytes: 11876524128,
        downloadBytes: 23396782368,
        runtimeDownloadBytes: 17087465,
        additionalDownloadBytes: 11537345705,
        downloadFacts: downloadOf(11520258240, 17087465),
        peakFreeBytes: 11600000000,
        runtimeOutdated: true,
        repairAvailable: true,
        repairMessage: 'This model uses an older macOS Metal runtime. Run Repair to upgrade to the shared llama.cpp b13368 runtime.',
        fit: { status: 'fits', blocked: false },
        repairFit: { status: 'fits', blocked: false },
      }],
    });
    const repairBtn = elements.find((el) => el.tag === 'button' && el.textContent === 'Repair');
    assert.ok(repairBtn);
    assert.equal(repairBtn.disabled, false);
    await repairBtn.click();
    assert.equal(confirms.length, 1);
    assert.doesNotMatch(confirms[0], /already installed/);
    assert.match(confirms[0], /Model download: 11\.52 GB \(11,520,258,240 bytes\)/);
    assert.match(confirms[0], /Runtime download: 17\.1 MB \(17,087,465 bytes\)/);
    assert.match(confirms[0], /Total additional download: 11\.54 GB \(11,537,345,705 bytes\)/);
    assert.deepEqual(setupCalls, [{ modelId: 'qwen4-35b-a3b' }]);
  }

  // 3. Blocked states: (a) CUDA 12 ready + CUDA 13 ineligible, (b) blocked device, (c) blocked storage, (d) busy setup.
  for (const scenario of ['replacement-ineligible', 'device-blocked', 'storage-blocked', 'busy']) {
    const { ctx, elements, confirms, setupCalls } = createRepairRendererHarness({ activeDownload: scenario === 'busy' });
    const baseModel = {
      modelId: 'qwen3.5-9b-q4-k-m',
      modelName: 'Qwen3.5 9B',
      installed: true,
      setupComplete: true,
      modelWeightsValid: true,
      remainingModelDownloadBytes: 0,
      status: 'ready',
      installedBytes: 5680522464,
      downloadBytes: 5680522464,
      runtimeDownloadBytes: 677951134,
      additionalDownloadBytes: 677951134,
      downloadFacts: downloadOf(0, 677951134),
      peakFreeBytes: 1500000000,
      runtimeOutdated: true,
      legacyCudaMajor: 12,
      repairMessage: 'This model uses the older CUDA 12 runtime. Run Repair to move it to CUDA 13.',
      fit: { status: 'fits', blocked: false },
      repairFit: { status: 'fits', blocked: false },
      repairAvailable: true,
    };
    if (scenario === 'replacement-ineligible') {
      baseModel.repairAvailable = false;
      baseModel.repairBlockedReason = 'NVIDIA driver 570.10 does not support CUDA 13. Update it to 580.65.06 or newer.';
      baseModel.repairFit = { status: 'runtime_needed', blocked: true, reason: baseModel.repairBlockedReason };
    } else if (scenario === 'device-blocked') {
      baseModel.fit = { status: 'needs_more_memory', blocked: true, reason: 'Needs more graphics memory.' };
      baseModel.repairFit = { status: 'needs_more_memory', blocked: true, reason: 'Needs more graphics memory.' };
      baseModel.repairAvailable = false;
    } else if (scenario === 'storage-blocked') {
      baseModel.storageFit = { blocked: true, requiredBytes: 1500000000, availableBytes: 500000000, reason: 'Free 1 GB.' };
    }
    ctx.renderSummaryModelLibrary({
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      availableBytes: scenario === 'storage-blocked' ? 500000000 : 5000000000,
      models: [baseModel],
    });
    const repairBtn = elements.find((el) => el.tag === 'button' && el.textContent === 'Repair');
    assert.ok(repairBtn, scenario);
    assert.equal(repairBtn.disabled, true, `${scenario}: Repair must be disabled`);
    await repairBtn.click();
    assert.equal(confirms.length, 0, `${scenario}: clicking disabled Repair must not prompt`);
    assert.equal(setupCalls.length, 0, `${scenario}: clicking disabled Repair must not invoke setup`);
    if (scenario === 'replacement-ineligible') {
      const note = elements.find((el) => el.className.includes('summary-library-model-repair'));
      assert.ok(note);
      assert.match(note.textContent, /Repair unavailable: The NVIDIA driver is too old\. Update it/);
    }
  }

  // 4. Linux CUDA 12 broken + CUDA 13 ready: installed fit is blocked, but Repair is ENABLED.
  {
    const { ctx, elements, confirms, setupCalls } = createRepairRendererHarness();
    ctx.renderSummaryModelLibrary({
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      availableBytes: 5000000000,
      models: [{
        modelId: 'qwen3.5-9b-q4-k-m',
        modelName: 'Qwen3.5 9B',
        installed: true,
        setupComplete: false,
        modelWeightsValid: true,
        remainingModelDownloadBytes: 0,
        status: 'unsupported',
        installedBytes: 5680522464,
        downloadBytes: 5680522464,
        runtimeDownloadBytes: 677951134,
        additionalDownloadBytes: 677951134,
        downloadFacts: downloadOf(0, 677951134),
        peakFreeBytes: 1500000000,
        runtimeOutdated: true,
        legacyCudaMajor: 12,
        repairAvailable: true,
        repairMessage: 'This model uses the older CUDA 12 runtime. Run Repair to move it to CUDA 13.',
        fit: { status: 'runtime_needed', blocked: true, reason: 'Managed CUDA 12 libraries are missing.' },
        repairFit: { status: 'fits', blocked: false },
      }],
    });
    const repairBtn = elements.find((el) => el.tag === 'button' && el.textContent === 'Repair');
    assert.ok(repairBtn);
    assert.equal(repairBtn.disabled, false, 'broken CUDA 12 gate must not disable Repair when CUDA 13 is ready');
    await repairBtn.click();
    assert.equal(confirms.length, 1);
    assert.match(confirms[0], /Model download: 0 bytes \(already installed\)/);
    assert.deepEqual(setupCalls, [{ modelId: 'qwen3.5-9b-q4-k-m', runtimeOnlyRepair: true }]);
  }

  // 5. Store mode: bundled runtime never triggers an upgrade download or runtime-outdated Repair UI.
  {
    const { ctx, elements, confirms, setupCalls } = createRepairRendererHarness({
      distributionMode: { distributionMode: 'store', isStoreBuild: true },
    });
    ctx.renderSummaryModelLibrary({
      defaultModelId: 'qwen3.5-4b-q4-k-m',
      availableBytes: 5000000000,
      models: [
        {
          modelId: 'qwen3.5-4b-q4-k-m',
          modelName: 'Qwen3.5 4B',
          installed: true,
          setupComplete: true,
          modelWeightsValid: true,
          remainingModelDownloadBytes: 0,
          status: 'ready',
          runtimeBundled: true,
          runtimeDownloadBytes: 0,
          additionalDownloadBytes: 0,
          downloadFacts: downloadOf(0, 0),
          runtimeOutdated: true,
          repairMessage: 'Should never appear in Store mode.',
          fit: { status: 'fits', blocked: false },
        },
        {
          modelId: 'gemma-4-e4b',
          modelName: 'Gemma 4 E4B',
          installed: true,
          setupComplete: false,
          modelWeightsValid: false,
          remainingModelDownloadBytes: 4590807392,
          status: 'error',
          runtimeBundled: true,
          downloadBytes: 4590807392,
          runtimeDownloadBytes: 0,
          additionalDownloadBytes: 4590807392,
          downloadFacts: downloadOf(4590807392, 0),
          peakFreeBytes: 4590807392,
          runtimeOutdated: false,
          fit: { status: 'fits', blocked: false },
        },
      ],
    });
    assert.equal(elements.filter((el) => el.className.includes('summary-library-model-repair')).length, 0);
    const repairButtons = elements.filter((el) => el.tag === 'button' && el.textContent === 'Repair');
    // Only the errored model (missing weights) gets Repair, never the ready Store model.
    assert.equal(repairButtons.length, 1);
    assert.equal(repairButtons[0].disabled, false);
    await repairButtons[0].click();
    assert.equal(confirms.length, 1);
    assert.match(confirms[0], /Model download: 4\.59 GB \(4,590,807,392 bytes\)/);
    assert.match(confirms[0], /Runtime: Included with app/);
    assert.doesNotMatch(confirms[0], /Runtime download:/);
    assert.deepEqual(setupCalls, [{ modelId: 'gemma-4-e4b' }]);
  }
});

test('compact library groups Needs attention, In progress, Installed (default first), Available, and collapsed memory-restricted disclosure without Download button', () => {
  const elements = [];
  const makeElement = (tag = 'div') => ({
    tag,
    className: '',
    children: [],
    dataset: {},
    hidden: false,
    disabled: false,
    open: false,
    textContent: '',
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...items) { this.children = [...items]; },
    setAttribute() {},
    addEventListener(type, fn) { this[type] = fn; },
  });
  const container = makeElement('div');
  const document = {
    createElement: (tag) => { const el = makeElement(tag); elements.push(el); return el; },
    getElementById: (id) => (id === 'summary-model-library' ? container : null),
  };
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document,
    aiAddonDownloadState: { summary: { active: true, terminal: false, cancelling: false, modelId: 'm-prog', percent: 30, message: 'Downloading' } },
    chatState: { modelState: { status: 'loaded', modelId: 'm-inst-other' } },
    formatBytes: (n) => `${n} GB`,
    usableSummaryModels: (lib) => (lib?.models || []).filter((m) => m.installed && m.setupComplete && m.status === 'ready'),
  });
  vm.runInContext(source.slice(source.indexOf('function summaryModelNeedsRepair('), source.indexOf('function chooseSummaryReplacement(')), ctx);

  const library = {
    defaultModelId: 'm-inst-default',
    models: [
      { modelId: 'm-inst-other', modelName: 'Other Installed', tier: 'compact', installed: true, setupComplete: true, status: 'ready', installedBytes: 4, fit: { status: 'fits' } },
      { modelId: 'm-inst-default', modelName: 'Default Model', tier: 'balanced', installed: true, setupComplete: true, status: 'ready', installedBytes: 5, fit: { status: 'fits' } },
      { modelId: 'm-prog', modelName: 'Downloading Model', tier: 'balanced', installed: false, setupComplete: false, status: 'notConfigured', downloadBytes: 6, fit: { status: 'fits' } },
      { modelId: 'm-err', modelName: 'Errored Model', tier: 'balanced', installed: false, setupComplete: false, status: 'error', error: 'Checksum mismatch.', downloadBytes: 7, fit: { status: 'fits' } },
      { modelId: 'm-avail', modelName: 'Available Model', tier: 'compact', installed: false, setupComplete: false, status: 'notConfigured', downloadBytes: 3, fit: { status: 'fits' } },
      { modelId: 'm-big', modelName: 'Huge Model', tier: 'high-capability', installed: false, setupComplete: false, status: 'notConfigured', downloadBytes: 15, fit: { status: 'needs_more_memory', blocked: true, memoryType: 'unified memory', workingMemoryBytes: 24 * 1024 ** 3, totalMemoryBytes: 16 * 1024 ** 3 } },
    ],
  };

  ctx.renderSummaryModelLibrary(library);

  const sectionOrder = container.children
    .filter((child) => child.dataset?.section)
    .map((child) => child.dataset.section);
  assert.deepEqual(sectionOrder, ['needs-attention', 'in-progress', 'installed', 'available', 'restricted']);

  // Saved default is first in Installed even though it appeared second in catalog.
  const installedSection = container.children.find((child) => child.dataset?.section === 'installed');
  const installedIds = installedSection.children.filter((c) => c.dataset?.modelId).map((c) => c.dataset.modelId);
  assert.deepEqual(installedIds, ['m-inst-default', 'm-inst-other']);

  // Every installed model says so, the main one too.
  const stateBadges = elements.filter((el) => String(el.className || '').includes('summary-library-state-badge'));
  assert.equal(stateBadges.filter((b) => b.textContent === 'Installed' && !b.hidden).length, 2);

  // Memory-restricted disclosure starts collapsed, uses real platform data, and omits Download button.
  const restrictedDetails = container.children.find((child) => child.dataset?.section === 'restricted');
  assert.equal(restrictedDetails.tag, 'details');
  assert.equal(restrictedDetails.open, false);
  const restrictedList = restrictedDetails.children.find((c) => c.className === 'summary-library-restricted-list');
  const restrictedCard = restrictedList.children[0];
  assert.equal(restrictedCard.dataset.modelId, 'm-big');
  const restrictedStorage = restrictedCard.children.find((c) => String(c.className || '').includes('summary-library-model-storage'));
  assert.match(restrictedStorage.textContent, /Needs 24 GB unified memory · This Mac has 16 GB/);
  const restrictedActions = restrictedCard.children.find((c) => c.className === 'ai-addon-actions');
  assert.equal(restrictedActions, undefined);

  // Disclosure open state survives passive refresh.
  restrictedDetails.open = true;
  restrictedDetails.toggle();
  ctx.renderSummaryModelLibrary(library);
  const refreshedRestricted = container.children.find((child) => child.dataset?.section === 'restricted');
  assert.equal(refreshedRestricted.open, true);

  // CSS hides [hidden] legacy footprint cleanly.
  const css = readStyles();
  assert.match(css, /\.ai-addon-card\s+\.ai-addon-footprint\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
});

test('isSummaryRuntimeOnlyRepair rejects checksum/replacement error and full re-render preserves Canceling button and baseDisabled', async () => {
  const elements = [];
  const makeElement = (tag = 'div') => ({
    tag,
    className: '',
    children: [],
    dataset: {},
    hidden: false,
    disabled: false,
    open: false,
    isConnected: true,
    textContent: '',
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...items) { this.children = [...items]; },
    setAttribute() {},
    addEventListener(type, fn) { this[type] = fn; },
    focus() {},
  });
  const container = makeElement('div');
  const document = {
    activeElement: null,
    createElement: (tag) => { const el = makeElement(tag); elements.push(el); return el; },
    getElementById: (id) => (id === 'summary-model-library' ? container : null),
  };
  const ctx = libraryContext({
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    document,
    window: { confirm: () => false },
    aiAddonDownloadState: {
      summary: { active: true, terminal: false, cancelling: true, modelId: 'm-cancelling', percent: 40, message: 'Cancelling' },
    },
    chatState: { modelState: {} },
    formatBytes: (n) => `${n} B`,
    usableSummaryModels: () => [],
    refreshAiAddonSettings: async () => {},
    refreshChatEligibility: async () => {},
    showAppToast: () => {},
  });
  vm.runInContext(source.slice(source.indexOf('function summaryModelNeedsRepair('), source.indexOf('function chooseSummaryReplacement(')), ctx);

  // Defense-in-depth: checksum/replacement error never counts as runtime-only repair.
  assert.equal(ctx.isSummaryRuntimeOnlyRepair({
    installed: true,
    runtimeOutdated: true,
    status: 'error',
    error: 'Confirm Repair again to download replacement model weights.',
    modelWeightsValid: true,
    remainingModelDownloadBytes: 0,
  }, false), false);

  // Full re-render while cancelling preserves disabled "Canceling…" button.
  ctx.renderSummaryModelLibrary({
    models: [
      { modelId: 'm-cancelling', modelName: 'Canceling Model', tier: 'compact', installed: false, setupComplete: false, status: 'notConfigured', downloadBytes: 100, fit: { status: 'fits' } },
      { modelId: 'm-blocked', modelName: 'Blocked Model', tier: 'compact', installed: true, setupComplete: true, status: 'ready', runtimeOutdated: true, repairAvailable: false, repairBlockedReason: 'Needs CUDA 13', fit: { status: 'fits' } },
    ],
  });
  const cancelBtn = elements.find((el) => String(el.className || '').includes('summary-library-cancel-btn'));
  assert.ok(cancelBtn, 'expected cancel button to remain rendered while cancelling');
  assert.equal(cancelBtn.disabled, true);
  assert.equal(cancelBtn.textContent, 'Stopping…');

  // Dismissing a confirm dialog while summary download is active keeps action button disabled.
  const dlBtn = elements.find((el) => el.textContent === 'Download');
  assert.ok(dlBtn);
  await dlBtn.click();
  assert.equal(dlBtn.disabled, true);
});

test('a failed setup shows as failed, whatever words its download error contains', () => {
  const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
  const appSource = readAppSource();
  const ctx = libraryContext({ getRetiredSummaryModelNotice, isRetiredSummaryRuntimeRepairOffered });
  vm.runInContext(extractTopLevelFunctionSource(appSource, 'formatSummaryModelStateBadge'), ctx);
  const badge = (progress) => ctx.formatSummaryModelStateBadge({}, { activeModel: true, progress }).text;
  const message = 'Download failed: the connection was interrupted. Check your connection and try again.';
  assert.equal(badge({ terminal: true, error: true, message }), 'Setup failed');
  assert.equal(badge({ message: 'Downloading the model…' }), 'Downloading…');
});

test('a summary model whose download was stopped says so and offers Resume', () => {
  const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
  const appSource = readAppSource();
  const ctx = libraryContext({ summaryFitLabel: () => 'Fits' });
  vm.runInContext(['getSavedSummaryBytes', 'formatSummaryModelStateBadge'].map((name) => extractTopLevelFunctionSource(appSource, name)).join('\n'), ctx);
  const model = { modelId: 'm', status: 'notConfigured', fit: { status: 'fits' }, downloadFacts: { totalBytes: 10, savedBytes: 4 } };
  const badge = () => ctx.formatSummaryModelStateBadge(model, { activeModel: false, progress: {}, installed: false }).text;
  assert.notEqual(badge(), 'Paused', 'software that models share says nothing about this one');
  ctx.isDownloadStarted = (key) => key === 'summary:m';
  assert.equal(badge(), 'Paused');
  assert.equal(ctx.formatSummaryModelStateBadge(model, { activeModel: true, progress: { terminal: true, message: 'Paused. Resume where you left off.' }, installed: false }).text, 'Paused');
});
