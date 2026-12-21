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
  buildChatEmptyStateView,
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
    'chat-onboarding-title',
    'chat-onboarding-reason',
    'chat-onboarding-actions',
    'chat-open-ai-settings-btn',
    'chat-search-history-btn',
    'chat-new-thread-btn',
    'chat-onboarding-dismiss-btn',
    'chat-composer-dock',
    'chat-scope-btn',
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
  elements.get('chat-open-ai-settings-btn').addEventListener('click', () => {
    ctx.openSettingsAtAiAddons();
  });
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

test('index.html and styles.css expose accessible dismiss controls, chat empty-state hooks, and disabled composer styles', () => {
  assert.match(HTML_SOURCE, /id="ai-addon-cta-row"/);
  assert.match(HTML_SOURCE, /id="ai-addon-cta-dismiss"[^>]*aria-label="Dismiss Summaries &amp; Chat setup prompt"/);
  assert.match(HTML_SOURCE, /id="chat-onboarding-title"/);
  assert.match(HTML_SOURCE, /id="chat-onboarding-actions"/);
  assert.match(HTML_SOURCE, /id="chat-onboarding-dismiss-btn"[^>]*aria-label="Dismiss Summaries &amp; Chat setup prompt"/);
  assert.match(HTML_SOURCE, /id="chat-composer-dock"/);
  assert.match(CSS_SOURCE, /\.ai-addon-cta-dismiss\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(CSS_SOURCE, /\.chat-onboarding-actions\s+\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(CSS_SOURCE, /\.chat-onboarding-card\.is-unsupported\b/);
  assert.match(CSS_SOURCE, /\.chat-composer-dock\.is-disabled\b/);
});

test('buildChatEmptyStateView and shouldShowChatOnboardingPrompt cover compatible, unsupported, Store, broken, and eligible states', () => {
  // Eligible model installed: card hidden, composer enabled.
  assert.equal(shouldShowChatOnboardingPrompt({ eligible: true }), false);
  const eligibleView = buildChatEmptyStateView({
    eligible: true,
    platform: 'darwin',
    arch: 'arm64',
  });
  assert.equal(eligibleView.showCard, false);
  assert.equal(eligibleView.composerDisabled, false);
  assert.equal(eligibleView.showSetupButton, false);

  // Resetting removed override: no card flash, composer briefly disabled.
  assert.equal(shouldShowChatOnboardingPrompt({ eligible: false, resettingRemovedOverride: true }), false);
  const resettingView = buildChatEmptyStateView({
    eligible: false,
    resettingRemovedOverride: true,
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.9' },
  });
  assert.equal(resettingView.showCard, false);
  assert.equal(resettingView.composerDisabled, true);

  // Compatible hardware with no model installed (including after Record-banner dismissal).
  const compatibleScenarios = [
    {
      label: 'macOS Apple Silicon',
      platform: 'darwin',
      arch: 'arm64',
      summary: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'metal' }).features.summary,
    },
    {
      label: 'Windows Direct RTX 4070',
      platform: 'win32',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9' },
      summary: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }).features.summary,
    },
    {
      label: 'Linux RTX 4070',
      platform: 'linux',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9' },
      summary: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }).features.summary,
    },
    {
      label: 'Windows Store RTX 4070 + CUDA 13 ready',
      platform: 'win32',
      arch: 'x64',
      isStoreBuild: true,
      hasNvidiaGpu: true,
      systemCuda: {
        driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
        cuda13: { major: 13, minor: 1, version: '13.1' },
        backends: { llamaCpp: { ready: true, status: 'ready', cudaMajor: 13 } },
      },
      summary: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }).features.summary,
    },
  ];
  for (const scenario of compatibleScenarios) {
    for (const dismissed of [false, true]) {
      assert.equal(
        shouldShowChatOnboardingPrompt({ eligible: false, ...scenario, dismissed }),
        true,
        `${scenario.label} (dismissed=${dismissed}) should show Chat empty-state card`,
      );
      const view = buildChatEmptyStateView({ eligible: false, ...scenario, dismissed });
      assert.equal(view.showCard, true, scenario.label);
      assert.equal(view.composerDisabled, true, scenario.label);
      assert.equal(view.hardwareSupported, true, scenario.label);
      assert.equal(view.isUnsupportedHardware, false, scenario.label);
      assert.equal(view.showSetupButton, true, scenario.label);
      assert.equal(view.title, 'Set up Summaries & Chat', scenario.label);
      assert.equal(view.buttonLabel, 'Set up Summaries & Chat', scenario.label);
      assert.match(view.reason, /Summaries & Chat/i, scenario.label);
      assert.match(view.reason, /You can still search transcripts in History/, scenario.label);
    }
  }

  // Windows Store with NVIDIA driver present but missing CUDA 13 Toolkit: no setup button, no runtime download offer.
  const storeMissingCudaView = buildChatEmptyStateView({
    eligible: false,
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: true,
    hasNvidiaGpu: true,
    systemCuda: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
      cuda13: null,
      backends: {
        llamaCpp: {
          ready: false,
          status: 'missing_cuda_toolkit',
          code: 'MISSING_CUDA_TOOLKIT',
          cudaMajor: 13,
          guidance: 'Install NVIDIA CUDA 13 Toolkit for Summaries & Chat, then select Re-check.',
        },
      },
    },
    summary: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }).features.summary,
  });
  assert.equal(storeMissingCudaView.showCard, true);
  assert.equal(storeMissingCudaView.composerDisabled, true);
  assert.equal(storeMissingCudaView.hardwareSupported, false);
  assert.equal(storeMissingCudaView.isUnsupportedHardware, true);
  assert.equal(storeMissingCudaView.showSetupButton, false);
  assert.equal(storeMissingCudaView.buttonLabel, '');
  assert.match(storeMissingCudaView.title, /CUDA 13 Toolkit/i);
  assert.match(storeMissingCudaView.reason, /CUDA 13 Toolkit/i);
  assert.match(storeMissingCudaView.reason, /Settings > GPU Acceleration/i);
  assert.doesNotMatch(storeMissingCudaView.reason, /download.*in app/i);

  // Broken install on compatible hardware: Repair copy & Repair button.
  const brokenView = buildChatEmptyStateView({
    eligible: false,
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.9' },
    summary: {
      status: 'error',
      setupComplete: false,
      error: 'Model checksum mismatch. Run Repair in Settings.',
      availability: { supported: true, acceleration: 'cuda' },
      cache: { installed: true, partial: false },
    },
  });
  assert.equal(brokenView.showCard, true);
  assert.equal(brokenView.composerDisabled, true);
  assert.equal(brokenView.isBrokenInstall, true);
  assert.equal(brokenView.showSetupButton, true);
  assert.equal(brokenView.title, 'Repair Summaries & Chat');
  assert.equal(brokenView.buttonLabel, 'Repair in Settings');
  assert.match(brokenView.reason, /Model checksum mismatch/i);
});

