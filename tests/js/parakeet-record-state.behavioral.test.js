'use strict';

// The Record banner and the Start prompt while Parakeet is being installed, repaired, checked or
// removed. Runs the real app.js functions with a fake DOM and a scripted main process.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { extractTopLevelFunctionSource } = require('./source-scan-helpers');
const { readAppSource, readRendererFile } = require('./renderer-source-helpers');
const downloadsHelpers = require('../../src/renderer/downloads-indicator-helpers');
const engineHelpers = require('../../src/renderer/transcription-engine-helpers');
const historyDetailHelpers = require('../../src/renderer/history-detail-helpers');
const recordBannerHelpers = require('../../src/renderer/record-banner-helpers');
const retryHelpers = require('../../src/renderer/transcription-retry-helpers');
const aiAddonUiHelpers = require('../../src/renderer/ai-addon-ui-helpers');

const appSource = readAppSource();

const SETTING_UP = { title: 'Setting up transcription…', button: 'View progress' };
const SET_UP = { title: 'Set up transcription', button: 'Download' };
const REPAIR = { title: 'Repair transcription', button: 'Repair' };

const flush = () => new Promise(setImmediate);

function createElement() {
  const classes = new Set();
  const listeners = new Map();
  return {
    style: {},
    dataset: {},
    textContent: '',
    hidden: false,
    disabled: false,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, force) => (force ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name),
    },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    setAttribute() {},
    removeAttribute() {},
    focus() {},
    click() { listeners.get('click')?.({ stopPropagation() {} }); },
  };
}

