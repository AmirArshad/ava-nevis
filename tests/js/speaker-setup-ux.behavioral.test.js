'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { hideLinks } = require('./fake-element-links');

const { readAppSource, readStyles } = require('./renderer-source-helpers');
const { clearElement } = require('../../src/renderer/dom-helpers');
const { formatAiAddonProgressText, formatBytes, formatStatusLabel } = require('../../src/renderer/formatters');
const historyDetailHelpers = require('../../src/renderer/history-detail-helpers');
const aiAddonUiHelpers = require('../../src/renderer/ai-addon-ui-helpers');
const speakerLabelHelpers = require('../../src/renderer/speaker-label-helpers');
const meetingHelpers = require('../../src/renderer/meeting-helpers');
const { formatJumpTimestamp } = require('../../src/renderer/history-search-helpers');
const { factsOf } = require('./download-facts-fixtures');

// A Mac has sentences of its own, and these tests are about the others, wherever they run.
Object.defineProperty(globalThis.navigator, 'platform', { value: 'Linux x86_64', configurable: true });


function extractBalancedSource(source, startMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing marker: ${startMarker}`);
  const bodyMarker = source.indexOf(') {', start);
  assert.notEqual(bodyMarker, -1, `missing body brace after: ${startMarker}`);
  const open = bodyMarker + 2;
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') {
      depth += 1;
    } else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  assert.fail(`unbalanced braces after ${startMarker}`);
  return '';
}

function makeFakeElement(tagName, id = '', registry = null) {
  const classes = new Set();
  const attributes = {};
  const listeners = new Map();
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id,
    children: [],
    parentNode: null,
    style: {},
    dataset: {},
    disabled: false,
    hidden: false,
    textContent: '',
    value: '',
    type: '',
    htmlFor: '',
    maxLength: 0,
    autocomplete: '',
    placeholder: '',
    scrolledIntoView: [],
    focused: false,
    classList: {
      add(...tokens) { tokens.forEach((t) => classes.add(t)); },
      remove(...tokens) { tokens.forEach((t) => classes.delete(t)); },
      contains(token) { return classes.has(token); },
      toggle(token, force) {
        const next = force === undefined ? !classes.has(token) : Boolean(force);
        if (next) classes.add(token);
        else classes.delete(token);
        return next;
      },
    },
    set className(val) {
      classes.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach((t) => classes.add(t));
    },
    get className() {
      return [...classes].join(' ');
    },
    setAttribute(name, value) { attributes[name] = String(value); },
    getAttribute(name) { return Object.hasOwn(attributes, name) ? attributes[name] : null; },
    hasAttribute(name) { return Object.hasOwn(attributes, name); },
    removeAttribute(name) { delete attributes[name]; },
    toggleAttribute(name, force) {
      const next = force === undefined ? !Object.hasOwn(attributes, name) : Boolean(force);
      if (next) attributes[name] = '';
      else delete attributes[name];
      return next;
    },
    appendChild(child) {
      if (child) {
        child.parentNode = el;
        el.children.push(child);
      }
      return child;
    },
    append(...nodes) {
      for (const node of nodes) el.appendChild(node);
    },
    prepend(...nodes) {
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const node = nodes[i];
        if (node) {
          node.parentNode = el;
          el.children.unshift(node);
        }
      }
    },
    replaceChildren(...nodes) {
      el.children.length = 0;
      el.append(...nodes);
    },
    remove() {
      if (el.parentNode) {
        const idx = el.parentNode.children.indexOf(el);
        if (idx !== -1) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
      }
    },
    querySelector(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : null;
      const walk = (node) => {
        for (const child of node.children) {
          if (cls && child.classList.contains(cls)) return child;
          const nested = walk(child);
          if (nested) return nested;
        }
        return null;
      };
      return walk(el);
    },
    querySelectorAll(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : null;
      const matches = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (cls && child.classList.contains(cls)) matches.push(child);
          walk(child);
        }
      };
      walk(el);
      return matches;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async click() {
      for (const fn of listeners.get('click') || []) {
        await fn({ preventDefault() {}, stopPropagation() {}, target: el });
      }
    },
    focus() { el.focused = true; },
    scrollIntoView(opts) { el.scrolledIntoView.push(opts); },
  };
  if (id && registry) registry.set(id, el);
  return hideLinks(el);
}

function createSpeakerSetupContext({
  platform = 'win32',
  isStoreBuild = false,
  hasNvidiaGpu = true,
  confirmResponses = [true],
  setupDiarizationImpl = null,
  cancelDiarizationImpl = null,
  getDistributionModeImpl = null,
  getAiAddonStatusImpl = null,
  initialCachedDistributionMode = undefined,
  initialDiarization = null,
  startedDownload = false,
  meetings = [],
  currentMeetingId = null,
} = {}) {
  const appSource = readAppSource();
  const elements = new Map();
  const registerIds = [
    'ai-addon-cta',
    'ai-addon-cta-title',
    'ai-addon-cta-sub',
    'diarization-setup-prompt',
    'diarization-setup-prompt-title',
    'diarization-setup-prompt-message',
    'home-setup-diarization-btn',
    'home-cancel-diarization-btn',
    'home-diarization-progress',
    'home-diarization-progress-bar',
    'home-diarization-progress-text',
    'ai-addons-settings',
    'ai-addons-status-badge',
    'ai-addon-retry-row',
    'diarization-addon-card',
    'diarization-status-badge',
    'diarization-status-text',
    'diarization-footprint',
    'diarization-progress',
    'diarization-progress-bar',
    'diarization-progress-text',
    'setup-diarization-btn',
    'cancel-diarization-btn',
    'validate-diarization-btn',
    'remove-diarization-btn',
    'summary-addon-card',
    'summary-status-badge',
    'summary-status-text',
    'summary-profile-select',
    'setup-summary-btn',
    'cancel-summary-btn',
    'validate-summary-btn',
    'remove-summary-btn',
    'meeting-transcript',
    'history-speaker-bar',
    'history-speaker-rows',
    'history-speaker-status',
    'history-speaker-heading',
    'history-speaker-toggle', 'history-speaker-count', 'history-speaker-unnamed',
    'audio-player',
  ];
  for (const id of registerIds) {
    makeFakeElement(id.endsWith('-btn') ? 'button' : 'div', id, elements);
  }
  elements.get('home-cancel-diarization-btn').style.display = 'none';
  elements.get('cancel-diarization-btn').style.display = 'none';
  elements.get('home-diarization-progress').style.display = 'none';
  elements.get('diarization-progress').style.display = 'none';
  elements.get('history-speaker-bar').hidden = true;

  const confirmCalls = [];
  const setupCalls = [];
  const cancelCalls = [];
  const activatedTabs = [];
  const logs = [];
  const toasts = [];
  let currentStatus = initialDiarization
    ? { features: { diarization: initialDiarization, summary: { status: 'ready', setupComplete: true } } }
    : {
      features: {
        diarization: {
          engine: 'speakrs',
          status: 'notConfigured',
          setupComplete: false,
          availability: {
            supported: true,
            acceleration: platform === 'darwin' ? 'mps' : 'cuda',
          },
          storage: {
            downloadFacts: factsOf(platform === 'darwin' ? 260000000 : 31000000),
          },
        },
        summary: { status: 'ready', setupComplete: true },
      },
    };

  const document = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => makeFakeElement(tag),
    querySelectorAll: () => [],
  };

  const context = {
    console,
    AbortController,
    elements,
    confirmCalls,
    setupCalls,
    cancelCalls,
    activatedTabs,
    logs,
    document,
    setTimeout,
    clearTimeout,
    aiAddonDownloadState: {
      diarization: { active: false, cancelling: false, terminal: false, error: false, percent: 0, message: '' },
      summary: { active: false, cancelling: false, terminal: false, error: false, percent: 0, message: '' },
    },
    aiAddonStatusSnapshot: currentStatus,
    isDownloadStarted: () => startedDownload,
    aiAddonStatusRefreshPromise: null,
    summaryDeviceCheckGeneration: 0,
    aiAddonSettingsListenersBound: false,
    cachedDistributionMode: initialCachedDistributionMode !== undefined
      ? initialCachedDistributionMode
      : { distributionMode: isStoreBuild ? 'store' : 'direct', isStoreBuild },
    distributionModePromise: null,
    meetings,
    currentMeetingId,
    homePromptContext: { platform, arch: platform === 'darwin' ? 'arm64' : 'x64', hasNvidiaGpu, cudaInstalled: false },
    historySpeakers: null,
    stopSpeakerPreview: null,
    DEFAULT_SUMMARY_PROFILE: 'balanced',
    formatBytes,
    formatAiAddonProgressText,
    formatStatusLabel,
    formatJumpTimestamp,
    clearElement,
    ...historyDetailHelpers,
    ...aiAddonUiHelpers,
    ...speakerLabelHelpers,
    ...meetingHelpers,
    getRendererPlatform: () => platform,
    activateTab: (tab) => { activatedTabs.push(tab); },
    getPreferredScrollBehavior: () => 'auto',
    addLog: (msg, level = 'info') => logs.push({ msg, level }),
    appendAiAddonLog: () => {},
    loadSettings: () => ({}),
    summaryLibrary: () => null,
    updateSummaryGenerationButtons: () => {},
    updateSummaryFacts: () => {},
    updateSummaryFootprint: () => {},
    renderDiarizationDownloadFacts: () => {},
    updateAiAddonFootprintWarning: () => {},
    summaryFactsMeeting: null, historySpeakerPanel: null, getHistorySpeakerPanel: () => null, openHistorySpeakerPanel() {}, activeHistoryDetailTab: 'transcript',
    setStatusBadge: (badge, status) => { if (badge) badge.textContent = formatStatusLabel(status); },
    confirm: (msg) => {
      confirmCalls.push(msg);
      return confirmResponses.length ? confirmResponses.shift() : true;
    },
    SETUP_CANCEL_FAILED: 'The setup could not be cancelled and goes on. Try again.',
    toasts,
    showAppToast: (message, tone, _action, options) => { toasts.push({ message, tone, ...options }); },
    resolveDownloadsIndicatorModelLabel: () => '',
    createErrorDetails: (text) => (text ? Object.assign(makeFakeElement('div'), { textContent: text }) : null),
    setErrorDetailsAfter: (el, details) => { el.shownDetails = details; },
    window: {
      formatters: require('../../src/renderer/formatters'),
      errorMessageHelpers: require('../../src/renderer/error-message-helpers'),
      aiAddonErrorHelpers: require('../../src/renderer/ai-addon-error-helpers'),
      electronAPI: {
        getDistributionMode: async () => (
          getDistributionModeImpl
            ? getDistributionModeImpl()
            : { distributionMode: isStoreBuild ? 'store' : 'direct', isStoreBuild }
        ),
        getAiAddonStatus: async () => (getAiAddonStatusImpl ? getAiAddonStatusImpl() : currentStatus),
        setupDiarization: async (payload) => {
          setupCalls.push(payload);
          if (setupDiarizationImpl) {
            currentStatus = await setupDiarizationImpl(payload, (next) => { currentStatus = next; });
          } else {
            currentStatus = {
              features: {
                diarization: {
                  engine: 'speakrs',
                  status: 'ready',
                  setupComplete: true,
                  availability: { supported: true, acceleration: platform === 'darwin' ? 'mps' : 'cuda' },
                  storage: { installedBytes: 31 * 1024 * 1024 },
                },
                summary: currentStatus.features.summary,
              },
            };
          }
          return currentStatus;
        },
        cancelDiarizationSetup: async () => {
          cancelCalls.push(true);
          if (cancelDiarizationImpl) return cancelDiarizationImpl();
          return { canceled: true };
        },
      },
    },
  };

  context.refreshTranscriptionEngineStatus = () => {};
  context.parakeetEngineSettingsBusy = false;
  vm.createContext(context);
  const sources = [
    extractBalancedSource(appSource, 'function findMeetingById('),
    extractBalancedSource(appSource, 'function setButtonBusy('),
    extractBalancedSource(appSource, 'function openSettingsAtAiAddons() {'),
    extractBalancedSource(appSource, 'function openSettingsAtDiarizationAddon() {'),
    extractBalancedSource(appSource, 'function updateHomeAiAddonCTA(aiStatus) {'),
    extractBalancedSource(appSource, 'function renderMeetingDiarizationStatus(meeting, container) {'),
    extractBalancedSource(appSource, 'function refreshOpenMeetingDiarizationBanner() {'),
    extractBalancedSource(appSource, 'function renderAiAddonProgress(feature) {'),
    extractBalancedSource(appSource, 'function setAiAddonProgressState(feature, updates = {}) {'),
    'const aiAddonProgressHideTimers = { diarization: null, summary: null };',
    extractBalancedSource(appSource, 'function clearAiAddonProgressHideTimer(feature) {'),
    extractBalancedSource(appSource, 'function hideAiAddonProgressSoon(feature, delayMs = 2500) {'),
    'const aiAddonProgressLogState = { diarization: { lastKey: "", lastPercent: -1, lastAt: 0, errorLogged: false }, summary: { lastKey: "", lastPercent: -1, lastAt: 0, errorLogged: false } };',
    extractBalancedSource(appSource, 'function logAiAddonErrorOnce(feature, message) {'),
    extractBalancedSource(appSource, 'function describeAiAddonFailure('),
    extractBalancedSource(appSource, 'function reportAiAddonFailure('),
    extractBalancedSource(appSource, 'function logAiAddonCancel('),
    extractBalancedSource(appSource, 'function isAiAddonProgressError('),
    extractBalancedSource(appSource, 'function handleAiAddonProgress(progress) {'),
    extractBalancedSource(appSource, 'function renderFootprintRows(container, rows) {'),
    extractBalancedSource(appSource, 'function describeInstalledSize(installed, estimated) {'),
    extractBalancedSource(appSource, 'function updateDiarizationFootprint(diarization) {'),
    extractBalancedSource(appSource, 'function setAiAddonControlsDisabled(disabled) {'),
    extractBalancedSource(appSource, 'function applyAiAddonButtonState('),
    extractBalancedSource(appSource, 'function updateAiAddonSettings(status) {'),
    extractBalancedSource(appSource, 'async function cancelAiAddonSetup('),
    extractBalancedSource(appSource, 'function showAiAddonCheckFailure('),
    extractBalancedSource(appSource, 'async function refreshAiAddonSettings() {'),
    extractBalancedSource(appSource, 'async function refreshHomeAiAddonPrompt() {'),
    extractBalancedSource(appSource, 'async function withAiAddonAction('),
    extractBalancedSource(appSource, 'function requireAiAddonSetupSuccess('),
    extractBalancedSource(appSource, 'async function withAiAddonSetupAction('),
    extractBalancedSource(appSource, 'function setupAiAddonSettingsListeners() {'),
    extractBalancedSource(appSource, 'async function getCachedDistributionMode() {'),
    extractBalancedSource(appSource, 'function buildSpeakerRow('),
    extractBalancedSource(appSource, 'function setHistorySpeakerLabel('),
    extractBalancedSource(appSource, 'function updateSpeakerButton() {'),
    extractBalancedSource(appSource, 'function clearHistorySpeakers() {'),
    'const speakerSaveQueues = new Set();',
    extractBalancedSource(appSource, 'function getSpeakerSaveQueue(meeting) {'),
    extractBalancedSource(appSource, 'function getComingSpeakerName({ saveQueue, names }, speaker) {'),
    extractBalancedSource(appSource, 'function renderHistorySpeakers(meeting, segments) {'),
  ];
  vm.runInContext(sources.join('\n'), context);
  vm.runInContext('setupAiAddonSettingsListeners(); updateAiAddonSettings(aiAddonStatusSnapshot); updateHomeAiAddonCTA(aiAddonStatusSnapshot);', context);
  return context;
}

test('first-time Speakrs setup confirms download consent and leaves buttons unlocked on cancel', async () => {
  const cancelledCtx = createSpeakerSetupContext({
    platform: 'win32',
    isStoreBuild: true,
    hasNvidiaGpu: true,
    confirmResponses: [false],
  });

  await cancelledCtx.elements.get('setup-diarization-btn').click();
  assert.equal(cancelledCtx.confirmCalls.length, 1);
  assert.match(cancelledCtx.confirmCalls[0], /^Download Speaker Identification \(/);
  assert.doesNotMatch(cancelledCtx.confirmCalls[0], /token-free|No account or token/i);
  assert.match(cancelledCtx.confirmCalls[0], /31 MB/);
  assert.match(cancelledCtx.confirmCalls[0], /NVIDIA GPU and driver \(no CUDA Toolkit required\)/);
  assert.match(cancelledCtx.confirmCalls[0], /speaker names remain untouched/i);
  assert.equal(cancelledCtx.setupCalls.length, 0);
  assert.equal(cancelledCtx.elements.get('setup-diarization-btn').disabled, false);
  assert.equal(cancelledCtx.elements.get('home-setup-diarization-btn').disabled, false);
  assert.equal(cancelledCtx.elements.get('diarization-progress').style.display, 'none');

  const acceptedCtx = createSpeakerSetupContext({
    platform: 'darwin',
    confirmResponses: [true],
  });
  await acceptedCtx.elements.get('setup-diarization-btn').click();
  assert.equal(acceptedCtx.confirmCalls.length, 1);
  assert.match(acceptedCtx.confirmCalls[0], /260 MB/);
  assert.match(acceptedCtx.confirmCalls[0], /Apple Silicon \(CoreML\)/);
  assert.equal(acceptedCtx.setupCalls.length, 1);
  assert.equal(acceptedCtx.setupCalls[0].engine, 'speakrs');

  // Skip download consent only when pack is installed, valid, and not in an error state.
  const verifiedLocalCtx = createSpeakerSetupContext({
    platform: 'win32',
    hasNvidiaGpu: true,
    initialDiarization: {
      engine: 'speakrs',
      status: 'notConfigured',
      setupComplete: false,
      packCache: { installed: true, valid: true },
      availability: { supported: true, acceleration: 'cuda' },
    },
  });
  await verifiedLocalCtx.elements.get('setup-diarization-btn').click();
  assert.equal(verifiedLocalCtx.confirmCalls.length, 0);
  assert.equal(verifiedLocalCtx.setupCalls.length, 1);
  assert.equal(verifiedLocalCtx.setupCalls[0].engine, 'speakrs');

  // Corrupt packCache (installed: true, valid: false) with notConfigured MUST still prompt consent.
  const corruptPackCtx = createSpeakerSetupContext({
    platform: 'win32',
    hasNvidiaGpu: true,
    confirmResponses: [false],
    initialDiarization: {
      engine: 'speakrs',
      status: 'notConfigured',
      setupComplete: false,
      packCache: { installed: true, valid: false },
      availability: { supported: true, acceleration: 'cuda' },
    },
  });
  await corruptPackCtx.elements.get('setup-diarization-btn').click();
  assert.equal(corruptPackCtx.confirmCalls.length, 1);
  assert.equal(corruptPackCtx.setupCalls.length, 0);

  // Error status with installed packCache also requires download consent before retrying.
  const errorPackCtx = createSpeakerSetupContext({
    platform: 'win32',
    hasNvidiaGpu: true,
    confirmResponses: [true],
    initialDiarization: {
      engine: 'speakrs',
      status: 'error',
      setupComplete: false,
      packCache: { installed: true, valid: true },
      availability: { supported: true, acceleration: 'cuda' },
    },
  });
  await errorPackCtx.elements.get('setup-diarization-btn').click();
  assert.equal(errorPackCtx.confirmCalls.length, 1);
  assert.equal(errorPackCtx.setupCalls.length, 1);
});

test('Home speaker prompt shows live progress, wires cancel, and hides on ready or surfaces error retry', async () => {
  let resolveSetup;
  const ctx = createSpeakerSetupContext({
    platform: 'win32',
    hasNvidiaGpu: true,
    confirmResponses: [true],
    setupDiarizationImpl: () => new Promise((resolve) => { resolveSetup = resolve; }),
  });

  const homePrompt = ctx.elements.get('diarization-setup-prompt');
  const homeProgress = ctx.elements.get('home-diarization-progress');
  const homeBar = ctx.elements.get('home-diarization-progress-bar');
  const homeText = ctx.elements.get('home-diarization-progress-text');
  const homeCancelBtn = ctx.elements.get('home-cancel-diarization-btn');
  const homeSetupBtn = ctx.elements.get('home-setup-diarization-btn');

  assert.equal(homePrompt.style.display, 'flex');

  const setupFlight = homeSetupBtn.click();
  await Promise.resolve();

  // Live downloading and validating progress keeps Home prompt visible even if status transitions.
  ctx.handleAiAddonProgress({
    feature: 'diarization',
    phase: 'downloading',
    status: 'downloading',
    percent: 45,
    downloadedBytes: 14 * 1024 * 1024,
    totalBytes: 31 * 1024 * 1024,
    message: 'Downloading Speakrs model',
  });
  ctx.updateHomeAiAddonCTA({
    features: {
      diarization: { status: 'downloading', setupComplete: false, availability: { supported: true } },
      summary: { status: 'ready', setupComplete: true },
    },
  });
  assert.equal(homePrompt.style.display, 'flex');
  assert.equal(homeProgress.style.display, 'block');
  assert.equal(homeBar.style.width, '45%');
  assert.match(homeText.textContent, /45%/);
  assert.equal(homeCancelBtn.style.display, 'inline-flex');

  ctx.handleAiAddonProgress({
    feature: 'diarization',
    phase: 'validating',
    status: 'validating',
    percent: 90,
    message: 'Validating Speakrs',
  });
  ctx.updateHomeAiAddonCTA({
    features: {
      diarization: { status: 'validating', setupComplete: false, availability: { supported: true } },
      summary: { status: 'ready', setupComplete: true },
    },
  });
  assert.equal(homePrompt.style.display, 'flex');
  assert.equal(homeBar.style.width, '90%');

  // Home cancel button triggers the same cancelDiarizationSetup IPC flow.
  await homeCancelBtn.click();
  assert.equal(ctx.cancelCalls.length, 1);
  assert.equal(ctx.aiAddonDownloadState.diarization.cancelling, true);

  // Ready state hides Home prompt immediately.
  ctx.aiAddonDownloadState.diarization.cancelling = false;
  resolveSetup({
    features: {
      diarization: {
        engine: 'speakrs',
        status: 'ready',
        setupComplete: true,
        availability: { supported: true, acceleration: 'cuda' },
      },
      summary: { status: 'ready', setupComplete: true },
    },
  });
  await setupFlight;
  assert.equal(homePrompt.style.display, 'none');

  // Error state keeps Home prompt visible with .is-error and unlocked retry button.
  const errCtx = createSpeakerSetupContext({
    platform: 'win32',
    hasNvidiaGpu: true,
    confirmResponses: [true],
    setupDiarizationImpl: async () => ({
      features: {
        diarization: {
          engine: 'speakrs',
          status: 'error',
          error: 'Download checksum verification failed.',
          setupComplete: false,
          availability: { supported: true, acceleration: 'cuda' },
        },
        summary: { status: 'ready', setupComplete: true },
      },
    }),
  });
  await errCtx.elements.get('home-setup-diarization-btn').click();
  assert.equal(errCtx.elements.get('diarization-setup-prompt').style.display, 'flex');
  assert.equal(errCtx.elements.get('diarization-setup-prompt').classList.contains('is-error'), true);
  assert.equal(errCtx.elements.get('home-setup-diarization-btn').disabled, false);
  assert.equal(errCtx.elements.get('home-setup-diarization-btn').textContent, 'Retry setup');
  errCtx.clearAiAddonProgressHideTimer('diarization');
});

test('Settings footprint surfaces platform prerequisite strings for Direct/Store Windows, macOS, and Linux', () => {
  const readFootprintPairs = (ctx) => ctx.elements.get('diarization-footprint').children.map((row) => {
    assert.equal(row.className, 'footprint-row');
    assert.equal(row.children.length, 2);
    assert.equal(row.children[0].className, 'footprint-label');
    assert.equal(row.children[1].className, 'footprint-value');
    return `${row.children[0].textContent}: ${row.children[1].textContent}`;
  });
  for (const scenario of [
    { platform: 'win32', isStoreBuild: false, expectedHardware: 'Hardware: NVIDIA GPU and driver (no CUDA Toolkit required)' },
    { platform: 'win32', isStoreBuild: true, expectedHardware: 'Hardware: NVIDIA GPU and driver (no CUDA Toolkit required)' },
    { platform: 'darwin', isStoreBuild: false, expectedHardware: 'Hardware: Apple Silicon (CoreML)' },
    { platform: 'linux', isStoreBuild: false, expectedHardware: 'Hardware: NVIDIA GPU and driver (no CUDA Toolkit required)' },
  ]) {
    const ctx = createSpeakerSetupContext({ platform: scenario.platform, isStoreBuild: scenario.isStoreBuild });
    const rows = readFootprintPairs(ctx);
    assert.ok(rows.includes(scenario.expectedHardware), `missing ${scenario.expectedHardware} in ${JSON.stringify(rows)}`);
    assert.ok(rows.some((r) => /speaker names remain untouched/i.test(r)));
    // Ordinary notConfigured state suppresses duplicate status text in Settings when footprint already explains it.
    assert.equal(ctx.elements.get('diarization-status-text').hidden, true);
    assert.equal(ctx.elements.get('diarization-status-text').textContent, '');
  }
});

test('Settings gives the reason why Speaker Identification cannot be set up, without repeating the card', () => {
  const textFor = (options) => createSpeakerSetupContext({ platform: 'win32', ...options }).elements.get('diarization-status-text').textContent;
  const feature = { engine: 'speakrs', status: 'notConfigured', setupComplete: false, availability: { supported: true, acceleration: 'cuda' } };
  assert.equal(textFor({ initialDiarization: { ...feature, cliPresent: false, cliMissingMessage: 'Speakrs CLI is not available.' } }),
    'Speakrs CLI is not available.');
  assert.equal(textFor({ hasNvidiaGpu: false }),
    'Requires an NVIDIA GPU (CUDA); none was detected on this Windows PC.');
});

test('Recording detail renders error recovery CTA and non-labeled setup hint navigating to Settings #diarization-addon-card', async () => {
  const ctx = createSpeakerSetupContext({ platform: 'darwin' });
  const container = ctx.elements.get('meeting-transcript');
  const card = ctx.elements.get('diarization-addon-card');

  // Recording-level diarization error banner
  ctx.renderMeetingDiarizationStatus({
    id: 'm_err',
    transcriptionStatus: 'completed',
    transcript: '**[00:00 - 00:04]** Hello there.',
    ai: { diarization: { status: 'error', error: 'CoreML failed to initialize.' } },
  }, container);

  const errorBanner = container.children[0];
  assert.ok(errorBanner);
  assert.equal(errorBanner.classList.contains('is-error'), true);
  assert.equal(errorBanner.children[0].children[0].textContent, 'Speaker Identification failed for this recording. The transcript was saved without speaker labels.');
  const errorCta = errorBanner.children[1];
  assert.equal(errorCta.textContent, 'Open Speaker Identification');

  await errorCta.click();
  assert.deepEqual(ctx.activatedTabs, ['settings']);
  assert.equal(card.scrolledIntoView.length, 1);
  assert.equal(ctx.elements.get('setup-diarization-btn').focused, true);

  // Completed recording without speaker labels shows setup hint banner
  container.replaceChildren();
  ctx.renderMeetingDiarizationStatus({
    id: 'm_hint',
    transcriptionStatus: 'completed',
    transcript: '**[00:00 - 00:04]** Plain transcript without labels.',
  }, container);

  const hintBanner = container.children[0];
  assert.ok(hintBanner);
  assert.equal(hintBanner.classList.contains('is-hint'), true);
  assert.match(hintBanner.children[0].children[0].textContent, /Apple Silicon \(CoreML\)/);
  assert.equal(hintBanner.children[1].textContent, 'Set up Speaker Identification');

  // Nobody speaks in this one, so there is nothing to set up or repair.
  container.replaceChildren();
  ctx.renderMeetingDiarizationStatus({
    id: 'm_none',
    transcriptionStatus: 'completed',
    transcript: '**[00:00 - 00:04]** La la la.',
    ai: { diarization: { status: 'completed', speakerCount: 0 } },
  }, container);
  const [noticeBanner] = container.children;
  assert.equal(noticeBanner.classList.contains('is-error'), false);
  assert.equal(noticeBanner.children[0].children[0].textContent, 'No speakers were found.');
  assert.equal(noticeBanner.children.length, 1, 'no button');
});

test('Historical Pyannote/Speakrs speakerNames remain editable and unobstructed when Speakrs is notConfigured', () => {
  const ctx = createSpeakerSetupContext({ platform: 'win32', hasNvidiaGpu: true });
  const container = ctx.elements.get('meeting-transcript');
  const legacyMeeting = {
    id: 'm_legacy',
    transcriptionStatus: 'completed',
    transcript: '**[00:00 - 00:06]** **Speaker 1:** Legacy Pyannote meeting.',
    ai: {
      diarization: {
        engine: 'pyannote',
        status: 'ready',
        speakerNames: { 'Speaker 1': 'Alice' },
      },
    },
  };

  const segments = ctx.parseTranscriptMarkdownSegments(legacyMeeting.transcript);
  ctx.renderHistorySpeakers(legacyMeeting, segments);
  ctx.renderMeetingDiarizationStatus(legacyMeeting, container);

  assert.equal(ctx.elements.get('history-speaker-toggle').hidden, false);
  const input = ctx.historySpeakers.fields.get('Speaker 1');
  assert.ok(input);
  assert.equal(input.value, 'Alice');
  assert.equal(container.children.length, 0);
});

test('setupDiarization rejecting with ECONNRESET while manifest stays notConfigured unlocks immediately, hides Cancel, and shows Home Retry setup', async () => {
  const ctx = createSpeakerSetupContext({
    platform: 'win32',
    hasNvidiaGpu: true,
    confirmResponses: [true],
    setupDiarizationImpl: async () => {
      throw new Error('ECONNRESET');
    },
  });

  await ctx.elements.get('home-setup-diarization-btn').click();

  // Buttons unlock immediately (no 5s lockup)
  assert.equal(ctx.elements.get('setup-diarization-btn').disabled, false);
  assert.equal(ctx.elements.get('home-setup-diarization-btn').disabled, false);

  // Cancel buttons are hidden even though "ECONNRESET" lacks error/failed keywords
  assert.equal(ctx.elements.get('cancel-diarization-btn').style.display, 'none');
  assert.equal(ctx.elements.get('home-cancel-diarization-btn').style.display, 'none');
  assert.equal(ctx.aiAddonDownloadState.diarization.terminal, true);
  assert.equal(ctx.aiAddonDownloadState.diarization.error, true);

  // Home prompt shows .is-error, failure message, and Retry setup label
  const homePrompt = ctx.elements.get('diarization-setup-prompt');
  assert.equal(homePrompt.style.display, 'flex');
  assert.equal(homePrompt.classList.contains('is-error'), true);
  assert.equal(ctx.elements.get('home-diarization-progress-text').textContent, 'Speaker Identification was not set up. The internet connection did not work. Check it, then try again.');
  assert.match(ctx.elements.get('diarization-setup-prompt-message').textContent, /^Adds speaker labels to new transcripts/, 'the reason stands there once');
  assert.equal(ctx.aiAddonDownloadState.diarization.details, 'ECONNRESET');
  assert.equal(ctx.elements.get('home-setup-diarization-btn').textContent, 'Retry setup');
  ctx.clearAiAddonProgressHideTimer('diarization');

  // Cancellation rejection (AI_ADDON_SETUP_CANCELLED) also unlocks immediately and hides Cancel without .is-error
  const cancelCtx = createSpeakerSetupContext({
    platform: 'win32',
    hasNvidiaGpu: true,
    confirmResponses: [true],
    setupDiarizationImpl: async () => {
      const err = new Error('Cancelled.');
      err.code = 'AI_ADDON_SETUP_CANCELLED';
      throw err;
    },
  });
  await cancelCtx.elements.get('home-setup-diarization-btn').click();
  assert.equal(cancelCtx.elements.get('home-setup-diarization-btn').disabled, false);
  assert.equal(cancelCtx.elements.get('home-cancel-diarization-btn').style.display, 'none');
  assert.equal(cancelCtx.aiAddonDownloadState.diarization.terminal, true);
  assert.equal(cancelCtx.aiAddonDownloadState.diarization.error, false);
  assert.equal(cancelCtx.elements.get('diarization-setup-prompt').classList.contains('is-error'), false);
  cancelCtx.clearAiAddonProgressHideTimer('diarization');
});

test('standalone updateAiAddonSettings preserves Home Retry setup and applyAiAddonButtonState preserves busy label while is-loading', () => {
  const errSnapshot = {
    features: {
      diarization: {
        engine: 'speakrs',
        status: 'error',
        error: 'Driver probe failed.',
        setupComplete: false,
        availability: { supported: true, acceleration: 'cuda' },
      },
      summary: { status: 'ready', setupComplete: true },
    },
  };
  const ctx = createSpeakerSetupContext({
    platform: 'win32',
    hasNvidiaGpu: true,
    initialDiarization: errSnapshot.features.diarization,
  });

  const homeBtn = ctx.elements.get('home-setup-diarization-btn');
  assert.equal(homeBtn.textContent, 'Retry setup');

  // Calling updateAiAddonSettings standalone must NOT overwrite Home's 'Retry setup'
  ctx.updateAiAddonSettings(errSnapshot);
  assert.equal(homeBtn.textContent, 'Retry setup');

  // While .is-loading is set, applyAiAddonButtonState preserves 'Setting up...'
  ctx.setButtonBusy(homeBtn, true, 'Setting up…');
  assert.equal(homeBtn.textContent, 'Setting up…');
  assert.equal(homeBtn.classList.contains('is-loading'), true);

  ctx.applyAiAddonButtonState({
    setupButton: homeBtn,
    controlState: { canConfigure: true, canValidate: false, canRemove: false },
    setupLabel: 'Enable Speaker Identification',
  });
  assert.equal(homeBtn.textContent, 'Setting up…');
  assert.equal(homeBtn.disabled, true);
});

test('cachedDistributionMode starts null, resolves cleanly, and refreshAiAddonSettings refreshes open History banner without duplication', async () => {
  const openMeeting = {
    id: 'm_open',
    transcriptionStatus: 'completed',
    transcript: '**[00:00 - 00:04]** Plain transcript.',
  };
  let status = {
    features: {
      diarization: {
        engine: 'speakrs',
        status: 'notConfigured',
        setupComplete: false,
        availability: { supported: true, acceleration: 'cuda' },
      },
      summary: { status: 'ready', setupComplete: true },
    },
  };

  const ctx = createSpeakerSetupContext({
    platform: 'win32',
    isStoreBuild: true,
    hasNvidiaGpu: true,
    initialCachedDistributionMode: null,
    getDistributionModeImpl: async () => ({ distributionMode: 'store', isStoreBuild: true }),
    getAiAddonStatusImpl: async () => status,
    initialDiarization: status.features.diarization,
    meetings: [openMeeting],
    currentMeetingId: 'm_open',
  });

  const transcriptEl = ctx.elements.get('meeting-transcript');
  ctx.renderMeetingDiarizationStatus(openMeeting, transcriptEl);
  ctx.renderMeetingDiarizationStatus(openMeeting, transcriptEl);
  // Wait for async getCachedDistributionMode resolution triggered inside renderMeetingDiarizationStatus
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(ctx.cachedDistributionMode?.isStoreBuild, true);
  assert.equal(transcriptEl.querySelectorAll('.recording-speaker-banner').length, 1);

  // Transition diarization to ready and call refreshAiAddonSettings -> open recording banner is removed
  status = {
    features: {
      diarization: {
        engine: 'speakrs',
        status: 'ready',
        setupComplete: true,
        availability: { supported: true, acceleration: 'cuda' },
      },
      summary: { status: 'ready', setupComplete: true },
    },
  };
  await ctx.refreshAiAddonSettings();
  assert.equal(transcriptEl.querySelectorAll('.recording-speaker-banner').length, 0);

  // Transition back to notConfigured and call refreshHomeAiAddonPrompt -> single hint banner restored
  status = {
    features: {
      diarization: {
        engine: 'speakrs',
        status: 'notConfigured',
        setupComplete: false,
        availability: { supported: true, acceleration: 'cuda' },
      },
      summary: { status: 'ready', setupComplete: true },
    },
  };
  await ctx.refreshHomeAiAddonPrompt();
  assert.equal(transcriptEl.querySelectorAll('.recording-speaker-banner').length, 1);
});

test('updateDiarizationFootprint handles unsupported Linux/Store Windows, unknown platform fallback, and Direct Windows missing GPU note', () => {
  const readFootprintPairs = (ctx) => ctx.elements.get('diarization-footprint').children.map((row) => (
    `${row.children[0].textContent}: ${row.children[1].textContent}`
  ));
  const linuxUnsupported = createSpeakerSetupContext({
    platform: 'linux',
    initialDiarization: {
      engine: 'speakrs',
      status: 'unsupported',
      setupComplete: false,
      availability: { supported: false, reason: 'Requires managed CUDA 12.' },
    },
  });
  assert.deepEqual(
    readFootprintPairs(linuxUnsupported),
    ['Platform: unsupported', 'Runtime: disabled'],
  );

  const storeWinUnsupported = createSpeakerSetupContext({
    platform: 'win32',
    isStoreBuild: true,
    hasNvidiaGpu: false,
    initialDiarization: {
      engine: 'speakrs',
      status: 'unsupported',
      setupComplete: false,
      availability: { supported: false, reason: 'NVIDIA GPU driver not found.' },
    },
  });
  assert.deepEqual(
    readFootprintPairs(storeWinUnsupported),
    ['Platform: unsupported', 'Runtime: disabled'],
  );

  const unknownPlatform = createSpeakerSetupContext({
    platform: 'unknown',
    initialDiarization: {
      engine: 'speakrs',
      status: 'notConfigured',
      setupComplete: false,
      availability: { supported: true },
      storage: {},
    },
  });
  const unknownRows = readFootprintPairs(unknownPlatform);
  assert.equal(unknownRows.some((r) => /31 MB/.test(r)), false);

  const winDirectNoGpu = createSpeakerSetupContext({
    platform: 'win32',
    isStoreBuild: false,
    hasNvidiaGpu: false,
  });
  assert.equal(winDirectNoGpu.elements.get('diarization-status-text').hidden, false);
  assert.match(
    winDirectNoGpu.elements.get('diarization-status-text').textContent,
    /Requires an NVIDIA GPU \(CUDA\); none was detected on this Windows PC/,
  );
  assert.equal(winDirectNoGpu.elements.get('setup-diarization-btn').disabled, false);

  const css = readStyles();
  assert.ok(css.includes('.recording-speaker-banner .recording-speaker-banner-message'));
});

test('late cancel refusal preserves a real terminal failure', async () => {
  let rejectSetup, resolveCancel;
  const ctx = createSpeakerSetupContext({
    setupDiarizationImpl: () => new Promise((_resolve, reject) => { rejectSetup = reject; }),
    cancelDiarizationImpl: () => new Promise((resolve) => { resolveCancel = resolve; }),
  });
  const setup = ctx.elements.get('home-setup-diarization-btn').click();
  await new Promise((resolve) => setImmediate(resolve));
  const cancel = ctx.elements.get('home-cancel-diarization-btn').click();
  rejectSetup(new Error('Driver probe failed.'));
  await setup;
  assert.equal(ctx.aiAddonDownloadState.diarization.error, true);
  resolveCancel({ canceled: false });
  await cancel;
  assert.equal(ctx.aiAddonDownloadState.diarization.terminal, true);
  assert.equal(ctx.aiAddonDownloadState.diarization.error, true);
  assert.match(ctx.aiAddonDownloadState.diarization.message, /^Speaker Identification was not set up\. The NVIDIA GPU could not be checked\./);
  assert.equal(ctx.aiAddonDownloadState.diarization.details, 'Driver probe failed.');
  ctx.clearAiAddonProgressHideTimer('diarization');
});

test('serialized admission cancellation is not logged as setup failure', async () => {
  const ctx = createSpeakerSetupContext({
    setupDiarizationImpl: async () => { throw new Error("Error invoking remote method 'setup-diarization': Error: Speaker Identification setup was cancelled."); },
  });
  await ctx.elements.get('home-setup-diarization-btn').click();
  assert.equal(ctx.aiAddonDownloadState.diarization.error, false);
  assert.equal(ctx.logs.some((entry) => entry.level === 'error'), false);
  ctx.clearAiAddonProgressHideTimer('diarization');
});

test('refused speaker cancel restores the active progress message', async () => {
  let resolveSetup, resolveCancel;
  const ctx = createSpeakerSetupContext({
    setupDiarizationImpl: () => new Promise((resolve) => { resolveSetup = resolve; }),
    cancelDiarizationImpl: () => new Promise((resolve) => { resolveCancel = resolve; }),
  });
  const setup = ctx.elements.get('home-setup-diarization-btn').click();
  await new Promise((resolve) => setImmediate(resolve));
  ctx.handleAiAddonProgress({ feature: 'diarization', phase: 'validating', message: 'Checking the speaker model.' });
  const previous = ctx.aiAddonDownloadState.diarization.message;
  const cancel = ctx.elements.get('home-cancel-diarization-btn').click();
  resolveCancel({ canceled: false });
  await cancel;
  assert.equal(ctx.aiAddonDownloadState.diarization.cancelling, false);
  assert.equal(ctx.aiAddonDownloadState.diarization.message, previous);
  resolveSetup({ features: { diarization: { status: 'ready', setupComplete: true }, summary: { status: 'ready' } } });
  await setup;
});

test('rejected speaker cancel restores active progress and reports the error', async () => {
  let resolveSetup, rejectCancel;
  const ctx = createSpeakerSetupContext({
    setupDiarizationImpl: () => new Promise((resolve) => { resolveSetup = resolve; }),
    cancelDiarizationImpl: () => new Promise((_resolve, reject) => { rejectCancel = reject; }),
  });
  const setup = ctx.elements.get('home-setup-diarization-btn').click();
  await new Promise((resolve) => setImmediate(resolve));
  ctx.handleAiAddonProgress({ feature: 'diarization', phase: 'validating', message: 'Checking the speaker model.' });
  const previous = ctx.aiAddonDownloadState.diarization.message;
  const cancel = ctx.elements.get('home-cancel-diarization-btn').click();
  rejectCancel(new Error('Cancellation unavailable'));
  await cancel;
  assert.equal(ctx.aiAddonDownloadState.diarization.cancelling, false);
  assert.equal(ctx.aiAddonDownloadState.diarization.message, previous);
  assert.ok(ctx.logs.some((entry) => entry.level === 'error' && entry.msg.includes('Cancellation unavailable')));
  resolveSetup({ features: { diarization: { status: 'ready', setupComplete: true }, summary: { status: 'ready' } } });
  await setup;
});

test('rejected speaker cancel preserves a concurrent terminal result', async () => {
  let resolveSetup, rejectCancel;
  const ctx = createSpeakerSetupContext({
    setupDiarizationImpl: () => new Promise((resolve) => { resolveSetup = resolve; }),
    cancelDiarizationImpl: () => new Promise((_resolve, reject) => { rejectCancel = reject; }),
  });
  const setup = ctx.elements.get('home-setup-diarization-btn').click();
  await new Promise((resolve) => setImmediate(resolve));
  const cancel = ctx.elements.get('home-cancel-diarization-btn').click();
  ctx.handleAiAddonProgress({ feature: 'diarization', phase: 'error', status: 'error', message: 'Validation failed.' });
  rejectCancel(new Error('Cancellation unavailable'));
  await cancel;
  assert.equal(ctx.aiAddonDownloadState.diarization.terminal, true);
  assert.equal(ctx.aiAddonDownloadState.diarization.error, true);
  assert.match(ctx.aiAddonDownloadState.diarization.message, /^Speaker Identification was not set up\. /);
  assert.equal(ctx.aiAddonDownloadState.diarization.details, 'Validation failed.');
  resolveSetup({ features: { diarization: { status: 'error', setupComplete: false }, summary: { status: 'ready' } } });
  await setup;
  ctx.clearAiAddonProgressHideTimer('diarization');
});

test('shared setup handler retains summary cancellation behavior', async () => {
  for (const [cancelling, message] of [[true, 'serialized failure'], [false, "Error invoking remote method: Error: Summaries & Chat setup was cancelled."]]) {
    const ctx = createSpeakerSetupContext();
    ctx.aiAddonDownloadState.summary.cancelling = cancelling;
    await ctx.withAiAddonSetupAction('summary', ctx.elements.get('setup-summary-btn'), 'Installing…', 'Summary model setup', async () => { throw new Error(message); });
    assert.equal(ctx.aiAddonDownloadState.summary.terminal, true);
    assert.equal(ctx.aiAddonDownloadState.summary.error, false);
    ctx.clearAiAddonProgressHideTimer('summary');
  }
});

function createFakeClock() {
  let nextId = 1;
  let now = 0;
  const timers = new Map();
  return {
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      timers.set(id, { fn, at: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.entry.at)) {
            earliest = { id, entry };
          }
        }
        if (!earliest) break;
        now = earliest.entry.at;
        timers.delete(earliest.id);
        earliest.entry.fn();
      }
      now = target;
    },
  };
}

function createClockedSetupContext(options = {}) {
  const clock = createFakeClock();
  const ctx = createSpeakerSetupContext(options);
  ctx.setTimeout = clock.setTimeout;
  ctx.clearTimeout = clock.clearTimeout;
  return { ctx, clock };
}

test('setup failure stays visible past 5s for Speaker ID and wizard, and clears on retry, cancel, or ready status', async () => {
  const onboardingHelpers = require('../../src/renderer/onboarding-wizard-step-helpers');
  const failMessage = 'Download failed: could not connect to the download server.';
  const shownMessage = 'Speaker Identification was not set up. The download server could not be reached. Check your internet connection, then try again.';
  let backendDiarizationStatus = {
    engine: 'speakrs',
    status: 'notConfigured',
    setupComplete: false,
    availability: { supported: true, acceleration: 'cuda' },
  };
  const { ctx, clock } = createClockedSetupContext({
    setupDiarizationImpl: async () => {
      throw new Error(failMessage);
    },
    getAiAddonStatusImpl: async () => ({
      features: {
        diarization: backendDiarizationStatus,
        summary: { status: 'ready', setupComplete: true },
      },
    }),
  });

  // Failure from catch stays past 60s on both Settings and wizard errorText
  await ctx.elements.get('setup-diarization-btn').click();
  clock.advance(60000);
  assert.equal(ctx.aiAddonDownloadState.diarization.error, true);
  assert.equal(ctx.elements.get('diarization-progress').style.display, 'block');
  assert.equal(ctx.elements.get('diarization-progress-text').textContent, shownMessage);
  const wizardAfterCatch = onboardingHelpers.buildOnboardingAddonsStepView({
    aiStatus: ctx.aiAddonStatusSnapshot,
    platform: 'win32',
    hasNvidiaGpu: true,
    diarizationProgress: ctx.aiAddonDownloadState.diarization,
  });
  assert.equal(wizardAfterCatch.diarization.errorText, shownMessage);

  // Starting setup again clears the stale failure immediately
  let resolveRetry;
  const retryPromise = ctx.withAiAddonSetupAction(
    'diarization',
    ctx.elements.get('setup-diarization-btn'),
    'Setting up…',
    'Speaker Identification setup',
    () => new Promise((resolve) => { resolveRetry = resolve; }),
  );
  assert.equal(ctx.aiAddonDownloadState.diarization.error, false);
  assert.equal(ctx.aiAddonDownloadState.diarization.message, '');

  // Failure arriving as a progress event also stays past 60s
  ctx.handleAiAddonProgress({
    feature: 'diarization',
    phase: 'error',
    status: 'error',
    message: 'Progress failure.',
  });
  clock.advance(60000);
  assert.equal(ctx.aiAddonDownloadState.diarization.error, true);
  assert.equal(ctx.elements.get('diarization-progress').style.display, 'block');
  assert.equal(ctx.elements.get('diarization-progress-text').textContent, 'Speaker Identification was not set up. Try again. If it still fails, restart AvaNevis.');
  assert.equal(ctx.aiAddonDownloadState.diarization.details, 'Progress failure.');

  // A later ready status clears the error
  backendDiarizationStatus = { status: 'ready', setupComplete: true, availability: { supported: true, acceleration: 'cuda' } };
  resolveRetry({
    features: {
      diarization: backendDiarizationStatus,
      summary: { status: 'ready', setupComplete: true },
    },
  });
  await retryPromise;
  clock.advance(60000);
  assert.equal(ctx.aiAddonDownloadState.diarization.error, false);
  assert.equal(ctx.elements.get('diarization-progress').style.display, 'none');

  // Cancel still clears itself after the short delay
  ctx.handleAiAddonProgress({ feature: 'diarization', phase: 'cancelled', message: 'Cancelled.' });
  clock.advance(6000);
  assert.equal(ctx.aiAddonDownloadState.diarization.active, false);
});

test('Summaries & Chat setup failure stays visible past 5s and clears on ready status or new start', async () => {
  const { ctx, clock } = createClockedSetupContext({
    getAiAddonStatusImpl: async () => ({
      features: {
        diarization: { status: 'ready', setupComplete: true },
        summary: { status: 'notConfigured', setupComplete: false },
      },
    }),
  });
  const failMessage = 'Network unavailable.';
  await ctx.withAiAddonSetupAction(
    'summary',
    ctx.elements.get('setup-summary-btn'),
    'Installing…',
    'Summaries & Chat setup',
    async () => { throw new Error(failMessage); },
  );
  clock.advance(60000);
  assert.equal(ctx.aiAddonDownloadState.summary.error, true);
  assert.equal(ctx.aiAddonDownloadState.summary.active, true);
  assert.equal(ctx.aiAddonDownloadState.summary.message, 'Summaries & Chat was not set up. The internet connection did not work. Check it, then try again.');
  assert.equal(ctx.aiAddonDownloadState.summary.details, failMessage);

  // Ready status clears the stale failure
  ctx.updateAiAddonSettings({
    features: {
      diarization: { status: 'ready', setupComplete: true },
      summary: { status: 'ready', setupComplete: true },
    },
  });
  clock.advance(60000);
  assert.equal(ctx.aiAddonDownloadState.summary.error, false);
  assert.equal(ctx.aiAddonDownloadState.summary.active, false);
});

test('one failed setup logs one error entry in each log whether sent by progress, catch, or both', async () => {
  const { loadRendererPage } = require('./renderer-page-helpers');
  let onProgress = null;
  const activityLog = [];
  const addonLog = [];
  const { page, byId } = loadRendererPage({
    electronAPI: {
      getAiAddonStatus: async () => ({
        features: {
          diarization: {
            engine: 'speakrs',
            status: 'notConfigured',
            setupComplete: false,
            availability: { supported: true, acceleration: 'cuda' },
          },
          summary: { status: 'ready', setupComplete: true },
        },
      }),
      onAiAddonProgress: (listener) => {
        onProgress = listener;
        return () => { onProgress = null; };
      },
    },
  });
  page.addLog = (msg, level = 'info') => activityLog.push({ msg, level });
  page.appendAiAddonLog = (text) => addonLog.push(text);
  page.setupAiAddonSettingsListeners();

  // Case 1: same failure arrives via progress event AND catch
  const bothMessage = 'Download failed: could not connect to the download server.';
  await page.withAiAddonSetupAction(
    'diarization',
    byId('setup-diarization-btn'),
    'Setting up…',
    'Speaker Identification setup',
    async () => {
      onProgress({ feature: 'diarization', phase: 'error', status: 'error', message: bothMessage });
      throw new Error(bothMessage);
    },
  );
  assert.deepEqual(activityLog, [{ msg: bothMessage, level: 'error' }]);
  assert.deepEqual(addonLog, [`ERROR: ${bothMessage}`]);

  // Case 2: failure arrives only via catch (retry resets the flag)
  activityLog.length = 0;
  addonLog.length = 0;
  const catchOnlyMessage = 'Connection reset by peer.';
  await page.withAiAddonSetupAction(
    'diarization',
    byId('setup-diarization-btn'),
    'Setting up…',
    'Speaker Identification setup',
    async () => {
      throw new Error(catchOnlyMessage);
    },
  );
  assert.deepEqual(activityLog, [{ msg: catchOnlyMessage, level: 'error' }]);
  assert.deepEqual(addonLog, [`ERROR: ${catchOnlyMessage}`]);

  // Case 3: failure arrives only via progress event
  activityLog.length = 0;
  addonLog.length = 0;
  const progressOnlyMessage = 'Checksum verification failed.';
  onProgress({ feature: 'diarization', phase: 'downloading', percent: 40, message: 'Downloading…' });
  activityLog.length = 0;
  addonLog.length = 0;
  onProgress({ feature: 'diarization', phase: 'error', status: 'error', message: progressOnlyMessage });
  assert.deepEqual(activityLog, [{ msg: progressOnlyMessage, level: 'error' }]);
  assert.deepEqual(addonLog, [`ERROR: ${progressOnlyMessage}`]);
});

test('a speaker download that was stopped offers Resume with the amount, and asks nothing again', async () => {
  const downloadFacts = { totalBytes: 31000000, savedBytes: 12000000, upperBound: false, parts: [] };
  for (const [startedDownload, label, questions] of [[true, 'Resume', 0], [false, 'Set up Speaker Identification', 1]]) {
    const ctx = createSpeakerSetupContext({ startedDownload, initialDiarization: { status: 'notConfigured', cliPresent: true, storage: { downloadFacts } } });
    assert.equal(ctx.elements.get('setup-diarization-btn').textContent, label);
    if (startedDownload) assert.equal(ctx.elements.get('diarization-status-text').textContent, 'Your progress was saved. Resume where you left off. 12 of 31 MB');
    assert.equal(ctx.elements.get('diarization-status-badge')?.textContent === 'Paused', startedDownload);
    await ctx.elements.get('setup-diarization-btn').click();
    assert.deepEqual([ctx.confirmCalls.length, ctx.setupCalls.length], [questions, 1], label);
    if (startedDownload) {
      ctx.handleAiAddonProgress({ feature: 'diarization', phase: 'downloading', percent: 50, message: 'Downloading…', continuedFromBytes: 12000000 });
      assert.equal(ctx.elements.get('diarization-status-text').hidden, true, 'the running download says by itself what is saved');
      assert.notEqual(ctx.elements.get('diarization-status-badge').textContent, 'Paused');
    }
  }
});