test('unsupported / CPU-only hardware hides Home CTA, disables Chat composer, and shows requirements notice without setup button', () => {
  const unsupportedCases = [
    {
      label: 'Windows CPU-only (no NVIDIA GPU)',
      platform: 'win32',
      arch: 'x64',
      hasNvidiaGpu: false,
      gpuInfo: { hasGPU: false },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
      expectedReason: /NVIDIA GPU/i,
    },
    {
      label: 'Windows older-than-Turing NVIDIA GPU (Pascal sm_61)',
      platform: 'win32',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, gpuName: 'GTX 1080', computeCapability: '6.1' },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
      expectedReason: /Turing/i,
    },
    {
      label: 'Windows Store without NVIDIA driver',
      platform: 'win32',
      arch: 'x64',
      isStoreBuild: true,
      hasNvidiaGpu: false,
      systemCuda: { driver: { available: false }, backends: { llamaCpp: { status: 'unavailable' } } },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
      expectedReason: /NVIDIA GPU.*CUDA Toolkit/i,
    },
    {
      label: 'Windows Store with NVIDIA driver missing CUDA 13 Toolkit',
      platform: 'win32',
      arch: 'x64',
      isStoreBuild: true,
      hasNvidiaGpu: true,
      systemCuda: {
        driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaVersion: '13.1', maxCudaMajor: 13 },
        cuda13: null,
        backends: {
          llamaCpp: {
            ready: false,
            status: 'missing_cuda_toolkit',
            code: 'MISSING_CUDA_TOOLKIT',
            cudaMajor: 13,
            guidance: 'Install NVIDIA CUDA 13 Toolkit for Summaries & Chat, then select Re-check.',
          },
        },
      },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
      expectedReason: /CUDA 13 Toolkit/i,
    },
    {
      label: 'Linux CPU-only (no NVIDIA GPU)',
      platform: 'linux',
      arch: 'x64',
      hasNvidiaGpu: false,
      gpuInfo: { hasGPU: false },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
      expectedReason: /NVIDIA GPU.*CUDA 13/i,
    },
    {
      label: 'Linux older-than-Turing NVIDIA GPU',
      platform: 'linux',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, gpuName: 'GTX 1070', computeCapability: '6.1' },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
      expectedReason: /Turing/i,
    },
    {
      label: 'Intel macOS (x64, non-Apple Silicon)',
      platform: 'darwin',
      arch: 'x64',
      hasNvidiaGpu: false,
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'unsupported' }),
      expectedReason: /Apple Silicon/i,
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
      assert.equal(elements.get('chat-onboarding-card').hidden, false, `${scenario.label}: Chat requirements card visible`);
      assert.equal(elements.get('chat-onboarding-card').classList.contains('is-unsupported'), true, `${scenario.label}: unsupported style class set`);
      assert.match(elements.get('chat-onboarding-reason').textContent, scenario.expectedReason, `${scenario.label}: requirements notice accurate`);
      assert.match(elements.get('chat-onboarding-reason').textContent, /You can still search transcripts in History/, `${scenario.label}: mentions History search`);
      assert.equal(elements.get('chat-open-ai-settings-btn').hidden, true, `${scenario.label}: no Chat setup button`);
      assert.equal(elements.get('chat-onboarding-actions').hidden, false, `${scenario.label}: actions container visible`);
      assert.equal(elements.get('chat-search-history-btn').hidden, false, `${scenario.label}: Search History is the action`);
      assert.equal(elements.get('chat-onboarding-dismiss-btn').hidden, true, `${scenario.label}: dismiss hidden`);
      const newChat = elements.get('chat-new-thread-btn');
      assert.equal(newChat.disabled, true, `${scenario.label}: New chat disabled`);
      assert.equal(newChat.title, elements.get('chat-onboarding-title').textContent, `${scenario.label}: New chat says why`);
      assert.equal(newChat.classList.contains('btn-primary'), false, `${scenario.label}: Search History is the only primary`);
      assert.equal(elements.get('chat-manage-models').hidden, true, `${scenario.label}: Chat composer setup action hidden`);
      assert.equal(elements.get('chat-input').disabled, true, `${scenario.label}: Chat input disabled`);
      assert.equal(elements.get('chat-send-btn').disabled, true, `${scenario.label}: Chat send disabled`);
      assert.equal(elements.get('chat-scope-btn').disabled, true, `${scenario.label}: Chat scope disabled`);
      assert.equal(elements.get('chat-composer-dock').classList.contains('is-disabled'), true, `${scenario.label}: Chat composer dock visually disabled`);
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