function createApp({ status, engineStatus = status, activeDownloads = [] } = {}) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, createElement());
    return elements.get(id);
  };
  const main = { status: engineStatus, pending: null, cancelled: [], statusChecks: 0 };
  const starts = [];
  const operation = (options) => new Promise((resolve, reject) => {
    main.pending = { options: { ...options }, resolve, reject };
  });
  const context = vm.createContext({
    ...historyDetailHelpers,
    ...recordBannerHelpers,
    ...retryHelpers,
    normalizeActiveEngine: engineHelpers.normalizeActiveEngine,
    ENGINE_PARAKEET: 'parakeet',
    ENGINE_QWEN3_ASR: 'qwen3-asr',
    ENGINE_TINYASR: 'tinyasr',
    getRecordLanguage: () => 'auto',
    getLanguagePreferences: () => ({}),
    returnRecordLanguage() {},
    getTranscriptionModel: () => ({ engine: 'parakeet' }),
    useTranscriptionEngine() {},
    tinyAsrEngineStatus: null,
    tinyAsrOperations: new Map(),
    qwenEngineStatus: null,
    qwenEngineOperation: null,
    qwenEngineOperationModelId: '',
    askedProcessorMoves: new Map(),
    onboardingParakeetShownFacts: null,
    askWaitingRecoveryQuestion() {},
    lockBehindWindow: () => () => {},
    transcriptionQueueState: { jobs: [], waitingForUser: [] },
    ...aiAddonUiHelpers,
    ...downloadsHelpers,
    applyDownloadsIndicatorParakeetProgress: downloadsHelpers.applyParakeetSetupProgress,
    buildSetupCancellationOptions: engineHelpers.buildSetupCancellationOptions,
    buildParakeetSettingsView: engineHelpers.buildParakeetSettingsView,
    getParakeetDownloadConsentMessage: engineHelpers.getParakeetDownloadConsentMessage,
    getParakeetRepairConsentMessage: engineHelpers.getParakeetRepairConsentMessage,
    getAcceptedParakeetDownload: engineHelpers.getAcceptedParakeetDownload,
    getParakeetReplacementConsentMessage: engineHelpers.getParakeetReplacementConsentMessage,
    console,
    setTimeout,
    clearTimeout,
    confirm: () => true,
    alert: (message) => assert.fail(message),
    navigator: { platform: 'Linux x86_64' },
    localStorage: { getItem: () => '1', setItem() {} },
    document: (() => {
      const listeners = new Map();
      return {
        getElementById: (id) => (/^onboarding-/.test(id) && !elements.has(id) ? null : element(id)),
        body: { children: [] },
        activeElement: null,
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
      };
    })(),
    // What was started has tests on the whole page (language-page.behavioral.test.js).
    noteDownloadStep() {},
    window: {
      downloadsIndicatorHelpers: downloadsHelpers,
      historyDetailHelpers,
      recordBannerHelpers,
      errorMessageHelpers: require('../../src/renderer/error-message-helpers'),
      transcriptionErrorHelpers: require('../../src/renderer/transcription-error-helpers'),
      electronAPI: {
        getTranscriptionEngineStatus: async () => {
          main.statusChecks += 1;
          return main.status;
        },
        getActiveDownloadsState: async () => ({ items: activeDownloads }),
        setupTranscriptionEngine: operation,
        validateTranscriptionEngine: operation,
        removeTranscriptionEngine: operation,
        cancelTranscriptionEngineSetup: async (options) => { main.cancelled.push(options.operationId); },
      },
    },
    inferRendererHostFamily: () => 'linux',
    homePromptContext: { platform: 'linux', arch: 'x64', hasNvidiaGpu: false },
    cachedDistributionMode: { isStoreBuild: false },
    renderParakeetDownloadFacts() {},
    renderParakeetDownloadFacts() {},
    lastGpuCheckInfo: null,
    lastCudaCheckInfo: null,
    lastStoreSystemCudaStatus: null,
    aiAddonStatusSnapshot: null,
    aiAddonDownloadState: { diarization: {}, summary: {} },
    cudaMigrationUiState: { busy: false },
    transcriptionEnginePreferences: {},
    parakeetEngineStatus: status,
    parakeetEngineOperation: null,
    parakeetEngineOperationError: '',
    setErrorDetailsAfter() {},
    parakeetEngineSettingsBusy: false,
    parakeetSetupProgress: null,
    parakeetSetupOperationId: null,
    parakeetSetupCancelRequested: false,
    parakeetSetupCancelSent: false,
    parakeetPreRecordModalOpen: false,
    parakeetPreRecordCheckInFlight: false,
    // The reminder before the first recording was seen.
    recordingReminderOpen: false,
    hasSeenRecordingReminder: () => true,
    downloadsIndicatorState: downloadsHelpers.createDownloadsIndicatorState(),
    ACTIVE_PARAKEET_UI_STATES: new Set(['checking-device', 'downloading', 'verifying', 'waiting-for-validation', 'validating']),
    initSettingsTab: {}, // Settings was never opened.
    formatBytes: (bytes) => `${bytes} B`,
    addLog() {},
    renderDownloadsIndicator() {},
    refreshCurrentMeetingAudioOnlyUI() {},
    resolveDownloadsIndicatorModelLabel: () => '',
    persistTranscriptionEnginePreferences() {},
    isUpdatingEngine: () => false,
    openSettingsAtTranscription: () => starts.push('settings'),
    // Recording
    normalizeCaptureMode: (mode) => mode,
    getCaptureModeSources: () => ({ includeMic: true, includeDesktop: false }),
    micSelect: { value: 'mic' },
    desktopSelect: { value: '' },
    selectedRecordingTag: null,
    recordingState: 'idle',
    startRecordingEpoch: 0,
    discardRequestedForStart: false,
    setRecordingState: (state) => {
      if (state === 'starting') starts.push(context.activeRecordingAudioOnly ? 'audio-only' : 'record');
    },
    readStartDevices: () => ({ micId: 'mic', desktopId: '' }),
    runRecordingPreflightChecks: async () => false,
  });
  const homeSource = readRendererFile('home-prompts.js');
  vm.runInContext(homeSource.slice(homeSource.indexOf('function getRendererPlatform(')), context);
  for (const name of [
    'getTranscriptionRetryContext',
    'promptParakeetBeforeRecording', 'startRecording', 'validateStartSources', 'createStartAttempt', 'snapshotStartSelection',
    'finishDiscardedStart', 'showRecordingStarted', 'reportStartFailure', 'renderTranscriptionEngineSettings', 'getParakeetSetupActivity',
    'buildParakeetIpcOptions', 'describeEngineFailure', 'refreshTranscriptionEngineStatus', 'sendParakeetSetupCancellation',
    'handleParakeetSetupProgress', 'confirmParakeetDownload', 'requestParakeetSetup', 'forgetParakeetSetupRun', 'setupParakeetEngine', 'cancelParakeetSetup', 'validateParakeetEngine',
    'removeParakeetEngine', 'isParakeetActionBlocked', 'setDownloadsIndicatorState',
    'handleDownloadsIndicatorParakeetProgress', 'clearResolvedDownloadFailures', 'cancelDownloadFromIndicator',
    'hydrateActiveDownloadsIndicator',
  ]) {
    const source = extractTopLevelFunctionSource(appSource, name);
    if (source) vm.runInContext(source, context);
  }

  const banner = () => (element('parakeet-setup-banner').style.display === 'flex'
    ? { title: element('parakeet-setup-banner-title').textContent, button: element('parakeet-setup-banner-btn').textContent }
    : null);
  context.updateHomeAiAddonCTA(null);
  return {
    context,
    main,
    element,
    banner,
    /** The event that main sends to every window. */
    emit: (event) => context.handleParakeetSetupProgress({ operationId: 'op-1', operation: 'install', ...event }),
    /** Main finishes: the final event first, then the reply. */
    async finish(engineResult, event, result = engineResult) {
      main.status = engineResult;
      if (event) context.handleParakeetSetupProgress({ operationId: 'op-1', operation: main.pending?.options.operation, ...event });
      main.pending?.resolve(result);
      for (let turn = 0; turn < 5; turn += 1) await flush();
    },
    /** Presses Start. Returns the prompt, or null when recording started without one. */
    async start(choice = 'cancel') {
      starts.length = 0;
      const run = context.startRecording('mic-only');
      for (let turn = 0; turn < 5 && !context.parakeetPreRecordModalOpen; turn += 1) await flush();
      const prompt = context.parakeetPreRecordModalOpen
        ? { title: element('parakeet-pre-record-title').textContent, button: element('parakeet-pre-record-setup-btn').textContent }
        : null;
      if (prompt) element(`parakeet-pre-record-${choice}-btn`).click();
      await run;
      return { prompt, outcome: starts[0] || 'none' };
    },
  };
}

