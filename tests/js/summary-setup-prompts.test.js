'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const historyDetailHelpers = require('../../src/renderer/history-detail-helpers');
const aiAddonUiHelpers = require('../../src/renderer/ai-addon-ui-helpers');

const {
  SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY,
  buildAiAddonControlState,
  buildHomeAiAddonPrompt,
  getEmptySummaryPlaceholderMessage,
  hasSummaryBrokenInstall,
  isSummaryHardwareEligible,
  readSummarySetupPromptsDismissed,
  shouldShowChatOnboardingPrompt,
  shouldShowSummarySetupPrompt,
  writeSummarySetupPromptsDismissed,
} = historyDetailHelpers;

const { getAiAddonPrerequisitePrompt } = aiAddonUiHelpers;

const APP_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const HTML_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const CSS_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'styles.css'), 'utf8').replace(/\r\n/g, '\n');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    snapshot() {
      return Object.fromEntries(map.entries());
    },
  };
}

function makeFakeElement(id) {
  const classes = new Set();
  const listeners = new Map();
  const attributes = new Map();
  return {
    id,
    hidden: false,
    disabled: false,
    textContent: '',
    title: '',
    value: '',
    dataset: {},
    style: { display: '' },
    children: [],
    classList: {
      add(...names) { names.forEach((n) => classes.add(n)); },
      remove(...names) { names.forEach((n) => classes.delete(n)); },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
      },
      contains(name) { return classes.has(name); },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      for (const fn of listeners.get('click') || []) {
        fn({ stopPropagation() {} });
      }
      if (typeof this.onclick === 'function') {
        this.onclick({ stopPropagation() {} });
      }
    },
    add(option) { this.children.push(option); },
    replaceChildren(...items) { this.children = [...items]; },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    querySelector(sel) {
      if (sel === '.placeholder.error') {
        return classes.has('has-error-placeholder') ? {} : null;
      }
      return null;
    },
  };
}