test('supported hardware shows Home CTA (dismissible) and Chat empty state with disabled composer and explicit setup button', () => {
  const supportedCases = [
    {
      label: 'Windows compatible NVIDIA GPU (RTX 4070)',
      platform: 'win32',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9' },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
    },
    {
      label: 'macOS Apple Silicon Metal (arm64)',
      platform: 'darwin',
      arch: 'arm64',
      hasNvidiaGpu: false,
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'metal' }),
    },
    {
      label: 'Linux compatible NVIDIA GPU (RTX 4070)',
      platform: 'linux',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9' },
      aiStatus: makeUninstalledAiStatus({ summarySupported: true, acceleration: 'cuda' }),
    },
  ];

  for (const scenario of supportedCases) {
    const storage = createMemoryStorage();
    const firstBoot = createPromptRendererHarness({ ...scenario, storage });
    firstBoot.ctx.updateHomeAiAddonCTA(scenario.aiStatus);
    firstBoot.ctx.renderChatOnboardingAndComposer();

    assert.equal(firstBoot.elements.get('ai-addon-cta-row').style.display, 'flex', `${scenario.label}: Home CTA row visible`);
    assert.equal(firstBoot.elements.get('ai-addon-cta').style.display, 'flex', `${scenario.label}: Home CTA visible`);
    assert.equal(firstBoot.elements.get('ai-addon-cta').title, 'Set up Summaries & Chat');
    assert.equal(firstBoot.elements.get('ai-addon-cta').getAttribute('aria-label'), 'Set up Summaries & Chat');
    assert.equal(firstBoot.elements.get('ai-addon-cta-dismiss').hidden, false, `${scenario.label}: Home dismiss button visible`);
    assert.equal(firstBoot.elements.get('chat-onboarding-card').hidden, false, `${scenario.label}: Chat empty-state card visible`);
    assert.equal(firstBoot.elements.get('chat-onboarding-card').classList.contains('is-unsupported'), false);
    assert.equal(firstBoot.elements.get('chat-onboarding-title').textContent, 'Set up Summaries & Chat');
    assert.equal(firstBoot.elements.get('chat-open-ai-settings-btn').hidden, false, `${scenario.label}: Chat setup button visible`);
    assert.equal(firstBoot.elements.get('chat-open-ai-settings-btn').textContent, 'Set up Summaries & Chat');
    assert.equal(firstBoot.elements.get('chat-new-thread-btn').disabled, false, `${scenario.label}: New chat stays enabled`);
    assert.equal(firstBoot.elements.get('chat-onboarding-dismiss-btn').hidden, true, `${scenario.label}: Chat empty-state card is not dismissed into a disabled composer`);
    assert.equal(firstBoot.elements.get('chat-input').disabled, true, `${scenario.label}: Chat input disabled without model`);
    assert.equal(firstBoot.elements.get('chat-send-btn').disabled, true, `${scenario.label}: Chat send disabled without model`);
    assert.equal(firstBoot.elements.get('chat-scope-btn').disabled, true, `${scenario.label}: Chat scope disabled without model`);
    assert.equal(firstBoot.elements.get('chat-composer-dock').classList.contains('is-disabled'), true);
    assert.equal(firstBoot.getOpenedSettingsCount(), 0, `${scenario.label}: rendering never jumps to Settings`);

    // Explicit click on "Set up a Chat model" opens Settings.
    firstBoot.elements.get('chat-open-ai-settings-btn').click();
    assert.equal(firstBoot.getOpenedSettingsCount(), 1, `${scenario.label}: explicit click opens Settings`);

    // Dismissing Record-screen CTA hides Home CTA persistently while Chat keeps its empty-state card while uninstalled.
    firstBoot.elements.get('ai-addon-cta-dismiss').click();

    assert.equal(storage.getItem(SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY), '1', `${scenario.label}: dismissal persisted`);
    assert.equal(readSummarySetupPromptsDismissed(storage), true);
    assert.equal(firstBoot.elements.get('ai-addon-cta-row').style.display, 'none', `${scenario.label}: Home CTA row hidden after dismiss`);
    assert.equal(firstBoot.elements.get('ai-addon-cta').style.display, 'none', `${scenario.label}: Home CTA hidden after dismiss`);
    assert.equal(firstBoot.elements.get('chat-onboarding-card').hidden, false, `${scenario.label}: Chat empty state stays visible while composer is disabled`);
    assert.equal(firstBoot.elements.get('chat-input').disabled, true);

    const secondBoot = createPromptRendererHarness({ ...scenario, storage });
    secondBoot.ctx.updateHomeAiAddonCTA(scenario.aiStatus);
    secondBoot.ctx.renderChatOnboardingAndComposer();

    assert.equal(secondBoot.elements.get('ai-addon-cta-row').style.display, 'none', `${scenario.label}: Home CTA stays hidden after restart`);
    assert.equal(secondBoot.elements.get('ai-addon-cta').style.display, 'none');
    assert.equal(secondBoot.elements.get('chat-onboarding-card').hidden, false, `${scenario.label}: Chat empty state stays visible while no model installed`);
    assert.equal(secondBoot.elements.get('chat-open-ai-settings-btn').hidden, false);
    assert.equal(secondBoot.elements.get('chat-input').disabled, true);

    // Once a model becomes ready, Chat card hides and composer unlocks.
    const installedStatus = {
      ...scenario.aiStatus,
      features: {
        ...scenario.aiStatus.features,
        summary: { ...scenario.aiStatus.features.summary, status: 'ready', setupComplete: true },
      },
      summaryLibrary: {
        defaultModelId: 'qwen3.5-9b-q4-k-m',
        models: [
          { modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B', installed: true, setupComplete: true, status: 'ready' },
        ],
      },
    };
    secondBoot.ctx.aiAddonStatusSnapshot = installedStatus;
    secondBoot.ctx.chatState.eligibility = { eligible: true };
    secondBoot.elements.get('chat-input').value = 'What was decided?';
    secondBoot.ctx.renderChatOnboardingAndComposer();
    assert.equal(secondBoot.elements.get('chat-onboarding-card').hidden, true, `${scenario.label}: Chat card hidden once model ready`);
    assert.equal(secondBoot.elements.get('chat-input').disabled, false, `${scenario.label}: Chat input enabled once model ready`);
    assert.equal(secondBoot.elements.get('chat-send-btn').disabled, false, `${scenario.label}: Chat send enabled with text once model ready`);
    assert.equal(secondBoot.elements.get('chat-scope-btn').disabled, false, `${scenario.label}: Chat scope enabled once model ready`);
    assert.equal(secondBoot.elements.get('chat-composer-dock').classList.contains('is-disabled'), false);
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

  // Cold start before GPU check resolves: Home CTA hidden, Chat shows requirements notice without setup button and disables composer.
  ctx.updateHomeAiAddonCTA(aiStatus);
  ctx.renderChatOnboardingAndComposer();
  ctx.showSummaryMessage(ctx.resolveEmptySummaryPlaceholderText(aiStatus));
  assert.equal(elements.get('ai-addon-cta-row').style.display, 'none');
  assert.equal(elements.get('chat-onboarding-card').hidden, false);
  assert.equal(elements.get('chat-open-ai-settings-btn').hidden, true);
  assert.equal(elements.get('chat-input').disabled, true);
  assert.match(elements.get('meeting-summary').textContent, /require a supported NVIDIA GPU or Apple Silicon/i);

  // Store recheck discovers a compatible NVIDIA GPU + driver + CUDA 13 Toolkit.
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
  assert.equal(elements.get('chat-open-ai-settings-btn').hidden, false);
  assert.equal(elements.get('chat-open-ai-settings-btn').textContent, 'Set up Summaries & Chat');
  assert.equal(elements.get('chat-input').disabled, true);
  assert.match(elements.get('meeting-summary').textContent, /Set up Summaries & Chat to generate a summary/);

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
  summaryEl.textContent = 'Generating summary…';
  ctx.summaryGenerationMeetingId = 'meeting-42';
  ctx.refreshCurrentMeetingEmptySummaryPlaceholder();
  assert.equal(summaryEl.textContent, 'Generating summary…');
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
  assert.equal(elements.get('chat-onboarding-card').hidden, false);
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
  assert.equal(elements.get('chat-onboarding-card').classList.contains('is-error'), true);
  assert.equal(elements.get('chat-onboarding-title').textContent, 'Repair Summaries & Chat');
  assert.equal(elements.get('chat-open-ai-settings-btn').hidden, false);
  assert.equal(elements.get('chat-open-ai-settings-btn').textContent, 'Repair in Settings');
  assert.equal(elements.get('chat-onboarding-dismiss-btn').hidden, true);
  assert.equal(elements.get('chat-manage-models').hidden, false);
  assert.equal(elements.get('chat-manage-models').textContent, 'Manage models');
  assert.equal(elements.get('chat-input').disabled, true);
  assert.equal(elements.get('chat-send-btn').disabled, true);
});

