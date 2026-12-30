'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource, readRendererFile, readStyles } = require('./renderer-source-helpers');

const {
  DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY,
  isParakeetStatusKnown,
  isParakeetReady,
  isParakeetHardwareEligible,
  isSpeakerIdHardwareEligible,
  readDiarizationSetupPromptDismissed,
  writeDiarizationSetupPromptDismissed,
  selectRecordSetupBanner,
  shouldShowPreRecordParakeetPrompt,
  buildPreRecordParakeetPrompt,
} = require('../../src/renderer/record-banner-helpers');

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
  };
}

function makeAiStatus({
  diarizationStatus = 'notConfigured',
  diarizationSupported = true,
  diarizationAccel = 'cuda',
  diarizationLocalState = false,
  summaryStatus = 'notConfigured',
  summarySupported = true,
  summaryAccel = 'cuda',
  summaryLocalState = false,
} = {}) {
  return {
    features: {
      diarization: {
        engine: 'speakrs',
        status: diarizationStatus,
        setupComplete: diarizationStatus === 'ready',
        availability: { supported: diarizationSupported, acceleration: diarizationAccel },
        ...(diarizationLocalState
          ? { packCache: { installed: true, partial: false }, error: 'Speakrs pack checksum mismatch.' }
          : {}),
      },
      summary: {
        status: summaryStatus,
        setupComplete: summaryStatus === 'ready',
        availability: { supported: summarySupported, acceleration: summaryAccel },
        ...(summaryLocalState
          ? { cache: { installed: true, partial: false }, error: 'Model checksum mismatch.' }
          : {}),
      },
    },
    summaryLibrary: {
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      models: [
        {
          modelId: 'qwen3.5-9b-q4-k-m',
          modelName: 'Qwen3.5 9B',
          installed: summaryLocalState || summaryStatus === 'ready',
          setupComplete: summaryStatus === 'ready',
          status: summaryStatus,
          ...(summaryLocalState ? { error: 'Model checksum mismatch.', repairAvailable: true } : {}),
        },
      ],
    },
  };
}