function createPromptRendererHarness({
  platform = 'win32',
  arch = 'x64',
  hasNvidiaGpu = true,
  gpuInfo = null,
  cudaInfo = null,
  systemCuda = null,
  isStoreBuild = false,
  storage = createMemoryStorage(),
  throwingLocalStorageGetter = false,
  aiStatus = null,
  currentMeetingId = null,
  summaryGenerationMeetingId = null,
} = {}) {
  const ids = [
    'ai-addon-cta-row',
    'ai-addon-cta',
    'ai-addon-cta-title',
    'ai-addon-cta-sub',
    'ai-addon-cta-dismiss',
    'diarization-setup-prompt',
    'chat-onboarding-card',
    'chat-onboarding-reason',
    'chat-open-ai-settings-btn',
    'chat-onboarding-dismiss-btn',
    'chat-send-btn',
    'chat-input',
    'chat-model-select',
    'chat-model-label',
    'chat-manage-models',
    'meeting-summary',
  ];
  const elements = new Map(ids.map((id) => [id, makeFakeElement(id)]));
  elements.get('ai-addon-cta-row').style.display = 'none';
  elements.get('ai-addon-cta').style.display = 'none';
  elements.get('diarization-setup-prompt').style.display = 'none';
  elements.get('chat-onboarding-card').hidden = true;

  const historyBindingsStart = APP_SOURCE.indexOf('const {\n  buildAiAddonControlState,');
  const historyBindingsEnd = APP_SOURCE.indexOf('} = window.historyDetailHelpers;', historyBindingsStart) + '} = window.historyDetailHelpers;'.length;
  assert.ok(historyBindingsStart >= 0 && historyBindingsEnd > historyBindingsStart, 'app.js must destructure window.historyDetailHelpers');
  const historyBindingsSlice = APP_SOURCE.slice(historyBindingsStart, historyBindingsEnd);

  const homeSlice = APP_SOURCE.slice(
    APP_SOURCE.indexOf('function getRendererPlatform('),
    APP_SOURCE.indexOf('function closeInlineTitleEditor('),
  );
  const librarySlice = APP_SOURCE.slice(
    APP_SOURCE.indexOf('function summaryLibrary()'),
    APP_SOURCE.indexOf('function formatSummaryModelCapabilities('),
  );
  const chatModelChoiceSlice = APP_SOURCE.slice(
    APP_SOURCE.indexOf('function renderChatModelChoice('),
    APP_SOURCE.indexOf('function updateAiAddonSettings('),
  );
  const chatOnboardingSlice = APP_SOURCE.slice(
    APP_SOURCE.indexOf('function isChatModelEligible('),
    APP_SOURCE.indexOf('function createChatSvgIcon('),
  );

  let openedSettingsCount = 0;
  const shownSummaryMessages = [];
  const rawCtx = {
    document: { getElementById: (id) => elements.get(id) || null },
    navigator: { platform: platform === 'darwin' ? 'MacIntel' : (platform === 'linux' ? 'Linux x86_64' : 'Win32') },
    Option: function Option(text, value) { this.text = text; this.value = value; },
    inferRendererHostFamily: () => platform,
    homePromptContext: { platform, arch, hasNvidiaGpu, cudaInstalled: false },
    cachedDistributionMode: { isStoreBuild },
    lastGpuCheckInfo: gpuInfo,
    lastCudaCheckInfo: cudaInfo,
    lastStoreSystemCudaStatus: systemCuda,
    aiAddonStatusSnapshot: aiStatus,
    currentMeetingId,
    summaryGenerationMeetingId,
    aiAddonDownloadState: {
      diarization: { active: false, terminal: false, error: false, message: '' },
      summary: { active: false, terminal: false, error: false, message: '' },
    },
    chatState: {
      activeThread: null,
      pendingModelId: null,
      resettingRemovedModelThreadId: null,
      sending: false,
      scopeUpdatePending: false,
      eligibility: { eligible: false, reason: 'No local model installed.' },
    },
    window: { historyDetailHelpers },
    meetings: [],
    ...aiAddonUiHelpers,
    applyAiAddonButtonState: () => {},
    renderAiAddonProgress: () => {},
    setupAiAddonSettingsListeners: () => {},
    openSettingsAtAiAddons: () => { openedSettingsCount += 1; },
    showSummaryMessage: (msg, isError = false) => {
      shownSummaryMessages.push({ msg, isError });
      const summaryEl = elements.get('meeting-summary');
      summaryEl.classList.add('is-empty');
      delete summaryEl.dataset.markdown;
      summaryEl.textContent = msg;
      summaryEl.classList.toggle('has-error-placeholder', Boolean(isError));
    },
    formatChatScopeLabel: () => 'All recordings',
    getCurrentChatScope: () => ({ type: 'all' }),
    getMeetingsMapById: () => new Map(),
    getTagMeta: () => null,
    chatThreadDetailPending: () => false,
    canSendChatInput: (v) => String(v || '').trim().length > 0,
    showAppToast: () => {},
  };

  if (throwingLocalStorageGetter) {
    Object.defineProperty(rawCtx, 'localStorage', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('SecurityError: storage denied');
      },
    });
  } else {
    rawCtx.localStorage = storage;
  }

  const ctx = vm.createContext(rawCtx);
  vm.runInContext(
    `${historyBindingsSlice}\n${homeSlice}\n${librarySlice}\n${chatModelChoiceSlice}\n${chatOnboardingSlice}`,
    ctx,
  );
  ctx.setupHomeAiAddonCTA();
  elements.get('chat-onboarding-dismiss-btn').addEventListener('click', () => {
    ctx.dismissSummarySetupPrompts();
  });

  return {
    ctx,
    elements,
    storage,
    shownSummaryMessages,
    getOpenedSettingsCount: () => openedSettingsCount,
  };
}

function makeUninstalledAiStatus({ summarySupported = true, acceleration = 'cuda' } = {}) {
  return {
    features: {
      diarization: {
        status: 'ready',
        setupComplete: true,
        availability: { supported: true, acceleration },
      },
      summary: {
        status: summarySupported ? 'notConfigured' : 'unsupported',
        setupComplete: false,
        availability: { supported: summarySupported, acceleration },
      },
    },
    summaryLibrary: {
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      models: [
        {
          modelId: 'qwen3.5-9b-q4-k-m',
          modelName: 'Qwen3.5 9B',
          installed: false,
          setupComplete: false,
          status: summarySupported ? 'notConfigured' : 'unsupported',
        },
      ],
    },
  };
}