test('Chat submission paths never silently switch to Settings when no model is installed', () => {
  const sendStart = APP_SOURCE.indexOf('async function sendChatQuestionText(');
  const sendEnd = APP_SOURCE.indexOf('async function openHistoryMeetingInChat(', sendStart);
  assert.ok(sendStart >= 0 && sendEnd > sendStart);
  const chatSendBlock = APP_SOURCE.slice(sendStart, sendEnd);
  assert.doesNotMatch(chatSendBlock, /openSettingsAtAiAddons|activateTab\(\s*['"]settings['"]\s*\)/);
});

test('buildChatEmptyStateView blocks a Repair-needed runtime with Repair message and button', () => {
  const view = buildChatEmptyStateView({
    eligible: false,
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, vramBytes: 12 * 1024 ** 3 },
    summary: {
      status: 'ready',
      setupComplete: true,
      modelId: 'gemma-4-e4b',
      runtimeOutdated: true,
      availability: { supported: true },
    },
    summaryLibrary: {
      defaultModelId: 'gemma-4-e4b',
      models: [{
        modelId: 'gemma-4-e4b',
        installed: true,
        setupComplete: true,
        status: 'ready',
        runtimeOutdated: true,
        fit: { status: 'fits', blocked: false },
      }],
    },
    selectedModelId: 'gemma-4-e4b',
  });
  assert.equal(view.showCard, true);
  assert.equal(view.composerDisabled, true);
  assert.equal(view.isBrokenInstall, true);
  assert.equal(view.showSetupButton, true);
  assert.equal(view.buttonLabel, 'Repair in Settings');
  assert.match(view.reason, /This model needs Repair before it can run\./);
});