const HARDWARE_PROFILES = [
  {
    name: 'win32-direct-rtx',
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: false,
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', computeCapability: '8.9' },
    systemCuda: null,
    diarizationAccel: 'cuda',
    summaryAccel: 'cuda',
    parakeetEligible: true,
    speakerEligible: true,
    summaryEligible: true,
  },
  {
    name: 'win32-direct-cpu-only',
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: false,
    hasNvidiaGpu: false,
    gpuInfo: { hasGPU: false },
    systemCuda: null,
    diarizationAccel: 'cuda',
    summaryAccel: 'cuda',
    parakeetEligible: true,
    speakerEligible: false,
    summaryEligible: false,
  },
  {
    name: 'win32-direct-pascal-gpu',
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: false,
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, gpuName: 'GTX 1080', computeCapability: '6.1' },
    systemCuda: null,
    diarizationAccel: 'cuda',
    summaryAccel: 'cuda',
    parakeetEligible: true,
    speakerEligible: false,
    summaryEligible: false,
  },
  {
    name: 'win32-store-all-ready',
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: true,
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9' },
    systemCuda: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaMajor: 13 },
      cuda13: { major: 13, minor: 1, version: '13.1' },
      backends: {
        speakrs: { ready: true, status: 'ready' },
        llamaCpp: { ready: true, status: 'ready', cudaMajor: 13 },
      },
    },
    diarizationAccel: 'cuda',
    summaryAccel: 'cuda',
    parakeetEligible: true,
    speakerEligible: true,
    summaryEligible: true,
  },
  {
    name: 'win32-store-driver-only-no-cuda-toolkit',
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: true,
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9' },
    systemCuda: {
      driver: { available: true, gpuName: 'RTX 4070', driverVersion: '585.10', maxCudaMajor: 13 },
      cuda13: null,
      backends: {
        speakrs: { ready: true, status: 'ready' },
        llamaCpp: { ready: false, status: 'missing_cuda_toolkit', code: 'MISSING_CUDA_TOOLKIT', cudaMajor: 13 },
      },
    },
    diarizationAccel: 'cuda',
    summaryAccel: 'cuda',
    parakeetEligible: true,
    speakerEligible: true,
    summaryEligible: false,
  },
  {
    name: 'win32-store-cpu-only',
    platform: 'win32',
    arch: 'x64',
    isStoreBuild: true,
    hasNvidiaGpu: false,
    gpuInfo: { hasGPU: false },
    systemCuda: {
      driver: { available: false },
      backends: {
        speakrs: { ready: false, status: 'unavailable' },
        llamaCpp: { ready: false, status: 'unavailable' },
      },
    },
    diarizationAccel: 'cuda',
    summaryAccel: 'cuda',
    parakeetEligible: true,
    speakerEligible: false,
    summaryEligible: false,
  },
  {
    name: 'linux-rtx',
    platform: 'linux',
    arch: 'x64',
    isStoreBuild: false,
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9' },
    systemCuda: null,
    diarizationAccel: 'cuda',
    summaryAccel: 'cuda',
    parakeetEligible: true,
    speakerEligible: true,
    summaryEligible: true,
  },
  {
    name: 'linux-cpu-only',
    platform: 'linux',
    arch: 'x64',
    isStoreBuild: false,
    hasNvidiaGpu: false,
    gpuInfo: { hasGPU: false },
    systemCuda: null,
    diarizationAccel: 'cuda',
    summaryAccel: 'cuda',
    parakeetEligible: true,
    speakerEligible: false,
    summaryEligible: false,
  },
  {
    name: 'linux-pascal-gpu',
    platform: 'linux',
    arch: 'x64',
    isStoreBuild: false,
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, gpuName: 'GTX 1070', computeCapability: '6.1' },
    systemCuda: null,
    diarizationAccel: 'cuda',
    summaryAccel: 'cuda',
    parakeetEligible: true,
    speakerEligible: false,
    summaryEligible: false,
  },
  {
    name: 'darwin-apple-silicon',
    platform: 'darwin',
    arch: 'arm64',
    isStoreBuild: false,
    hasNvidiaGpu: false,
    gpuInfo: null,
    systemCuda: null,
    diarizationAccel: 'coreml',
    summaryAccel: 'metal',
    parakeetEligible: true,
    speakerEligible: true,
    summaryEligible: true,
  },
  {
    name: 'darwin-intel-x64',
    platform: 'darwin',
    arch: 'x64',
    isStoreBuild: false,
    hasNvidiaGpu: false,
    gpuInfo: null,
    systemCuda: null,
    diarizationAccel: 'unsupported',
    summaryAccel: 'unsupported',
    parakeetEligible: false,
    speakerEligible: false,
    summaryEligible: false,
  },
];