test('index.html and styles.css expose accessible dismiss controls and honor [hidden] over .btn', () => {
  assert.match(HTML_SOURCE, /id="ai-addon-cta-row"/);
  assert.match(HTML_SOURCE, /id="ai-addon-cta-dismiss"[^>]*aria-label="Dismiss Summaries &amp; Chat setup prompt"/);
  assert.match(HTML_SOURCE, /id="chat-onboarding-dismiss-btn"[^>]*aria-label="Dismiss Summaries &amp; Chat setup prompt"/);
  assert.match(CSS_SOURCE, /\.ai-addon-cta-dismiss\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(CSS_SOURCE, /\.chat-onboarding-actions\s+\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
});

test('unsupported / CPU-only hardware hides all Summaries & Chat setup prompts across Windows, Linux, and Intel macOS', () => {
  const unsupportedCases = [
    {
      label: 'Windows CPU-only (no NVIDIA GPU)',
      platform: 'win32',
      arch: 'x64',
      hasNvidiaGpu: false,
      gpuInfo: { hasGPU: false },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
    },
    {
      label: 'Windows older-than-Turing NVIDIA GPU (Pascal sm_61)',
      platform: 'win32',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, gpuName: 'GTX 1080', computeCapability: '6.1' },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
    },
    {
      label: 'Windows Store without NVIDIA driver',
      platform: 'win32',
      arch: 'x64',
      isStoreBuild: true,
      hasNvidiaGpu: false,
      systemCuda: { driver: { available: false }, backends: { llamaCpp: { status: 'unavailable' } } },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
    },
    {
      label: 'Linux CPU-only (no NVIDIA GPU)',
      platform: 'linux',
      arch: 'x64',
      hasNvidiaGpu: false,
      gpuInfo: { hasGPU: false },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
    },
    {
      label: 'Linux older-than-Turing NVIDIA GPU',
      platform: 'linux',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, gpuName: 'GTX 1070', computeCapability: '6.1' },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
    },
    {
      label: 'Intel macOS (x64, non-Apple Silicon)',
      platform: 'darwin',
      arch: 'x64',
      hasNvidiaGpu: false,
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'unsupported' }),
    },
  ];

  for (const scenario of unsupportedCases) {
    const storage = createMemoryStorage();
    for (let boot = 0; boot < 2; boot += 1) {
      const { ctx, elements } = createPromptRendererHarness({ ...scenario, storage });
      ctx.updateHomeAiAddonCTA(scenario.aiStatus);
      ctx.renderChatOnboardingAndComposer();

      assert.equal(
        isSummaryHardwareEligible({
          summary: scenario.aiStatus.features.summary,
          platform: scenario.platform,
          arch: scenario.arch,
          isStoreBuild: Boolean(scenario.isStoreBuild),
          hasNvidiaGpu: scenario.hasNvidiaGpu,
          gpuInfo: scenario.gpuInfo || null,
          systemCuda: scenario.systemCuda || null,
        }),
        false,
        `${scenario.label} (boot ${boot}) should be hardware-ineligible`,
      );
      assert.equal(elements.get('ai-addon-cta-row').style.display, 'none', `${scenario.label}: Home CTA row hidden`);
      assert.equal(elements.get('ai-addon-cta').style.display, 'none', `${scenario.label}: Home CTA hidden`);
      assert.equal(elements.get('chat-onboarding-card').hidden, true, `${scenario.label}: Chat onboarding hidden`);
      assert.equal(elements.get('chat-manage-models').hidden, true, `${scenario.label}: Chat composer setup action hidden`);
    }

    const emptyCopy = getEmptySummaryPlaceholderMessage({
      hasUsableModel: false,
      hardwareSupported: false,
      dismissed: false,
    });
    assert.match(emptyCopy, /require a supported NVIDIA GPU or Apple Silicon/i);
    assert.doesNotMatch(emptyCopy, /once Summaries & Chat is set up in Settings/i);
  }
});