const NOT_INSTALLED = { status: 'not-installed', device: 'cpu' };
const STILL_SETTING_UP = { title: 'Transcription is still setting up', button: 'View progress' };

const SETUP_ENTRY_POINTS = [
  ['Settings', 'install', NOT_INSTALLED, SET_UP, (app) => app.context.setupParakeetEngine('install')],
  ['Settings', 'repair', { status: 'repair-required', device: 'cpu' }, REPAIR, (app) => app.context.setupParakeetEngine('repair')],
];

for (const [source, operation, status, idleBanner, begin] of SETUP_ENTRY_POINTS) {
  test(`${operation} from ${source}: banner and Start prompt follow it from the click to its end`, async () => {
    const app = createApp({ status });
    assert.deepEqual(app.banner(), idleBanner);

    const run = begin(app);
    assert.equal(app.main.pending.options.operation, operation);
    assert.deepEqual(app.banner(), SETTING_UP, 'before the first progress event');
    assert.deepEqual(await app.start(), { prompt: STILL_SETTING_UP, outcome: 'none' });
    app.emit({ operation, phase: 'downloading', downloadedBytes: 1, totalBytes: 10 });
    assert.deepEqual(app.banner(), SETTING_UP);
    assert.deepEqual(await app.start('audio-only'), { prompt: STILL_SETTING_UP, outcome: 'audio-only' });
    assert.deepEqual(await app.start('setup'), { prompt: STILL_SETTING_UP, outcome: 'settings' });

    await app.finish({ status: 'ready', device: 'cpu' }, { phase: 'completed' });
    await run;
    assert.equal(app.banner(), null);
    assert.deepEqual(await app.start(), { prompt: null, outcome: 'record' });
  });
}