test('table-driven banner hierarchy covers state x platform x hardware x dismissed', () => {
  const parakeetStates = [
    { label: 'not-installed', status: { status: 'not-installed' } },
    { label: 'repair-required', status: { status: 'repair-required' } },
    { label: 'ready', status: { status: 'ready' } },
    { label: 'unknown', status: { status: 'unknown' } },
    { label: 'null', status: null },
  ];
  const addonStateCombos = [
    { label: 'both-notConfigured', diarizationStatus: 'notConfigured', summaryStatus: 'notConfigured' },
    { label: 'speaker-ready-summary-notConfigured', diarizationStatus: 'ready', summaryStatus: 'notConfigured' },
    { label: 'speaker-notConfigured-summary-ready', diarizationStatus: 'notConfigured', summaryStatus: 'ready' },
    { label: 'both-ready', diarizationStatus: 'ready', summaryStatus: 'ready' },
  ];
  const dismissalCombos = [
    { diarizationDismissed: false, summaryDismissed: false },
    { diarizationDismissed: true, summaryDismissed: false },
    { diarizationDismissed: false, summaryDismissed: true },
    { diarizationDismissed: true, summaryDismissed: true },
  ];

  for (const hw of HARDWARE_PROFILES) {
    assert.equal(
      isParakeetHardwareEligible({
        parakeetStatus: { status: hw.parakeetEligible ? 'not-installed' : 'unsupported' },
        platform: hw.platform,
        arch: hw.arch,
      }),
      hw.parakeetEligible,
      `${hw.name}: Parakeet hardware eligibility`,
    );

    const probeAiStatus = makeAiStatus({
      diarizationSupported: hw.diarizationAccel !== 'unsupported',
      diarizationAccel: hw.diarizationAccel,
      summarySupported: hw.summaryAccel !== 'unsupported',
      summaryAccel: hw.summaryAccel,
    });
    assert.equal(
      isSpeakerIdHardwareEligible({
        diarization: probeAiStatus.features.diarization,
        platform: hw.platform,
        arch: hw.arch,
        isStoreBuild: hw.isStoreBuild,
        hasNvidiaGpu: hw.hasNvidiaGpu,
        gpuInfo: hw.gpuInfo,
        systemCuda: hw.systemCuda,
      }),
      hw.speakerEligible,
      `${hw.name}: Speaker Identification hardware eligibility`,
    );

    for (const pk of parakeetStates) {
      for (const addons of addonStateCombos) {
        for (const dismissed of dismissalCombos) {
          const parakeetStatus = !hw.parakeetEligible && pk.status && pk.status.status !== 'unknown'
            ? { status: 'unsupported' }
            : pk.status;
          const aiStatus = makeAiStatus({
            diarizationStatus: addons.diarizationStatus,
            diarizationSupported: hw.diarizationAccel !== 'unsupported',
            diarizationAccel: hw.diarizationAccel,
            summaryStatus: addons.summaryStatus,
            summarySupported: hw.summaryAccel !== 'unsupported',
            summaryAccel: hw.summaryAccel,
          });

          const result = selectRecordSetupBanner({
            parakeetStatus,
            aiStatus,
            platform: hw.platform,
            arch: hw.arch,
            isStoreBuild: hw.isStoreBuild,
            hasNvidiaGpu: hw.hasNvidiaGpu,
            gpuInfo: hw.gpuInfo,
            systemCuda: hw.systemCuda,
            diarizationDismissed: dismissed.diarizationDismissed,
            summaryDismissed: dismissed.summaryDismissed,
          });

          const caseId = `${hw.name} | pk=${pk.label} | ${addons.label} | dD=${dismissed.diarizationDismissed} sD=${dismissed.summaryDismissed}`;

          // Expected strict priority:
          // 1. Parakeet (non-dismissible) when known, eligible, and not ready
          // 2. Speaker ID (dismissible) only once Parakeet is ready, eligible, not ready, not dismissed
          // 3. Summaries & Chat (dismissible) only once Parakeet is ready, eligible, not ready, not dismissed
          if (!isParakeetStatusKnown(parakeetStatus)) {
            assert.equal(result, null, `${caseId}: unknown Parakeet must not flash other banners`);
          } else if (!hw.parakeetEligible) {
            assert.equal(result, null, `${caseId}: hardware-ineligible host shows no banners`);
          } else if (!isParakeetReady(parakeetStatus)) {
            assert.ok(result, `${caseId}: expected Parakeet banner`);
            assert.equal(result.banner, 'parakeet', `${caseId}: Parakeet must take priority 1`);
            assert.equal(result.priority, 1, `${caseId}: Parakeet priority is 1`);
            assert.equal(result.dismissible, false, `${caseId}: Parakeet banner is never dismissible`);
            if (hw.isStoreBuild) {
              assert.doesNotMatch(result.message, /wheel|executable|runtime archive|CUDA Toolkit download/i, `${caseId}: Store copy must stay accurate`);
            }
          } else if (
            hw.speakerEligible
            && addons.diarizationStatus !== 'ready'
            && !dismissed.diarizationDismissed
          ) {
            assert.ok(result, `${caseId}: expected Speaker Identification banner`);
            assert.equal(result.banner, 'diarization', `${caseId}: Speaker Identification takes priority 2`);
            assert.equal(result.priority, 2, `${caseId}: Speaker Identification priority is 2`);
            assert.equal(result.dismissible, true, `${caseId}: Speaker Identification setup banner is dismissible`);
          } else if (
            hw.summaryEligible
            && addons.summaryStatus !== 'ready'
            && !dismissed.summaryDismissed
          ) {
            assert.ok(result, `${caseId}: expected Summaries & Chat banner`);
            assert.equal(result.banner, 'summary', `${caseId}: Summaries & Chat takes priority 3`);
            assert.equal(result.priority, 3, `${caseId}: Summaries priority is 3`);
            assert.equal(result.dismissible, true, `${caseId}: Summaries setup banner is dismissible`);
          } else {
            assert.equal(result, null, `${caseId}: expected no banner`);
          }
        }
      }
    }
  }
});