test('supported hardware shows setup prompts initially, hides them after dismissal, and keeps them hidden across restart', () => {
  const supportedCases = [
    {
      label: 'Windows compatible NVIDIA GPU (RTX 4070)',
      platform: 'win32',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9' },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
      dismissFrom: 'home',
    },
    {
      label: 'macOS Apple Silicon Metal (arm64)',
      platform: 'darwin',
      arch: 'arm64',
      hasNvidiaGpu: false,
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'metal' }),
      dismissFrom: 'chat',
    },
    {
      label: 'Linux compatible NVIDIA GPU (RTX 4070)',
      platform: 'linux',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9' },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
      dismissFrom: 'home',
    },
  ];

  for (const scenario of supportedCases) {
    const storage = createMemoryStorage();
    const firstBoot = createPromptRendererHarness({ ...scenario, storage });
    firstBoot.ctx.updateHomeAiAddonCTA(scenario.aiStatus);
    firstBoot.ctx.renderChatOnboardingAndComposer();

    assert.equal(firstBoot.elements.get('ai-addon-cta-row').style.display, 'flex', `${scenario.label}: Home CTA row visible`);
    assert.equal(firstBoot.elements.get('ai-addon-cta').style.display, 'flex', `${scenario.label}: Home CTA visible`);
    assert.equal(firstBoot.elements.get('ai-addon-cta').title, 'Summarize recordings & use Chat');
    assert.equal(firstBoot.elements.get('ai-addon-cta').getAttribute('aria-label'), 'Summarize recordings & use Chat');
    assert.equal(firstBoot.elements.get('ai-addon-cta-dismiss').hidden, false, `${scenario.label}: Home dismiss button visible`);
    assert.equal(firstBoot.elements.get('chat-onboarding-card').hidden, false, `${scenario.label}: Chat onboarding visible`);
    assert.equal(firstBoot.elements.get('chat-onboarding-dismiss-btn').hidden, false, `${scenario.label}: Chat dismiss button visible`);
    assert.equal(firstBoot.elements.get('chat-manage-models').hidden, false, `${scenario.label}: Chat composer setup action visible`);
    assert.equal(firstBoot.elements.get('chat-manage-models').textContent, 'Set up a model');

    if (scenario.dismissFrom === 'home') {
      firstBoot.elements.get('ai-addon-cta-dismiss').click();
    } else {
      firstBoot.elements.get('chat-onboarding-dismiss-btn').click();
    }

    assert.equal(storage.getItem(SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY), '1', `${scenario.label}: dismissal persisted`);
    assert.equal(readSummarySetupPromptsDismissed(storage), true);
    assert.equal(firstBoot.elements.get('ai-addon-cta-row').style.display, 'none', `${scenario.label}: Home CTA row hidden after dismiss`);
    assert.equal(firstBoot.elements.get('ai-addon-cta').style.display, 'none', `${scenario.label}: Home CTA hidden after dismiss`);
    assert.equal(firstBoot.elements.get('chat-onboarding-card').hidden, true, `${scenario.label}: Chat onboarding hidden after dismiss`);
    assert.equal(firstBoot.elements.get('chat-manage-models').hidden, true, `${scenario.label}: Chat composer setup hidden after dismiss`);

    const secondBoot = createPromptRendererHarness({ ...scenario, storage });
    secondBoot.ctx.updateHomeAiAddonCTA(scenario.aiStatus);
    secondBoot.ctx.renderChatOnboardingAndComposer();

    assert.equal(secondBoot.elements.get('ai-addon-cta-row').style.display, 'none', `${scenario.label}: Home CTA stays hidden after restart`);
    assert.equal(secondBoot.elements.get('ai-addon-cta').style.display, 'none');
    assert.equal(secondBoot.elements.get('chat-onboarding-card').hidden, true, `${scenario.label}: Chat onboarding stays hidden after restart`);
    assert.equal(secondBoot.elements.get('chat-manage-models').hidden, true, `${scenario.label}: Chat composer setup stays hidden after restart`);
  }
});