test('a failed or canceled setup goes back to offering setup, on every Start', async () => {
  for (const phase of ['error', 'cancelled']) {
    const app = createApp({ status: NOT_INSTALLED });
    const run = app.context.setupParakeetEngine('install');
    app.emit({ phase: 'downloading' });
    if (phase === 'cancelled') {
      await app.context.cancelParakeetSetup();
      assert.deepEqual(app.main.cancelled, ['op-1']);
      assert.deepEqual(app.banner(), SETTING_UP, 'until main has stopped');
    }
    await app.finish(NOT_INSTALLED, { phase, message: 'Stopped.' }, { ok: false, code: 'PARAKEET_SETUP_CANCELLED' });
    await run;
    assert.deepEqual(app.banner(), SET_UP, phase);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.equal((await app.start()).prompt.title, 'Transcription isn’t set up', phase);
    }
  }
});

test('a setup that was running before a reload is shown, can be cancelled and reports its result', async () => {
  const item = {
    source: 'parakeet', operationId: 'op-1', operation: 'install', phase: 'downloading', status: 'active', downloadedBytes: 5, totalBytes: 10, cancellable: true,
  };
  // The status may arrive before or after the running setup is known.
  for (const status of [null, NOT_INSTALLED]) {
    const app = createApp({ status, engineStatus: NOT_INSTALLED, activeDownloads: [item] });
    await app.context.hydrateActiveDownloadsIndicator();
    assert.deepEqual(app.banner(), SETTING_UP);
    assert.deepEqual((await app.start()).prompt, STILL_SETTING_UP);
    // "View progress" leads to the card of Parakeet in Settings, which reads the same setup.
    assert.equal(app.context.getParakeetSetupActivity().progress.phase, 'downloading');
    await app.context.cancelParakeetSetup();
    assert.deepEqual(app.main.cancelled, ['op-1']);
    assert.equal(app.context.getParakeetSetupActivity().cancelRequested, true);

    await app.finish({ status: 'ready', device: 'cpu' }, { operation: 'install', phase: 'completed' });
    assert.equal(app.banner(), null, 'the result is read without opening Settings');
    assert.deepEqual(await app.start(), { prompt: null, outcome: 'record' });
  }
});

test('the Parakeet step of the CUDA upgrade shows as being set up', async () => {
  const app = createApp({ status: { status: 'repair-required', device: 'cuda' } });
  // startCudaMigration calls main itself, so only progress events reach the other surfaces.
  app.context.cudaMigrationUiState.busy = true;
  app.emit({ operation: 'repair', phase: 'checking-device' });
  assert.deepEqual(app.banner(), SETTING_UP);
  assert.deepEqual((await app.start()).prompt, STILL_SETTING_UP);
  await app.finish({ status: 'repair-required', device: 'cuda' }, { operation: 'repair', phase: 'error', message: 'Stopped.' });
  assert.deepEqual(app.banner(), REPAIR);
});

test('a working install never prompts while it is checked or repaired', async () => {
  const ready = { status: 'ready', device: 'cpu' };
  for (const run of ['validateParakeetEngine', 'setupParakeetEngine']) {
    const app = createApp({ status: ready });
    const done = app.context[run]('repair');
    app.emit({ operation: run === 'setupParakeetEngine' ? 'repair' : 'validate', phase: 'validating' });
    assert.equal(app.banner(), null, run);
    assert.deepEqual(await app.start(), { prompt: null, outcome: 'record' }, run);
    await app.finish(ready, { phase: 'completed' });
    await done;
  }
});

test('removing Parakeet is never shown as setting it up, and offers setup afterwards', async () => {
  const app = createApp({ status: { status: 'repair-required', device: 'cpu' } });
  const run = app.context.removeParakeetEngine();
  app.context.updateHomeAiAddonCTA(null);
  assert.deepEqual(app.banner(), REPAIR);
  assert.equal((await app.start()).prompt.title, 'Transcription needs repair');
  await app.finish(NOT_INSTALLED, null);
  await run;
  assert.deepEqual(app.banner(), SET_UP);
});

test('a status check that answers nothing does not block Start during a setup', async () => {
  const app = createApp({ status: null });
  app.context.window.electronAPI.getTranscriptionEngineStatus = () => new Promise(() => {});
  app.context.readPreRecordParakeetStatus = (read) => recordBannerHelpers.readPreRecordParakeetStatus(read, 5);
  void app.context.setupParakeetEngine('install');
  assert.deepEqual(await app.start('audio-only'), { prompt: STILL_SETTING_UP, outcome: 'audio-only' });
});