test('Parakeet active setup and error/device-unavailable states stay priority 1 and non-dismissible', () => {
  const aiStatus = makeAiStatus({ diarizationStatus: 'notConfigured', summaryStatus: 'notConfigured' });
  const states = [
    { status: 'downloading', expectError: false, expectLabel: /View progress/i },
    { status: 'verifying', expectError: false, expectLabel: /View progress/i },
    { status: 'validating', expectError: false, expectLabel: /View progress/i },
    { status: 'repair-required', expectError: true, expectLabel: /Repair Parakeet/i },
    { status: 'corrupt', expectError: true, expectLabel: /Repair Parakeet/i },
    { status: 'device-unavailable', expectError: true, expectLabel: /Open Transcription settings/i },
    { status: 'error', message: 'Verification failed.', expectError: true, expectLabel: /Open Transcription settings/i },
  ];

  for (const state of states) {
    const banner = selectRecordSetupBanner({
      parakeetStatus: state,
      aiStatus,
      platform: 'win32',
      arch: 'x64',
      hasNvidiaGpu: true,
      gpuInfo: { hasGPU: true, computeCapability: '8.9' },
      diarizationDismissed: false,
      summaryDismissed: false,
    });
    assert.ok(banner, `expected banner for ${state.status}`);
    assert.equal(banner.banner, 'parakeet');
    assert.equal(banner.dismissible, false);
    assert.equal(banner.isError, state.expectError);
    assert.match(banner.buttonLabel, state.expectLabel);
  }
});

test('Speaker Identification active progress and broken installs stay visible and non-dismissible once Parakeet is ready', () => {
  const activeDownloadAi = makeAiStatus({ diarizationStatus: 'downloading', summaryStatus: 'notConfigured' });
  const activeBanner = selectRecordSetupBanner({
    parakeetStatus: { status: 'ready' },
    aiStatus: activeDownloadAi,
    platform: 'darwin',
    arch: 'arm64',
    diarizationProgressActive: true,
    diarizationDismissed: true,
  });
  assert.equal(activeBanner?.banner, 'diarization');
  assert.equal(activeBanner?.dismissible, false);

  const brokenDiarizationAi = makeAiStatus({
    diarizationStatus: 'error',
    diarizationLocalState: true,
    summaryStatus: 'notConfigured',
  });
  const brokenBanner = selectRecordSetupBanner({
    parakeetStatus: { status: 'ready' },
    aiStatus: brokenDiarizationAi,
    platform: 'win32',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.9' },
    diarizationDismissed: true,
  });
  assert.equal(brokenBanner?.banner, 'diarization');
  assert.equal(brokenBanner?.dismissible, false);
  assert.equal(brokenBanner?.isError, true);

  // Broken Summaries install also stays visible & non-dismissible after dismissal once Parakeet & Speaker ID are clear.
  const brokenSummaryAi = makeAiStatus({
    diarizationStatus: 'ready',
    summaryStatus: 'error',
    summaryLocalState: true,
  });
  const brokenSummaryBanner = selectRecordSetupBanner({
    parakeetStatus: { status: 'ready' },
    aiStatus: brokenSummaryAi,
    platform: 'linux',
    arch: 'x64',
    hasNvidiaGpu: true,
    gpuInfo: { hasGPU: true, computeCapability: '8.9' },
    summaryDismissed: true,
  });
  assert.equal(brokenSummaryBanner?.banner, 'summary');
  assert.equal(brokenSummaryBanner?.dismissible, false);
  assert.equal(brokenSummaryBanner?.isError, true);
});

test('the processor line shows only while Parakeet stands in for an NVIDIA version that needs repair', () => {
  const { describeProcessorStandIn } = require('../../src/renderer/record-banner-helpers');
  const line = 'Runs on the processor until you repair Parakeet for NVIDIA in Settings > Transcription.';
  const status = { engine: 'parakeet', status: 'ready', device: 'cpu', nvidiaNeedsRepair: true };
  for (const preferences of [{}, { activeEngine: 'parakeet' }, { parakeet: null }]) assert.equal(describeProcessorStandIn(status, preferences), line);
  for (const [name, change, preferences] of [
    ['the processor is chosen', {}, { parakeet: { device: 'cpu' } }],
    ['the processor is chosen by its adapter', {}, { parakeet: { adapterId: 'parakeet-onnx-win-cpu-v1' } }],
    ['NVIDIA is chosen', {}, { parakeet: { device: 'cuda' } }],
    ['NVIDIA was never set up, or a Store edition has none', { nvidiaNeedsRepair: undefined }],
    ['only a certain answer counts', { nvidiaNeedsRepair: 'unknown' }],
    ['NVIDIA is what runs', { device: 'cuda' }],
    ['macOS', { device: 'metal', nvidiaNeedsRepair: undefined }],
    ['another engine is chosen', { engine: 'qwen3-asr' }],
    ...['unknown', 'checking', '', undefined, 'not-installed', 'repair-required', 'downloading'].map((value) => [`status ${value}`, { status: value }]),
  ]) assert.equal(describeProcessorStandIn({ ...status, ...change }, preferences || {}), '', name);
  for (const nothing of [null, undefined, {}]) assert.equal(describeProcessorStandIn(nothing, {}), '');
  assert.equal(describeProcessorStandIn(status, null), '', 'the settings are not read yet');
});