test('cold-start GPU transition and Store recheck update Home, Chat, and History empty summary placeholder cleanly', () => {
  const aiStatus = makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' });
  const { ctx, elements } = createPromptRendererHarness({
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: false,
    gpuInfo: null,
    isStoreBuild: true,
    systemCuda: null,
    aiStatus,
    currentMeetingId: 'meeting-42',
  });

  // Cold start before GPU check resolves: stays hidden on Windows (no flash of unusable prompt).
  ctx.updateHomeAiAddonCTA(aiStatus);
  ctx.renderChatOnboardingAndComposer();
  ctx.showSummaryMessage(ctx.resolveEmptySummaryPlaceholderText(aiStatus));
  assert.equal(elements.get('ai-addon-cta-row').style.display, 'none');
  assert.equal(elements.get('chat-onboarding-card').hidden, true);
  assert.match(elements.get('meeting-summary').textContent, /require a supported NVIDIA GPU or Apple Silicon/i);

  // Store recheck discovers a compatible NVIDIA GPU + driver.
  ctx.homePromptContext = { platform: 'win32', arch: 'x64', hasNvidiaGpu: true, cudaInstalled: false };
  ctx.lastStoreSystemCudaStatus = {
    driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
    cuda13: { major: 13, minor: 1, version: '13.1' },
    backends: { llamaCpp: { ready: true, status: 'ready' } },
  };
  ctx.updateHomeAiAddonCTA(aiStatus);
  ctx.renderChatOnboardingAndComposer();
  ctx.refreshCurrentMeetingEmptySummaryPlaceholder();
  assert.equal(elements.get('ai-addon-cta-row').style.display, 'flex');
  assert.equal(elements.get('chat-onboarding-card').hidden, false);
  assert.match(elements.get('meeting-summary').textContent, /set up in Settings/i);

  // Dismissing updates History empty summary placeholder immediately to concise copy.
  ctx.dismissSummarySetupPrompts();
  assert.equal(elements.get('meeting-summary').textContent, 'No summary yet.');

  // Existing summary markdown and active summary generation are never overwritten.
  const summaryEl = elements.get('meeting-summary');
  summaryEl.classList.remove('is-empty');
  summaryEl.dataset.markdown = '## Real summary';
  summaryEl.textContent = 'Real summary';
  ctx.refreshCurrentMeetingEmptySummaryPlaceholder();
  assert.equal(summaryEl.textContent, 'Real summary');

  summaryEl.classList.add('is-empty');
  delete summaryEl.dataset.markdown;
  summaryEl.textContent = 'Generating summary...';
  ctx.summaryGenerationMeetingId = 'meeting-42';
  ctx.refreshCurrentMeetingEmptySummaryPlaceholder();
  assert.equal(summaryEl.textContent, 'Generating summary...');
});

test('throwing localStorage getter or setter falls back cleanly to in-memory session dismissal', () => {
  const aiStatus = makeUninstalledAiStatus({ summarySupported: true, acceleration: 'metal' });
  const { ctx, elements } = createPromptRendererHarness({
    platform: 'darwin',
    arch: 'arm64',
    hasNvidiaGpu: false,
    throwingLocalStorageGetter: true,
    aiStatus,
  });

  ctx.updateHomeAiAddonCTA(aiStatus);
  ctx.renderChatOnboardingAndComposer();
  assert.equal(elements.get('ai-addon-cta-row').style.display, 'flex');
  assert.equal(elements.get('chat-onboarding-card').hidden, false);

  // Dismiss still succeeds for the active session even when localStorage throws.
  elements.get('ai-addon-cta-dismiss').click();
  assert.equal(ctx.isSummarySetupPromptsDismissed(), true);
  assert.equal(elements.get('ai-addon-cta-row').style.display, 'none');
  assert.equal(elements.get('chat-onboarding-card').hidden, true);
});

test('Settings setup and GPU guidance remain accessible and unaffected by dismissal', () => {
  const storage = createMemoryStorage();
  writeSummarySetupPromptsDismissed(true, storage);
  assert.equal(readSummarySetupPromptsDismissed(storage), true);

  const supportedSummary = {
    status: 'notConfigured',
    setupComplete: false,
    availability: { supported: true, acceleration: 'cuda' },
  };
  const controlState = buildAiAddonControlState({
    feature: supportedSummary,
    type: 'summary',
    setupActive: false,
  });
  assert.equal(controlState.canConfigure, true);
  assert.equal(controlState.isUnsupported, false);

  const cpuGuidance = getAiAddonPrerequisitePrompt({
    featureType: 'summary',
    feature: supportedSummary,
    platform: 'win32',
    arch: 'x64',
    gpuInfo: { hasGPU: false },
  });
  assert.ok(cpuGuidance);
  assert.match(cpuGuidance.title, /NVIDIA GPU/i);
  assert.equal(cpuGuidance.missingComponent, 'NVIDIA GPU and driver');

  const intelMacGuidance = getAiAddonPrerequisitePrompt({
    featureType: 'summary',
    feature: { status: 'unsupported', availability: { supported: false } },
    platform: 'darwin',
    arch: 'x64',
  });
  assert.ok(intelMacGuidance);
  assert.match(intelMacGuidance.title, /Apple Silicon required/i);
});

test('Repair and active error banners for already-installed/broken setups are preserved and sync aria-label/title even after dismissal', () => {
  const storage = createMemoryStorage({ [SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY]: '1' });
  const brokenAiStatus = {
    features: {
      diarization: {
        status: 'ready',
        setupComplete: true,
        availability: { supported: true, acceleration: 'cuda' },
      },
      summary: {
        status: 'error',
        setupComplete: false,
        error: 'Model checksum mismatch. Run Repair in Settings.',
        availability: { supported: true, acceleration: 'cuda' },
        cache: { installed: true, partial: false },
      },
    },
    summaryLibrary: {
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      models: [
        {
          modelId: 'qwen3.5-9b-q4-k-m',
          modelName: 'Qwen3.5 9B',
          installed: true,
          setupComplete: false,
          status: 'error',
          error: 'Model checksum mismatch. Run Repair in Settings.',
          repairAvailable: true,
        },
      ],
    },
  };

  assert.equal(
    hasSummaryBrokenInstall({
      summary: brokenAiStatus.features.summary,
      summaryLibrary: brokenAiStatus.summaryLibrary,
    }),
    true,
  );
  assert.equal(
    shouldShowSummarySetupPrompt({
      summary: brokenAiStatus.features.summary,
      summaryLibrary: brokenAiStatus.summaryLibrary,
      platform: 'win32',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, computeCapability: '8.9' },
      dismissed: true,
    }),
    true,
  );
  assert.equal(
    shouldShowChatOnboardingPrompt({
      eligible: false,
      summary: brokenAiStatus.features.summary,
      summaryLibrary: brokenAiStatus.summaryLibrary,
      platform: 'win32',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, computeCapability: '8.9' },
      dismissed: true,
    }),
    true,
  );

  const prompt = buildHomeAiAddonPrompt({
    aiStatus: brokenAiStatus,
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.9' },
    summarySetupPromptDismissed: true,
  });
  assert.equal(prompt.feature, 'summary');
  assert.equal(prompt.title, 'Repair Summaries & Chat');
  assert.equal(prompt.isError, true);
  assert.equal(prompt.dismissible, false);

  const { ctx, elements } = createPromptRendererHarness({
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.9' },
    storage,
    aiStatus: brokenAiStatus,
  });
  ctx.updateHomeAiAddonCTA(brokenAiStatus);
  ctx.renderChatOnboardingAndComposer();

  assert.equal(elements.get('ai-addon-cta-row').style.display, 'flex');
  assert.equal(elements.get('ai-addon-cta').style.display, 'flex');
  assert.equal(elements.get('ai-addon-cta').classList.contains('is-error'), true);
  assert.equal(elements.get('ai-addon-cta').title, 'Repair Summaries & Chat');
  assert.equal(elements.get('ai-addon-cta').getAttribute('aria-label'), 'Repair Summaries & Chat');
  assert.equal(elements.get('ai-addon-cta-dismiss').hidden, true);
  assert.equal(elements.get('chat-onboarding-card').hidden, false);
  assert.equal(elements.get('chat-onboarding-dismiss-btn').hidden, true);
  assert.equal(elements.get('chat-manage-models').hidden, false);
  assert.equal(elements.get('chat-manage-models').textContent, 'Manage models');
});