test('diarization dismissal storage helpers persist cleanly and tolerate throwing storage', () => {
  const storage = createMemoryStorage();
  assert.equal(readDiarizationSetupPromptDismissed(storage), false);

  assert.equal(writeDiarizationSetupPromptDismissed(true, storage), true);
  assert.equal(storage.getItem(DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY), '1');
  assert.equal(readDiarizationSetupPromptDismissed(storage), true);

  assert.equal(writeDiarizationSetupPromptDismissed(false, storage), true);
  assert.equal(storage.getItem(DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY), null);
  assert.equal(readDiarizationSetupPromptDismissed(storage), false);

  const throwingStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('SecurityError'); },
    removeItem() { throw new Error('SecurityError'); },
  };
  assert.equal(readDiarizationSetupPromptDismissed(throwingStorage), false);
  assert.equal(writeDiarizationSetupPromptDismissed(true, throwingStorage), false);
  assert.equal(readDiarizationSetupPromptDismissed(null), false);
  assert.equal(writeDiarizationSetupPromptDismissed(true, null), false);
});

test('shouldShowPreRecordParakeetPrompt and buildPreRecordParakeetPrompt cover all Parakeet states', () => {
  assert.equal(shouldShowPreRecordParakeetPrompt({ status: 'ready' }), false);
  assert.equal(shouldShowPreRecordParakeetPrompt({ status: 'unknown' }), false);
  assert.equal(shouldShowPreRecordParakeetPrompt(null), false);

  for (const status of ['not-installed', 'repair-required', 'corrupt', 'device-unavailable', 'error', 'downloading', 'validating', 'unsupported']) {
    assert.equal(shouldShowPreRecordParakeetPrompt({ status }), true, `expected pre-record prompt for ${status}`);
    const prompt = buildPreRecordParakeetPrompt({ status }, { isStoreBuild: true });
    assert.ok(prompt.title.length > 0);
    assert.ok(prompt.description.length > 0);
    assert.equal(prompt.recordAudioOnlyLabel, 'Record audio only');
    assert.match(prompt.description, /record audio/i);
    assert.match(prompt.description, /Library/);
    assert.doesNotMatch(prompt.description, /wheel|executable|runtime archive/i);
  }

  const notInstalledPrompt = buildPreRecordParakeetPrompt({ status: 'not-installed' });
  assert.equal(notInstalledPrompt.setupLabel, 'Set up transcription');
  assert.equal(notInstalledPrompt.focusRepair, false);
  assert.equal(notInstalledPrompt.showSetupAction, true);

  const repairPrompt = buildPreRecordParakeetPrompt({ status: 'repair-required' });
  assert.equal(repairPrompt.setupLabel, 'Repair Parakeet v3');
  assert.equal(repairPrompt.focusRepair, true);
  assert.equal(repairPrompt.showSetupAction, true);

  // "Update your models" may be about to remove that model.
  const updating = buildPreRecordParakeetPrompt({ status: 'repair-required' }, { isUpdating: true });
  assert.deepEqual([updating.title, updating.setupLabel, updating.showsUpdate, updating.focusRepair], ['Your models are being updated', 'Show progress', true, false]);
  assert.equal(buildPreRecordParakeetPrompt({ status: 'not-installed' }, { isUpdating: true }).setupLabel, 'Set up transcription');

  for (const [status, label] of [
    ['downloading', 'View progress'],
    ['validating', 'View progress'],
    ['device-unavailable', 'Open Transcription settings'],
    ['error', 'Open Transcription settings'],
  ]) {
    const prompt = buildPreRecordParakeetPrompt({ status });
    assert.equal(prompt.setupLabel, label, status);
    assert.equal(prompt.focusRepair, false, status);
  }

  const unsupportedPrompt = buildPreRecordParakeetPrompt({ status: 'unsupported' });
  assert.equal(unsupportedPrompt.showSetupAction, false);
});

test('index.html, styles.css, and app.js enforce single-banner hierarchy and persisted Speaker Identification dismissal', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const historyDetailHelpers = require('../../src/renderer/history-detail-helpers');
  const recordBannerHelpers = require('../../src/renderer/record-banner-helpers');
  const aiAddonUiHelpers = require('../../src/renderer/ai-addon-ui-helpers');

  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html'), 'utf8');
  const css = readStyles();
  const appSource = readAppSource();

  assert.ok(html.indexOf('history-detail-helpers.js') < html.indexOf('record-banner-helpers.js'));
  assert.ok(html.indexOf('gpu-status-helpers.js') < html.indexOf('record-banner-helpers.js'));

  assert.match(html, /id="parakeet-setup-banner"/);
  assert.match(html, /id="parakeet-setup-banner-btn"/);
  assert.doesNotMatch(html, /id="parakeet-setup-banner-dismiss"/);
  assert.match(html, /id="diarization-setup-prompt-dismiss"[^>]*aria-label="Dismiss Speaker Identification setup prompt"/);
  assert.match(html, /id="parakeet-pre-record-modal"[^>]*role="dialog"[^>]*aria-labelledby="parakeet-pre-record-title"/);
  assert.match(html, /id="parakeet-pre-record-setup-btn"/);
  assert.match(html, /id="parakeet-pre-record-audio-only-btn"/);
  assert.match(css, /\.diarization-setup-prompt-dismiss\[hidden\]\s*\{\s*display:\s*none;\s*\}/);

  const makeEl = (id) => {
    const classes = new Set();
    const listeners = new Map();
    const attrs = new Map();
    return {
      id,
      hidden: false,
      disabled: false,
      textContent: '',
      title: '',
      dataset: {},
      style: { display: 'none' },
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        remove(...names) { names.forEach((n) => classes.delete(n)); },
        toggle(n, force) {
          if (force === undefined) { if (classes.has(n)) classes.delete(n); else classes.add(n); }
          else if (force) classes.add(n);
          else classes.delete(n);
        },
        contains(n) { return classes.has(n); },
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      click() {
        for (const fn of listeners.get('click') || []) fn({ stopPropagation() {} });
      },
      setAttribute(name, val) { attrs.set(name, String(val)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    };
  };

  const storage = createMemoryStorage();
  const buildHarness = (parakeetStatus) => {
    const ids = [
      'parakeet-setup-banner',
      'parakeet-setup-banner-title',
      'parakeet-setup-banner-message',
      'parakeet-setup-banner-btn',
      'ai-addon-cta-row',
      'ai-addon-cta',
      'ai-addon-cta-title',
      'ai-addon-cta-sub',
      'ai-addon-cta-dismiss',
      'diarization-setup-prompt',
      'diarization-setup-prompt-title',
      'diarization-setup-prompt-message',
      'diarization-setup-prompt-dismiss',
      'home-setup-diarization-btn',
    ];
    const elements = new Map(ids.map((id) => [id, makeEl(id)]));
    const openedTranscription = [];
    const homeSource = readRendererFile('home-prompts.js');
    const homeSlice = homeSource.slice(homeSource.indexOf('function getRendererPlatform('))
      + extractTopLevelFunctionSource(appSource, 'getTranscriptionRetryContext');
    const ctx = vm.createContext({
      document: { getElementById: (id) => elements.get(id) || null },
      navigator: { platform: 'Win32' },
      localStorage: storage,
      inferRendererHostFamily: () => 'win32',
      homePromptContext: { platform: 'win32', arch: 'x64', hasNvidiaGpu: true, cudaInstalled: false },
      cachedDistributionMode: { isStoreBuild: false },
      lastGpuCheckInfo: { hasGPU: true, gpuName: 'RTX 4070', computeCapability: '8.9' },
      lastCudaCheckInfo: null,
      lastStoreSystemCudaStatus: null,
      parakeetEngineStatus: parakeetStatus,
      parakeetEngineOperation: null,
      downloadsIndicatorState: { entries: {} },
      aiAddonStatusSnapshot: makeAiStatus({ diarizationStatus: 'notConfigured', summaryStatus: 'notConfigured' }),
      aiAddonDownloadState: {
        diarization: { active: false, terminal: false, error: false, message: '' },
        summary: { active: false, terminal: false, error: false, message: '' },
      },
      window: { historyDetailHelpers, recordBannerHelpers },
      ...historyDetailHelpers,
      ...recordBannerHelpers,
      describeChosenEngineStatus: require('../../src/renderer/transcription-retry-helpers').describeChosenEngineStatus,
      transcriptionEnginePreferences: { activeEngine: 'parakeet' },
      getRecordLanguage: () => 'auto',
    getLanguagePreferences: () => ({ activeEngine: 'parakeet' }),
      ENGINE_TINYASR: 'tinyasr',
      tinyAsrEngineStatus: null,
      tinyAsrOperations: new Map(),
      qwenEngineStatus: null,
      qwenEngineOperation: null,
      qwenEngineOperationModelId: '',
      askedProcessorMoves: new Map(),
      transcriptionQueueState: { jobs: [], waitingForUser: [] },
      ...aiAddonUiHelpers,
      applyAiAddonButtonState: () => {},
      renderAiAddonProgress: () => {},
      setupAiAddonSettingsListeners: () => {},
      openSettingsAtSummaryAddon: () => {},
      openSettingsAtTranscription: (opts) => { openedTranscription.push({ focusRepair: Boolean(opts && opts.focusRepair) }); },
    });
    vm.runInContext(homeSlice, ctx);
    ctx.setupHomeAiAddonCTA();
    return { ctx, elements, openedTranscription };
  };

  // Boot 1: Parakeet not installed -> ONLY Parakeet banner visible, never Speaker ID or Summaries.
  const boot1 = buildHarness({ status: 'not-installed' });
  boot1.ctx.updateHomeAiAddonCTA(boot1.ctx.aiAddonStatusSnapshot);
  assert.equal(boot1.elements.get('parakeet-setup-banner').style.display, 'flex');
  assert.equal(boot1.elements.get('diarization-setup-prompt').style.display, 'none');
  assert.equal(boot1.elements.get('ai-addon-cta-row').style.display, 'none');

  boot1.elements.get('parakeet-setup-banner-btn').click();
  assert.deepEqual(boot1.openedTranscription, [{ focusRepair: false }]);

  // Parakeet becomes ready -> hides Parakeet banner, reveals Priority 2 (Speaker ID) with Dismiss.
  boot1.ctx.parakeetEngineStatus = { status: 'ready' };
  boot1.ctx.updateHomeAiAddonCTA(boot1.ctx.aiAddonStatusSnapshot);
  assert.equal(boot1.elements.get('parakeet-setup-banner').style.display, 'none');
  assert.equal(boot1.elements.get('diarization-setup-prompt').style.display, 'flex');
  assert.equal(boot1.elements.get('diarization-setup-prompt-dismiss').hidden, false);
  assert.equal(boot1.elements.get('ai-addon-cta-row').style.display, 'none');

  // Dismiss Speaker ID -> persists to localStorage and falls through to Priority 3 (Summaries & Chat).
  boot1.elements.get('diarization-setup-prompt-dismiss').click();
  assert.equal(storage.getItem(DIARIZATION_SETUP_PROMPT_DISMISSED_STORAGE_KEY), '1');
  assert.equal(boot1.elements.get('diarization-setup-prompt').style.display, 'none');
  assert.equal(boot1.elements.get('ai-addon-cta-row').style.display, 'flex');

  // Boot 2: Speaker ID stays dismissed across restart, Summaries & Chat shows.
  const boot2 = buildHarness({ status: 'ready' });
  boot2.ctx.updateHomeAiAddonCTA(boot2.ctx.aiAddonStatusSnapshot);
  assert.equal(boot2.elements.get('parakeet-setup-banner').style.display, 'none');
  assert.equal(boot2.elements.get('diarization-setup-prompt').style.display, 'none');
  assert.equal(boot2.elements.get('ai-addon-cta-row').style.display, 'flex');

  // Dismiss Summaries & Chat -> zero banners remain.
  boot2.elements.get('ai-addon-cta-dismiss').click();
  assert.equal(boot2.elements.get('ai-addon-cta-row').style.display, 'none');
});
