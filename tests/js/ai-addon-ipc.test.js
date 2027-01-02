'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { readAppSource } = require('./renderer-source-helpers');

const { createAiAddonIpc } = require('../../src/main/ai-addon-ipc');
const { createAppState } = require('../../src/main/app-state');
const { createAsyncActionQueue } = require('../../src/main/ai-compute-queue');
const { createSummaryProcessSlot } = require('../../src/main/summary-process-slot');
const {
  getIpcErrorMessage,
  getRetiredSummaryModelNotice,
  isRetiredSummaryRuntimeRepairOffered,
  isSetupCancelError,
  resolveAiAddonSetupOutcome,
} = require('../../src/renderer/ai-addon-ui-helpers');
const { describeModelUnload } = require('../../src/renderer/chat-helpers');
const { extractTopLevelFunctionSource } = require('./source-scan-helpers');

const GiB = 1024 ** 3;
const READY_LINUX_CUDA = {
  statusCode: 'ready',
  installed: true,
  deviceAvailable: true,
  runtimeLoadable: true,
  missingLibraries: [],
  matchedProfile: 'cuda12',
};
// The H-6 nvidia-smi reading. Since H-7 it also gates Linux Speaker ID, which
// needs the GPU's compute capability and driver version from it.
const READY_LINUX_SUMMARY_CUDA13 = {
  feature: 'summary',
  profile: 'cuda13',
  statusCode: 'ready',
  installed: true,
  deviceAvailable: true,
  runtimeLoadable: true,
  missingLibraries: [],
  matchedProfile: 'cuda13',
  gpuName: 'NVIDIA GeForce RTX 4070',
  driverVersion: '620.85.02',
  computeCapability: '8.9',
};

function withPlatform(platform, arch, fn) {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalArch = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      if (originalArch) Object.defineProperty(process, 'arch', originalArch);
    });
}

function createTempUserData(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-ai-addon-ipc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function registerHandlers(overrides = {}, userDataDir = '/tmp/avanevis-ipc-test') {
  const handlers = new Map();
  const events = [];
  const deps = {
    app: { getPath: () => userDataDir },
    path,
    fs,
    pythonConfig: { pythonExe: 'python3', backendPath: '/tmp/backend' },
    spawnTrackedPython: () => {
      throw new Error('spawnTrackedPython should not run in this test');
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    sendToRenderer: (channel, payload) => events.push({ channel, payload }),
    getSafeStorage: () => ({ isEncryptionAvailable: () => false }),
    assertTrustedRendererSender: () => {},
    buildCudaRuntimeEnv: (extra) => ({ ...extra }),
    createAbortableComputeAction: ({ action }) => action(),
    terminateProcessBestEffort: () => {},
    buildManagedDiarizationValidationArgs: () => [],
    buildSummaryArgs: () => [],
    summarizeDiarizationError: (out) => out,
    summarizeSummaryValidationError: (out) => out,
    getCachedCudaStatus: () => READY_LINUX_CUDA,
    resolveCudaStatusForTranscription: async () => READY_LINUX_CUDA,
    getCachedSummaryCudaStatus: () => READY_LINUX_SUMMARY_CUDA13,
    resolveSummaryCudaStatus: async () => READY_LINUX_SUMMARY_CUDA13,
    getSummaryDeviceMemory: async () => ({ totalBytes: 12 * GiB, availableBytes: 11 * GiB }),
    getResidentSummaryModelState: () => ({ status: 'unloaded', modelId: null, modelName: null }),
    releaseSummaryModel: async () => {},
    ...overrides,
  };
  const service = createAiAddonIpc(deps);
  service.registerIpc({
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
  });
  return { service, handlers, events };
}

test('setup-summary-model, validate-summary-model, and set-default-summary-model throw SUMMARY_MODEL_LOADED_IN_MEMORY when blocked solely by resident model VRAM', async (t) => {
  await withPlatform('linux', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    let releaseCalls = 0;
    const residentState = {
      status: 'loaded',
      modelId: 'qwen3.5-9b-q4-k-m',
      modelName: 'Qwen3.5 9B',
    };
    const lowFreeVram = { totalBytes: 12 * GiB, availableBytes: 2 * GiB };

    const { handlers } = registerHandlers({
      getResidentSummaryModelState: () => residentState,
      getSummaryDeviceMemory: async () => lowFreeVram,
      releaseSummaryModel: async () => {
        releaseCalls += 1;
      },
      checkAiAddonSetupStatus: async ({ summaryModelId, deviceMemory }) => {
        const { getSummaryModelFit } = require('../../src/ai-addon/summary-device-fit');
        const { getModelById, getSummaryArtifactForPlatform, getSummaryRuntimeArtifactForPlatform, getSummaryAvailability } = require('../../src/ai-addon-state');
        const targetId = summaryModelId || 'gemma-4-12b';
        const fit = getSummaryModelFit({
          model: getModelById('summary', targetId),
          artifact: getSummaryArtifactForPlatform(targetId, 'linux', 'x64'),
          runtimeArtifact: getSummaryRuntimeArtifactForPlatform('linux', 'x64', undefined, targetId),
          availability: getSummaryAvailability('linux', 'x64', { cudaStatus: READY_LINUX_CUDA, summaryCudaStatus: READY_LINUX_SUMMARY_CUDA13 }),
          deviceMemory,
          platform: 'linux',
        });
        return {
          features: {
            summary: {
              modelId: targetId,
              setupComplete: true,
              status: 'ready',
              fit,
            },
          },
          summaryLibrary: { defaultModelId: 'qwen3.5-9b-q4-k-m', models: [] },
        };
      },
    }, userDataDir);

    for (const channel of ['setup-summary-model', 'validate-summary-model', 'set-default-summary-model']) {
      await assert.rejects(
        () => handlers.get(channel)({ sender: {} }, { modelId: 'gemma-4-12b' }),
        (error) => error
          && error.code === 'SUMMARY_MODEL_LOADED_IN_MEMORY'
          && error.loadedModelId === 'qwen3.5-9b-q4-k-m'
          && error.loadedModelName === 'Qwen3.5 9B',
        channel,
      );
    }
    assert.equal(releaseCalls, 0);
  });
});

test('setup-summary-model refuses a retired model unless it is a runtime-only Repair of an install on disk', async (t) => {
  await withPlatform('linux', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    const { handlers } = registerHandlers({}, userDataDir);
    for (const options of [{ modelId: 'ministral-3-14b' }, { modelId: 'ministral-3-14b', runtimeOnlyRepair: true }]) {
      await assert.rejects(
        () => handlers.get('setup-summary-model')({ sender: {} }, options),
        /Ministral 3 14B has been replaced by Bonsai 2\.5 27B/,
        JSON.stringify(options),
      );
    }
    assert.equal(fs.existsSync(path.join(userDataDir, 'ai-addons', 'models')), false, 'nothing is downloaded or created');
  });
});

test('total VRAM shortfall does not throw SUMMARY_MODEL_LOADED_IN_MEMORY even when a Chat model is loaded', async (t) => {
  await withPlatform('linux', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    const { handlers } = registerHandlers({
      getResidentSummaryModelState: () => ({
        status: 'loaded',
        modelId: 'qwen3.5-4b-q4-k-m',
        modelName: 'Qwen3.5 4B',
      }),
      getSummaryDeviceMemory: async () => ({ totalBytes: 6 * GiB, availableBytes: 2 * GiB }),
    }, userDataDir);

    await assert.rejects(
      () => handlers.get('setup-summary-model')({ sender: {} }, { modelId: 'gemma-4-12b' }),
      (error) => error
        && error.code !== 'SUMMARY_MODEL_LOADED_IN_MEMORY'
        && /more graphics memory/i.test(error.message),
    );
  });
});

test('unloadLoadedModel: true releases the resident model before live VRAM probe in setup, validate, and set-default', async (t) => {
  await withPlatform('linux', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    const manifestDir = path.join(userDataDir, 'ai-addons');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(path.join(manifestDir, 'manifest.json'), JSON.stringify({
      version: 1,
      features: {
        summary: { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' },
      },
      summaryLibrary: {
        defaultModelId: 'qwen3.5-9b-q4-k-m',
        models: {
          'qwen3.5-9b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' },
          'gemma-4-12b': { status: 'ready', modelId: 'gemma-4-12b' },
        },
      },
    }));

    const callOrder = [];
    let residentLoaded = true;
    const { handlers } = registerHandlers({
      getResidentSummaryModelState: () => (
        residentLoaded
          ? { status: 'loaded', modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B' }
          : { status: 'unloaded', modelId: null, modelName: null }
      ),
      releaseSummaryModel: async (reason) => {
        callOrder.push(`release:${reason}`);
        residentLoaded = false;
      },
      getSummaryDeviceMemory: async ({ live }) => {
        callOrder.push(`memory:live=${Boolean(live)}:loaded=${residentLoaded}`);
        return residentLoaded
          ? { totalBytes: 12 * GiB, availableBytes: 2 * GiB }
          : { totalBytes: 12 * GiB, availableBytes: 11.5 * GiB };
      },
      checkAiAddonSetupStatus: async ({ summaryModelId, deviceMemory }) => ({
        features: {
          summary: {
            modelId: summaryModelId || 'gemma-4-12b',
            setupComplete: true,
            status: 'ready',
            fit: { status: 'likely_fits', blocked: false, availableMemoryBytes: deviceMemory?.availableBytes ?? null },
          },
        },
        summaryLibrary: { defaultModelId: 'gemma-4-12b', models: [] },
      }),
    }, userDataDir);

    // 1. set-default-summary-model
    const defaultResult = await handlers.get('set-default-summary-model')(
      { sender: {} },
      { modelId: 'gemma-4-12b', unloadLoadedModel: true },
    );
    assert.equal(defaultResult.features.summary.fit.availableMemoryBytes, 11.5 * GiB);
    assert.deepEqual(callOrder.slice(0, 2), [
      'release:summary_model_setup',
      'memory:live=true:loaded=false',
    ]);

    // 2. validate-summary-model (manifest has no downloaded weights on disk, returns notConfigured with post-unload VRAM)
    callOrder.length = 0;
    residentLoaded = true;
    const validateResult = await handlers.get('validate-summary-model')(
      { sender: {} },
      { modelId: 'gemma-4-12b', unloadLoadedModel: true },
    );
    assert.equal(callOrder[0], 'release:summary_model_setup');
    assert.equal(callOrder[1], 'memory:live=true:loaded=false');
    assert.equal(validateResult.summaryLibrary.models.find((m) => m.modelId === 'gemma-4-12b').fit.availableMemoryBytes, 11.5 * GiB);
  });
});

test('SUMMARY_MODEL_EXIT_UNCONFIRMED blocks setup, validate, and set-default before VRAM probe', async (t) => {
  await withPlatform('linux', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    const slot = createSummaryProcessSlot({
      platform: 'linux',
      kill: () => {},
      releaseTimeoutMs: 5,
      pollMs: 1,
    });
    const stuckProc = new EventEmitter();
    stuckProc.pid = 999999;
    stuckProc.avanevisProcessGroup = true;
    slot.spawnModel(() => stuckProc);

    let memoryProbeCalls = 0;
    const { handlers } = registerHandlers({
      releaseSummaryModel: async () => {
        await slot.ensureExited();
      },
      getSummaryDeviceMemory: async () => {
        memoryProbeCalls += 1;
        return { totalBytes: 12 * GiB, availableBytes: 11 * GiB };
      },
    }, userDataDir);

    for (const channel of ['setup-summary-model', 'validate-summary-model', 'set-default-summary-model']) {
      await assert.rejects(
        () => handlers.get(channel)({ sender: {} }, { modelId: 'gemma-4-12b', unloadLoadedModel: true }),
        (error) => error && error.code === 'SUMMARY_MODEL_EXIT_UNCONFIRMED',
        channel,
      );
    }
    assert.equal(memoryProbeCalls, 0);
  });
});

test('confirmed summary admission waits for active GPU work and holds the queue through the fresh probe', async () => {
  const gpuQueue = createAsyncActionQueue();
  const activeJob = Promise.withResolvers();
  const calls = [];
  void gpuQueue.enqueue(() => activeJob.promise);
  const { handlers } = registerHandlers({
    enqueueGpuResourceAction: gpuQueue.enqueue,
    releaseSummaryModel: async () => { calls.push('release'); },
    getSummaryDeviceMemory: async ({ fresh }) => {
      calls.push(fresh ? 'fresh probe' : 'shared probe');
      throw new Error('stop after probe');
    },
  });
  const operation = handlers.get('set-default-summary-model')({}, { modelId: 'gemma-4-12b', unloadLoadedModel: true });
  const result = assert.rejects(operation, /stop after probe/);
  try {
    await new Promise(setImmediate);
    assert.deepEqual(calls, []);
  } finally {
    activeJob.resolve();
    await result;
  }
  assert.deepEqual(calls, ['release', 'fresh probe']);
});

test('validation preserves exit failure on cancel and skips probes if quit commits during release', async () => {
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  let quitting = false;
  let probes = 0;
  const { handlers } = registerHandlers({
    isQuitCommitted: () => quitting,
    releaseSummaryModel: () => {
      started.resolve();
      return release.promise;
    },
    getSummaryDeviceMemory: async () => { probes += 1; },
    checkAiAddonSetupStatus: async () => ({}),
  });
  const options = { modelId: 'gemma-4-12b', unloadLoadedModel: true };
  const validation = handlers.get('validate-summary-model')({}, options);
  await started.promise;
  await handlers.get('cancel-summary-model-setup')({});
  const failure = assert.rejects(validation, { code: 'SUMMARY_MODEL_EXIT_UNCONFIRMED' });
  release.reject(Object.assign(new Error('exit unconfirmed'), { code: 'SUMMARY_MODEL_EXIT_UNCONFIRMED' }));
  await failure;
  assert.equal(probes, 0);

  const quitHandlers = registerHandlers({
    isQuitCommitted: () => quitting,
    releaseSummaryModel: async () => { quitting = true; },
    getSummaryDeviceMemory: async () => { probes += 1; },
  }).handlers;
  await assert.rejects(quitHandlers.get('set-default-summary-model')({}, options), /quitting/);
  assert.equal(probes, 0);
});

test('a fresh VRAM read replaces an in-flight pre-unload probe', async () => {
  const memorySource = fs.readFileSync(path.join(__dirname, '../../src/main/summary-device-memory.js'), 'utf8');
  const probes = [];
  const ctx = vm.createContext({
    appState: createAppState(),
    os: { totalmem: () => 0, freemem: () => 0 },
    process: { platform: 'linux', env: {} },
    fs: { existsSync: () => true },
    isQuitCommitted: () => false,
    parseNvidiaMemory: (availableBytes) => ({ availableBytes }),
    execFile: (_file, _args, _options, done) => { probes.push(done); },
  });
  vm.runInContext(extractTopLevelFunctionSource(memorySource, 'getSummaryDeviceMemory'), ctx);
  const stale = ctx.getSummaryDeviceMemory({ live: true });
  const fresh = ctx.getSummaryDeviceMemory({ live: true, fresh: true });
  assert.equal(probes.length, 1);
  probes[0](null, 2 * GiB);
  assert.equal((await stale).availableBytes, 2 * GiB);
  assert.equal(probes.length, 2);
  probes[1](null, 11 * GiB);
  assert.equal((await fresh).availableBytes, 11 * GiB);
});

test('quit-drain safety and unknown modelId prevent unloading a resident model', async (t) => {
  await withPlatform('linux', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    let releaseCalls = 0;
    let quitCommitted = true;
    const { handlers } = registerHandlers({
      isQuitCommitted: () => quitCommitted,
      releaseSummaryModel: async () => {
        releaseCalls += 1;
      },
    }, userDataDir);

    await assert.rejects(
      () => handlers.get('setup-summary-model')({ sender: {} }, { modelId: 'gemma-4-12b', unloadLoadedModel: true }),
      (error) => error && error.code === 'QUIT_IN_PROGRESS',
    );
    await assert.rejects(
      () => handlers.get('validate-summary-model')({ sender: {} }, { modelId: 'gemma-4-12b', unloadLoadedModel: true }),
      (error) => error && error.code === 'QUIT_IN_PROGRESS',
    );
    await assert.rejects(
      () => handlers.get('set-default-summary-model')({ sender: {} }, { modelId: 'gemma-4-12b', unloadLoadedModel: true }),
      /quitting/i,
    );
    assert.equal(releaseCalls, 0);

    quitCommitted = false;
    for (const channel of ['setup-summary-model', 'validate-summary-model', 'set-default-summary-model']) {
      await assert.rejects(
        () => handlers.get(channel)({ sender: {} }, { modelId: 'does-not-exist', unloadLoadedModel: true }),
        /Unknown summary model/,
        channel,
      );
    }
    assert.equal(releaseCalls, 0);
  });
});

test('renderer Settings prompts to unload loaded model, retries on SUMMARY_MODEL_LOADED_IN_MEMORY, and syncs state on unload', async () => {
  const appSource = readAppSource();
  const makeElement = (tag = 'div') => ({
    tag,
    className: '',
    children: [],
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    textContent: '',
    attributes: {},
    isConnected: true,
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...items) {
      this.children.push(...items);
    },
    replaceChildren(...items) {
      this.children = [...items];
    },
    remove() {
      this.removed = true;
      const idx = document.body.children.indexOf(this);
      if (idx >= 0) document.body.children.splice(idx, 1);
    },
    setAttribute(k, v) {
      this.attributes[k] = v;
    },
    addEventListener(type, fn) {
      this[type] = fn;
    },
    focus() {
      document.activeElement = this;
    },
  });

  const container = makeElement('div');
  const created = [];
  const document = {
    activeElement: null,
    body: makeElement('body'),
    createElement: (tag) => {
      const el = makeElement(tag);
      created.push(el);
      return el;
    },
    getElementById: (id) => (id === 'summary-model-library' ? container : null),
  };

  const calls = [];
  const toasts = [];
  let unloadCalls = 0;
  let setupShouldThrowLoadedOnce = false;
  const ctx = vm.createContext({
    document,
    isDownloadStarted: () => false,
    getStartedDownloadKey: (feature, modelId) => `${feature}:${modelId}`,
    aiAddonDownloadState: { summary: { active: false } },
    aiAddonStatusSnapshot: null,
    aiAddonStatusRefreshPromise: null,
    chatState: {
      modelState: { status: 'loaded', modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B' },
    },
    formatBytes: (n) => `${n} B`,
    usableSummaryModels: (lib) => (lib?.models || []).filter((m) => m.installed && m.setupComplete && m.status === 'ready' && m.fit?.blocked !== true),
    summaryModelNeedsRepair: require('../../src/renderer/history-detail-helpers').summaryModelNeedsRepair,
    isStoreSummaryModel: () => false,
    setAiAddonProgressState: () => {},
    hideAiAddonProgressSoon: () => {},
    updateAiAddonSettings: () => {},
    updateHomeAiAddonCTA: () => {},
    refreshChatEligibility: async () => {},
    showAppToast: (message, tone) => toasts.push({ message, tone }),
    describeModelUnload,
    getIpcErrorMessage,
    // The nodes of the download block have their own tests, on the real page.
    syncSummaryDownloadFacts: () => [],
    getRetiredSummaryModelNotice,
    isRetiredSummaryRuntimeRepairOffered,
    isSetupCancelError,
    resolveAiAddonSetupOutcome,
    window: {
      confirm: () => true,
      aiAddonErrorHelpers: require('../../src/renderer/ai-addon-error-helpers'),
      aiAddonUiHelpers: require('../../src/renderer/ai-addon-ui-helpers'),
      formatters: require('../../src/renderer/formatters'),
      summaryLanguageHelpers: require('../../src/renderer/summary-language-helpers'),
      downloadFactsHelpers: require('../../src/renderer/download-facts-helpers'),
      electronAPI: {
        setupSummaryModel: async (opts) => {
          calls.push(['setup', opts]);
          if (setupShouldThrowLoadedOnce && !opts.unloadLoadedModel) {
            setupShouldThrowLoadedOnce = false;
            const err = new Error('Qwen3.5 9B is currently loaded in memory. [SUMMARY_MODEL_LOADED_IN_MEMORY:qwen3.5-9b-q4-k-m]');
            err.code = 'SUMMARY_MODEL_LOADED_IN_MEMORY';
            err.loadedModelId = 'qwen3.5-9b-q4-k-m';
            throw err;
          }
          return {
            features: { summary: { modelId: opts.modelId, status: 'ready', setupComplete: true } },
            summaryLibrary: { models: [{ modelId: opts.modelId, status: 'ready', setupComplete: true }] },
            setupOutcome: { state: 'ready', modelId: opts.modelId, message: '' },
          };
        },
        validateSummaryModel: async (opts) => {
          calls.push(['validate', opts]);
          return { ok: true };
        },
        setDefaultSummaryModel: async (opts) => {
          calls.push(['setDefault', opts]);
          return { ok: true };
        },
        unloadHistoryQaModel: async () => {
          unloadCalls += 1;
          return { unloaded: true };
        },
        getAiAddonStatus: async () => ({
          summaryLibrary: library,
        }),
      },
    },
  });

  vm.runInContext(
    appSource.slice(appSource.indexOf('function summaryModelHasFiles('), appSource.indexOf('function chooseSummaryReplacement(')),
    ctx,
  );
  vm.runInContext(appSource.slice(appSource.indexOf('function showAiAddonCheckFailure('), appSource.indexOf('async function refreshHomeAiAddonPrompt(')), ctx);
  vm.runInContext(appSource.slice(appSource.indexOf('function requireAiAddonSetupSuccess('), appSource.indexOf('async function withAiAddonSetupAction(')), ctx);

  const library = {
    defaultModelId: 'qwen3.5-9b-q4-k-m',
    availableBytes: 50 * GiB,
    models: [
      {
        modelId: 'qwen3.5-9b-q4-k-m',
        modelName: 'Qwen3.5 9B',
        installed: true,
        setupComplete: true,
        status: 'ready',
        installedBytes: 6 * GiB,
        fit: { status: 'likely_fits', blocked: false },
      },
      {
        modelId: 'gemma-4-12b',
        modelName: 'Gemma 4 12B',
        installed: false,
        setupComplete: false,
        status: 'notConfigured',
        downloadBytes: 7 * GiB,
        peakFreeBytes: 8 * GiB,
        fit: {
          status: 'needs_more_memory',
          blocked: true,
          memoryType: 'graphics memory',
          totalMemoryBytes: 12 * GiB,
          availableMemoryBytes: 2 * GiB,
          minimumRuntimeBytes: 8 * GiB,
        },
      },
    ],
  };

  // Download button is NOT permanently disabled when blocked solely by AvaNevis's own loaded model.
  ctx.renderSummaryModelLibrary(library);
  const downloadBtn = created.find((el) => el.tag === 'button' && el.textContent === 'Download');
  assert.ok(downloadBtn);
  assert.equal(downloadBtn.disabled, false);

  // Clicking Download opens "Unload model in memory?" modal and passes unloadLoadedModel: true on confirm.
  const downloadPromise = downloadBtn.click();
  await new Promise((resolve) => setImmediate(resolve));
  const overlay = document.body.children[0];
  assert.ok(overlay);
  const dialog = overlay.children[0];
  assert.equal(dialog.children[0].children[0].textContent, 'Unload model in memory?');
  assert.equal(
    dialog.children[1].children[0].textContent,
    'Qwen3.5 9B is currently in memory. Unload it to free graphics or Mac memory and continue with Gemma 4 12B?',
  );
  const [cancelBtn, unloadContinueBtn] = dialog.children[2].children;
  assert.equal(cancelBtn.textContent, 'Cancel');
  assert.equal(unloadContinueBtn.textContent, 'Unload and continue');
  unloadContinueBtn.onclick();
  await downloadPromise;
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['setup', { modelId: 'gemma-4-12b', unloadLoadedModel: true }]]);

  // Cancel on "Unload model in memory?" aborts without calling setupSummaryModel.
  calls.length = 0;
  const cancelDownloadPromise = downloadBtn.click();
  await new Promise((resolve) => setImmediate(resolve));
  const cancelOverlay = document.body.children[0];
  assert.ok(cancelOverlay);
  cancelOverlay.children[0].children[2].children[0].onclick();
  await cancelDownloadPromise;
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), []);

  // Stale renderer state: catches SUMMARY_MODEL_LOADED_IN_MEMORY and offers the same Unload & Continue prompt.
  calls.length = 0;
  created.length = 0;
  ctx.chatState.modelState = { status: 'unloaded', modelId: null, modelName: null };
  library.models[1].fit.blocked = false;
  setupShouldThrowLoadedOnce = true;
  ctx.renderSummaryModelLibrary(library);
  const staleDownloadBtn = created.find((el) => el.tag === 'button' && el.textContent === 'Download');
  const stalePromise = staleDownloadBtn.click();
  await new Promise((resolve) => setImmediate(resolve));
  const retryOverlay = document.body.children[0];
  assert.ok(retryOverlay);
  assert.equal(retryOverlay.children[0].children[0].children[0].textContent, 'Unload model in memory?');
  retryOverlay.children[0].children[2].children[1].onclick();
  await stalePromise;
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['setup', { modelId: 'gemma-4-12b' }],
    ['setup', { modelId: 'gemma-4-12b', unloadLoadedModel: true }],
  ]);
  assert.equal(toasts.length, 0);

  // Use as main model and Check setup also prompt to unload when another model is loaded.
  calls.length = 0;
  created.length = 0;
  ctx.chatState.modelState = { status: 'loaded', modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B' };
  const installedLibrary = {
    defaultModelId: 'qwen3.5-9b-q4-k-m',
    availableBytes: 50 * GiB,
    models: [
      library.models[0],
      {
        modelId: 'gemma-4-12b',
        modelName: 'Gemma 4 12B',
        installed: true,
        setupComplete: true,
        status: 'ready',
        installedBytes: 7 * GiB,
        fit: {
          status: 'needs_more_memory',
          blocked: true,
          memoryType: 'graphics memory',
          totalMemoryBytes: 12 * GiB,
          availableMemoryBytes: 2 * GiB,
          minimumRuntimeBytes: 8 * GiB,
        },
      },
    ],
  };
  ctx.renderSummaryModelLibrary(installedLibrary);
  const setDefaultBtn = created.find((el) => el.tag === 'button' && el.textContent === 'Use as main model');
  assert.ok(setDefaultBtn);
  assert.equal(setDefaultBtn.disabled, false);
  const setDefaultPromise = setDefaultBtn.click();
  await new Promise((resolve) => setImmediate(resolve));
  document.body.children[0].children[0].children[2].children[1].onclick();
  await setDefaultPromise;

  const checkSetupButtons = created.filter((el) => el.tag === 'button' && el.textContent === 'Check setup');
  const gemmaCheckSetupBtn = checkSetupButtons[1];
  assert.ok(gemmaCheckSetupBtn);
  const checkSetupPromise = gemmaCheckSetupBtn.click();
  await new Promise((resolve) => setImmediate(resolve));
  document.body.children[0].children[0].children[2].children[1].onclick();
  await checkSetupPromise;
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['setDefault', { modelId: 'gemma-4-12b', unloadLoadedModel: true }],
    ['validate', { modelId: 'gemma-4-12b', unloadLoadedModel: true }],
  ]);

  // Settings "Free memory" clears summaryDeviceCheckSnapshot.
  created.length = 0;
  ctx.chatState.modelState = { status: 'loaded', modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B' };
  ctx.renderSummaryModelLibrary(library);
  await created.find((el) => el.tag === 'button' && el.textContent === 'Check this computer').click();
  assert.notEqual(vm.runInContext('summaryDeviceCheckSnapshot', ctx), null);
  created.length = 0;
  ctx.renderSummaryModelLibrary(library);
  await created.find((el) => el.tag === 'button' && el.textContent === 'Free memory').click();
  assert.equal(unloadCalls, 1);
  assert.equal(toasts.at(-1).message, 'Model unloaded.');
  assert.equal(vm.runInContext('summaryDeviceCheckSnapshot', ctx), null);

  // A summary still uses the model: the message says so, and the card stays as it is.
  const { unloadHistoryQaModel } = ctx.window.electronAPI;
  ctx.window.electronAPI.unloadHistoryQaModel = async () => ({ unloaded: false, deferred: true, busy: true });
  created.length = 0;
  ctx.renderSummaryModelLibrary(library);
  await created.find((el) => el.tag === 'button' && el.textContent === 'Free memory').click();
  assert.match(toasts.at(-1).message, /when the summary finishes/);
  ctx.window.electronAPI.unloadHistoryQaModel = unloadHistoryQaModel;

  // Both status requests started before Free memory must lose to the new refresh.
  const staleCheck = Promise.withResolvers();
  const staleRefresh = Promise.withResolvers();
  const freshStatus = { summaryLibrary: { ...library, models: [] } };
  let settingsReads = 0;
  ctx.window.electronAPI.getAiAddonStatus = ({ checkDevice }) => {
    if (checkDevice) return staleCheck.promise;
    settingsReads += 1;
    return settingsReads === 1 ? staleRefresh.promise : Promise.resolve(freshStatus);
  };
  created.length = 0;
  ctx.renderSummaryModelLibrary(library);
  const checking = created.find((el) => el.textContent === 'Check this computer').click();
  const refreshing = ctx.refreshAiAddonSettings();
  const unloading = created.find((el) => el.textContent === 'Free memory').click();
  try {
    await new Promise(setImmediate);
    assert.equal(settingsReads, 2);
  } finally {
    staleCheck.resolve({ summaryLibrary: library });
    staleRefresh.resolve({ summaryLibrary: library });
    await Promise.all([checking, refreshing, unloading]);
  }
  assert.equal(ctx.aiAddonStatusSnapshot, freshStatus);
  assert.equal(vm.runInContext('summaryDeviceCheckSnapshot', ctx), null);

  // onHistoryQaModelState clears summaryDeviceCheckSnapshot and calls refreshAiAddonSettings on unload transition.
  let modelStateListener = null;
  let chatRefreshCount = 0;
  const chatCtx = vm.createContext({
    document: { getElementById: () => null },
    chatState: {
      listenersBound: false,
      modelState: { status: 'loaded', modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B' },
      sending: false,
    },
    summaryDeviceCheckSnapshot: new Map([['gemma-4-12b', { fit: { status: 'needs_more_memory' } }]]),
    summaryDeviceCheckGeneration: 0,
    aiAddonStatusRefreshPromise: null,
    summaryLibrary: () => library,
    registerCleanup: () => {},
    renderChatModelPill: () => {},
    renderSummaryModelLibrary: () => {},
    refreshAiAddonSettings: async () => {
      chatRefreshCount += 1;
    },
    syncChatProgressBanner: () => {},
    window: {
      electronAPI: {
        onHistoryQaModelState: (cb) => {
          modelStateListener = cb;
          return () => {};
        },
      },
    },
  });
  const onStateStart = appSource.indexOf('if (window.electronAPI && typeof window.electronAPI.onHistoryQaModelState');
  const onStateEnd = appSource.indexOf('if (window.electronAPI && typeof window.electronAPI.onHistoryQaProgress', onStateStart);
  const unloadSyncStart = appSource.indexOf('function onSummaryModelUnloaded(');
  if (unloadSyncStart !== -1) {
    vm.runInContext(appSource.slice(unloadSyncStart, appSource.indexOf('async function unloadSummaryModelFromUi(', unloadSyncStart)), chatCtx);
  }
  vm.runInContext(appSource.slice(onStateStart, onStateEnd), chatCtx);
  assert.equal(typeof modelStateListener, 'function');

  // loaded -> unloading -> unloaded must clear snapshot and refresh settings.
  modelStateListener({ status: 'unloading', modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B' });
  assert.equal(chatRefreshCount, 0);
  modelStateListener({ status: 'unloaded', modelId: null, modelName: null });
  assert.equal(chatCtx.summaryDeviceCheckSnapshot, null);
  assert.equal(chatRefreshCount, 1);

  // Direct loaded -> unloaded also clears snapshot and refreshes settings.
  chatCtx.chatState.modelState = { status: 'loaded', modelId: 'qwen3.5-9b-q4-k-m', modelName: 'Qwen3.5 9B' };
  chatCtx.summaryDeviceCheckSnapshot = new Map([['gemma-4-12b', { fit: {} }]]);
  modelStateListener({ status: 'unloaded', modelId: null, modelName: null });
  assert.equal(chatCtx.summaryDeviceCheckSnapshot, null);
  assert.equal(chatRefreshCount, 2);
});

for (const [caches, keptCuda, keptSummaryCuda] of [
  ['are cold', null, null],
  ['say that the driver is missing', READY_LINUX_CUDA, { statusCode: 'probeError', driverMissing: true, error: 'nvidia-smi was not found.' }],
]) test(`set-default-summary-model probes the CUDA 13 summary gate (and managed CUDA status) when Linux caches ${caches}`, async (t) => {
  await withPlatform('linux', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    const manifestDir = path.join(userDataDir, 'ai-addons');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(path.join(manifestDir, 'manifest.json'), JSON.stringify({
      version: 1,
      features: {
        summary: { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' },
      },
      summaryLibrary: {
        defaultModelId: 'qwen3.5-9b-q4-k-m',
        models: {
          'qwen3.5-9b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' },
          'qwen3.5-4b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-4b-q4-k-m' },
        },
      },
    }));

    let cudaProbeCalls = 0;
    let summaryCudaProbeCalls = 0;
    const statusCudaInputs = [];
    const statusSummaryCudaInputs = [];
    const { handlers } = registerHandlers({
      getCachedCudaStatus: () => keptCuda,
      getCachedSummaryCudaStatus: () => keptSummaryCuda,
      resolveCudaStatusForTranscription: async () => {
        cudaProbeCalls += 1;
        return READY_LINUX_CUDA;
      },
      resolveSummaryCudaStatus: async ({ registerProcess }) => {
        assert.equal(typeof registerProcess, 'function');
        summaryCudaProbeCalls += 1;
        return READY_LINUX_SUMMARY_CUDA13;
      },
      getSummaryDeviceMemory: async () => ({ totalBytes: 12 * GiB, availableBytes: 11 * GiB }),
      checkAiAddonSetupStatus: async ({ summaryModelId, cudaStatus, summaryCudaStatus, deviceMemory }) => {
        statusCudaInputs.push(cudaStatus);
        statusSummaryCudaInputs.push(summaryCudaStatus);
        const { getSummaryModelFit } = require('../../src/ai-addon/summary-device-fit');
        const { getKnownSummaryModelById, getSummaryArtifactForPlatform, getSummaryRuntimeArtifactForPlatform, getSummaryAvailability } = require('../../src/ai-addon-state');
        const targetId = summaryModelId || 'qwen3.5-4b-q4-k-m';
        const availability = getSummaryAvailability('linux', 'x64', { cudaStatus, summaryCudaStatus });
        const fit = getSummaryModelFit({
          model: getKnownSummaryModelById(targetId),
          artifact: getSummaryArtifactForPlatform(targetId, 'linux', 'x64'),
          runtimeArtifact: getSummaryRuntimeArtifactForPlatform('linux', 'x64', undefined, targetId),
          availability,
          deviceMemory,
          platform: 'linux',
        });
        return {
          features: {
            summary: {
              modelId: targetId,
              setupComplete: true,
              status: 'ready',
              fit,
            },
          },
          summaryLibrary: { defaultModelId: targetId, models: [] },
        };
      },
    }, userDataDir);

    const result = await handlers.get('set-default-summary-model')(
      { sender: {} },
      { modelId: 'qwen3.5-4b-q4-k-m' },
    );
    assert.equal(cudaProbeCalls, 1);
    assert.equal(summaryCudaProbeCalls, 1);
    assert.deepEqual(statusCudaInputs, [READY_LINUX_CUDA, READY_LINUX_CUDA]);
    assert.deepEqual(statusSummaryCudaInputs, [READY_LINUX_SUMMARY_CUDA13, READY_LINUX_SUMMARY_CUDA13]);
    assert.equal(result.features.summary.fit.blocked, false);
    assert.equal(result.summaryLibrary.defaultModelId, 'qwen3.5-4b-q4-k-m');
  });
});

test('set-default-summary-model preserves residentModelId on returned status when setting a smaller model while another model is loaded', async (t) => {
  await withPlatform('linux', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    const manifestDir = path.join(userDataDir, 'ai-addons');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(path.join(manifestDir, 'manifest.json'), JSON.stringify({
      version: 1,
      features: {
        summary: { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' },
      },
      summaryLibrary: {
        defaultModelId: 'qwen3.5-9b-q4-k-m',
        models: {
          'qwen3.5-9b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' },
          'qwen3.5-4b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-4b-q4-k-m' },
          'gemma-4-12b': { status: 'ready', modelId: 'gemma-4-12b' },
        },
      },
    }));

    const statusDeviceMemories = [];
    const { handlers } = registerHandlers({
      getResidentSummaryModelState: () => ({
        status: 'loaded',
        modelId: 'qwen3.5-9b-q4-k-m',
        modelName: 'Qwen3.5 9B',
      }),
      getSummaryDeviceMemory: async () => ({ totalBytes: 12 * GiB, availableBytes: 5 * GiB }),
      checkAiAddonSetupStatus: async ({ summaryModelId, cudaStatus, summaryCudaStatus, deviceMemory }) => {
        statusDeviceMemories.push(deviceMemory);
        const { getSummaryModelFit } = require('../../src/ai-addon/summary-device-fit');
        const { getKnownSummaryModelById, getSummaryArtifactForPlatform, getSummaryRuntimeArtifactForPlatform, getSummaryAvailability } = require('../../src/ai-addon-state');
        const availability = getSummaryAvailability('linux', 'x64', { cudaStatus, summaryCudaStatus });
        const buildFit = (id) => getSummaryModelFit({
          model: getKnownSummaryModelById(id),
          artifact: getSummaryArtifactForPlatform(id, 'linux', 'x64'),
          runtimeArtifact: getSummaryRuntimeArtifactForPlatform('linux', 'x64', undefined, id),
          availability,
          deviceMemory,
          platform: 'linux',
        });
        const activeId = summaryModelId || 'qwen3.5-4b-q4-k-m';
        return {
          features: {
            summary: {
              modelId: activeId,
              setupComplete: true,
              status: 'ready',
              fit: buildFit(activeId),
            },
          },
          summaryLibrary: {
            defaultModelId: activeId,
            models: ['qwen3.5-4b-q4-k-m', 'qwen3.5-9b-q4-k-m', 'gemma-4-12b'].map((id) => ({
              modelId: id,
              setupComplete: true,
              status: 'ready',
              fit: buildFit(id),
            })),
          },
        };
      },
    }, userDataDir);

    const result = await handlers.get('set-default-summary-model')(
      { sender: {} },
      { modelId: 'qwen3.5-4b-q4-k-m' },
    );
    assert.equal(statusDeviceMemories.length, 2);
    assert.equal(statusDeviceMemories[0].residentModelId, undefined);
    assert.equal(statusDeviceMemories[1].residentModelId, 'qwen3.5-9b-q4-k-m');
    assert.equal(statusDeviceMemories[1].residentModelName, 'Qwen3.5 9B');
    assert.equal(result.features.summary.fit.residentModelId, 'qwen3.5-9b-q4-k-m');
    assert.equal(result.features.summary.fit.residentModelName, 'Qwen3.5 9B');
    const gemma = result.summaryLibrary.models.find((m) => m.modelId === 'gemma-4-12b');
    assert.equal(gemma.fit.blocked, false);
    assert.equal(gemma.fit.residentModelId, 'qwen3.5-9b-q4-k-m');
  });
});

test('Linux GPU live probes in set-default-summary-model and validate-diarization-setup serialize behind gpuResourceActionQueue without releasing loaded summary model', async (t) => {
  await withPlatform('linux', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    const manifestDir = path.join(userDataDir, 'ai-addons');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(path.join(manifestDir, 'manifest.json'), JSON.stringify({
      version: 1,
      features: {
        summary: { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' },
      },
      summaryLibrary: {
        defaultModelId: 'qwen3.5-9b-q4-k-m',
        models: {
          'qwen3.5-9b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' },
          'qwen3.5-4b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-4b-q4-k-m' },
        },
      },
    }));

    const gpuQueue = createAsyncActionQueue();
    const activeJob = Promise.withResolvers();
    const callOrder = [];
    let releaseCalls = 0;
    let cudaProbeCalls = 0;
    let driverProbeCalls = 0;

    void gpuQueue.enqueue(async () => {
      callOrder.push('gpu-job-start');
      await activeJob.promise;
      callOrder.push('gpu-job-end');
    });

    const { handlers } = registerHandlers({
      enqueueGpuResourceAction: gpuQueue.enqueue,
      getCachedCudaStatus: () => null,
      releaseSummaryModel: async () => {
        releaseCalls += 1;
      },
      resolveCudaStatusForTranscription: async () => {
        cudaProbeCalls += 1;
        callOrder.push(`cuda-probe-${cudaProbeCalls}`);
        return READY_LINUX_CUDA;
      },
      resolveSummaryCudaStatus: async () => {
        driverProbeCalls += 1;
        callOrder.push(`driver-probe-${driverProbeCalls}`);
        return READY_LINUX_SUMMARY_CUDA13;
      },
      getSummaryDeviceMemory: async () => ({ totalBytes: 12 * GiB, availableBytes: 11 * GiB }),
      checkAiAddonSetupStatus: async ({ summaryModelId }) => ({
        features: {
          summary: {
            modelId: summaryModelId || 'qwen3.5-4b-q4-k-m',
            setupComplete: true,
            status: 'ready',
            fit: { status: 'likely_fits', blocked: false },
          },
        },
        summaryLibrary: { defaultModelId: 'qwen3.5-4b-q4-k-m', models: [] },
      }),
    }, userDataDir);

    const defaultOp = handlers.get('set-default-summary-model')(
      { sender: {} },
      { modelId: 'qwen3.5-4b-q4-k-m' },
    );
    const validateOp = handlers.get('validate-diarization-setup')({ sender: {} });

    await new Promise(setImmediate);
    assert.equal(cudaProbeCalls, 0);
    assert.equal(driverProbeCalls, 0);
    assert.equal(releaseCalls, 0);
    assert.deepEqual(callOrder, ['gpu-job-start']);

    activeJob.resolve();
    const [defaultResult, validateResult] = await Promise.all([defaultOp, validateOp]);
    assert.equal(defaultResult.summaryLibrary.defaultModelId, 'qwen3.5-4b-q4-k-m');
    assert.equal(validateResult.features.diarization.status, 'notConfigured');
    // Summary admission still reads the legacy managed CUDA 12 status and the
    // driver reading; Speaker ID validation reads only the driver (H-7).
    assert.equal(cudaProbeCalls, 1);
    assert.equal(driverProbeCalls, 2);
    assert.equal(releaseCalls, 0);
    assert.deepEqual(callOrder, [
      'gpu-job-start',
      'gpu-job-end',
      'cuda-probe-1',
      'driver-probe-1',
      'driver-probe-2',
    ]);

    // If quit commits while validate-diarization-setup waits in gpuQueue, it skips the probe.
    let quitting = false;
    let quitProbeCalls = 0;
    const quitBlocker = Promise.withResolvers();
    void gpuQueue.enqueue(() => quitBlocker.promise);
    const quitHandlers = registerHandlers({
      enqueueGpuResourceAction: gpuQueue.enqueue,
      isQuitCommitted: () => quitting,
      resolveCudaStatusForTranscription: async () => {
        quitProbeCalls += 1;
        return READY_LINUX_CUDA;
      },
      resolveSummaryCudaStatus: async () => {
        quitProbeCalls += 1;
        return READY_LINUX_SUMMARY_CUDA13;
      },
    }, userDataDir).handlers;
    const queuedValidate = quitHandlers.get('validate-diarization-setup')({ sender: {} });
    await new Promise(setImmediate);
    quitting = true;
    quitBlocker.resolve();
    await assert.rejects(queuedValidate, /quitting/i);
    assert.equal(quitProbeCalls, 0);
  });
});

test('validate-summary-model uses installed legacy CUDA 12 runtime major for resident-model VRAM check', async (t) => {
  const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  await withPlatform('linux', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    // Seed a legacy CUDA 12 llama.cpp runtime directory (without CUDA 13.5).
    const legacyRuntime = AI_MODEL_CATALOG.summary.runtimeArtifacts['linux-x64'];
    const legacyRoot = path.join(userDataDir, 'ai-addons', 'runtimes', 'llama-cpp', legacyRuntime.id);
    const legacyExtract = path.join(legacyRoot, 'extract');
    fs.mkdirSync(legacyExtract, { recursive: true });
    for (const archive of legacyRuntime.artifacts) {
      fs.writeFileSync(path.join(legacyRoot, archive.fileName), 'archive');
      for (const reqFile of archive.requiredFiles || []) {
        const target = path.join(legacyExtract, reqFile.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, 'bin');
      }
    }

    const { handlers } = registerHandlers({
      resolveCudaStatusForTranscription: async () => READY_LINUX_CUDA,
      // Host fails the CUDA 13 gate (e.g., pre-580 driver), but CUDA 12 managed tree is ready.
      resolveSummaryCudaStatus: async () => ({
        feature: 'summary', profile: 'cuda13', statusCode: 'driverTooOld', installed: false,
        deviceAvailable: true, runtimeLoadable: false, missingLibraries: [], error: 'Driver too old for CUDA 13.',
      }),
      getSummaryDeviceMemory: async () => ({
        memoryType: 'vram',
        unified: false,
        totalBytes: 12 * GiB,
        availableBytes: 1 * GiB,
      }),
      getResidentSummaryModelState: () => ({
        status: 'loaded',
        modelId: 'gemma-4-12b',
        modelName: 'Gemma 4 12B',
      }),
    }, userDataDir);

    await assert.rejects(
      () => handlers.get('validate-summary-model')({ sender: {} }, { modelId: 'qwen3.5-9b-q4-k-m' }),
      (error) => error.code === 'SUMMARY_MODEL_LOADED_IN_MEMORY',
    );
  });
});

test('only the status channel lets a check reuse the hash of the Speakrs program', async (t) => {
  const asked = [];
  const { handlers } = registerHandlers({
    checkAiAddonSetupStatus: async (options) => { asked.push(options.reuseSpeakrsCliHashes); return { features: { summary: {} } }; },
  }, createTempUserData(t));
  await handlers.get('get-ai-addon-status')({ sender: {} }, { reuseSpeakrsCliHashes: false });
  await handlers.get('get-ai-addon-status')({ sender: {} });
  assert.deepEqual(asked.splice(0), [true, true], 'the page has no say in it');
  await assert.rejects(handlers.get('set-default-summary-model')({ sender: {} }, { modelId: 'gemma-4-12b' }));
  assert.deepEqual(asked, [undefined]);
});

test('get-active-downloads-state checks trusted sender and returns in-flight AI add-on and extra Parakeet snapshots', async (t) => {
  const userDataDir = createTempUserData(t);
  let trustedChecks = 0;
  let releaseSetup;
  const setupGate = new Promise((resolve) => {
    releaseSetup = resolve;
  });
  const extraParakeet = [{
    id: 'parakeet',
    source: 'parakeet',
    operationId: 'parakeet-op-123',
    operation: 'install',
    phase: 'downloading',
    status: 'active',
    downloadedBytes: 50 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    cancellable: true,
    startedAt: 1000,
    updatedAt: 1000,
  }];

  const { service, handlers } = registerHandlers({
    assertTrustedRendererSender: (event) => {
      trustedChecks += 1;
      if (!event || event.untrusted) {
        throw new Error('Untrusted IPC sender');
      }
    },
    getExtraActiveDownloadsSnapshots: () => extraParakeet,
  }, userDataDir);

  await assert.rejects(
    () => handlers.get('get-active-downloads-state')({ untrusted: true }),
    /Untrusted IPC sender/,
  );

  // Idle AI add-ons still surface extra in-flight snapshots (e.g. Parakeet with operationId)
  const initial = await handlers.get('get-active-downloads-state')({ sender: {} });
  assert.equal(initial.items.length, 1);
  assert.equal(initial.items[0].id, 'parakeet');
  assert.equal(initial.items[0].operationId, 'parakeet-op-123');

  // Active AI add-on setup updates snapshot via emitAiAddonProgress and transitions to cancelling on cancel
  const activeRun = service.runCancellableAiAddonSetup('summary', async (cancelSignal) => {
    service.emitAiAddonProgress({
      feature: 'summary',
      modelId: 'gemma-4-12b',
      phase: 'downloading',
      percent: 42,
      downloadedBytes: 420,
      totalBytes: 1000,
      speedBytesPerSec: 100,
      etaSeconds: 6,
      message: 'Downloading Gemma 4 12B…',
    });
    await setupGate;
    if (cancelSignal.aborted) {
      throw service.createAiAddonCancelError('Summaries & Chat setup was canceled.');
    }
    return { ok: true };
  }, { modelId: 'gemma-4-12b', operation: 'setup' });

  await new Promise(setImmediate);
  const midFlight = await handlers.get('get-active-downloads-state')({ sender: {} });
  assert.equal(midFlight.items.length, 2);
  const summaryItem = midFlight.items.find((item) => item.id === 'summary');
  assert.ok(summaryItem);
  assert.equal(summaryItem.modelId, 'gemma-4-12b');
  assert.equal(summaryItem.percent, 42);
  assert.equal(summaryItem.status, 'active');
  assert.equal(summaryItem.cancellable, true);

  const cancelResult = await handlers.get('cancel-summary-model-setup')({ sender: {} });
  assert.equal(cancelResult.canceled, true);

  const cancellingState = await handlers.get('get-active-downloads-state')({ sender: {} });
  const cancellingSummary = cancellingState.items.find((item) => item.id === 'summary');
  assert.ok(cancellingSummary);
  assert.equal(cancellingSummary.status, 'cancelling');
  assert.equal(cancellingSummary.cancellable, false);

  releaseSetup();
  await assert.rejects(activeRun, (error) => error.code === 'AI_ADDON_SETUP_CANCELLED');

  const afterFinish = await handlers.get('get-active-downloads-state')({ sender: {} });
  assert.equal(afterFinish.items.find((item) => item.id === 'summary'), undefined);
  assert.ok(trustedChecks >= 5);
});

test('a setup that resolves after failing or being cancelled carries its outcome, and progress names the operation', async (t) => {
  const { service, events } = registerHandlers({}, createTempUserData(t));
  const run = (terminal) => service.runCancellableAiAddonSetup('summary', async () => {
    service.emitAiAddonProgress({ feature: 'summary', modelId: 'gemma-4-12b', phase: 'downloading', percent: 10, message: 'Downloading' });
    service.emitAiAddonProgress({ feature: 'summary', modelId: 'gemma-4-12b', ...terminal });
    // setup-summary-model resolves with the add-on status in every case.
    return { features: { summary: { modelId: 'gemma-4-12b', status: 'ready', setupComplete: true } } };
  }, { modelId: 'gemma-4-12b', operation: 'setup' });

  const failed = await run({ phase: 'error', status: 'error', message: 'The CUDA 13 runtime could not be verified.' });
  assert.deepEqual(failed.setupOutcome, {
    state: 'error', modelId: 'gemma-4-12b', message: 'The CUDA 13 runtime could not be verified.',
  });
  const cancelled = await run({ phase: 'cancelled', status: 'notConfigured', message: 'Summaries & Chat setup was canceled.' });
  assert.equal(cancelled.setupOutcome.state, 'cancelled');
  const ready = await run({ phase: 'ready', status: 'ready', message: 'Ready.' });
  assert.equal(ready.setupOutcome.state, 'ready');
  // The outcome of one run never leaks into the next.
  const silent = await service.runCancellableAiAddonSetup('summary', async () => ({ features: {} }), { modelId: 'gemma-4-12b' });
  assert.equal('setupOutcome' in silent, false);

  const progress = events.filter(({ payload }) => payload.feature === 'summary').map(({ payload }) => payload);
  assert.equal(progress.length, 6);
  assert.ok(progress.every((payload) => payload.operation === 'setup'), JSON.stringify(progress));
});

test('a queued setup shown by a reload snapshot still ends when it fails before any progress', async (t) => {
  const { service, handlers, events } = registerHandlers({}, createTempUserData(t));
  const terminalEvents = () => events.filter(({ payload }) => payload.feature === 'summary').map(({ payload }) => payload);

  const failingRun = async (error, { served }) => {
    events.length = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const run = service.runCancellableAiAddonSetup('summary', async () => { await gate; throw error; }, { modelId: 'gemma-4-12b', operation: 'setup' });
    if (served) {
      const snapshot = await handlers.get('get-active-downloads-state')({ sender: {} });
      assert.equal(snapshot.items.length, 1);
    }
    release();
    await assert.rejects(run, (caught) => caught === error);
    return terminalEvents();
  };

  const [failed] = await failingRun(new Error('Not enough disk space.'), { served: true });
  assert.equal(failed.phase, 'error');
  assert.equal(failed.message, 'Not enough disk space.');

  // A loaded model is not a failure: the entry just goes away while the user is asked to unload it.
  const loaded = Object.assign(new Error('Model loaded.'), { code: 'SUMMARY_MODEL_LOADED_IN_MEMORY' });
  const [ended] = await failingRun(loaded, { served: true });
  assert.equal(ended.phase, 'cancelled');

  // Nothing was ever shown, so the rejection alone reports it.
  assert.deepEqual(await failingRun(new Error('Not enough disk space.'), { served: false }), []);
});

test('a set-up that ended is reported, and a check, a pause and a question are not', async () => {
  const reported = [];
  const { service } = registerHandlers({ reportWork: (kind, end) => reported.push([kind, end.id, end.failed]) });
  const run = (terminal, operation) => service.runCancellableAiAddonSetup('summary', async () => {
    if (terminal instanceof Error) throw terminal;
    service.emitAiAddonProgress({ feature: 'summary', ...terminal });
    return { features: {} };
  }, { operation }).catch(() => {});
  const coded = (code) => Object.assign(new Error('x'), { code });
  await run({ phase: 'completed', status: 'ready' }, 'setup');
  await run({ phase: 'error', status: 'error' }, 'setup');
  await run(new Error('no disk'), 'setup');
  assert.deepEqual(reported.splice(0), [['download', 'summary', false], ['download', 'summary', true], ['download', 'summary', true]]);
  await run({ phase: 'cancelled', status: 'notConfigured' }, 'setup');
  await run(coded('AI_ADDON_SETUP_CANCELLED'), 'setup');
  await run(coded('SUMMARY_MODEL_LOADED_IN_MEMORY'), 'setup');
  await run({ phase: 'completed', status: 'ready' }, 'validate');
  assert.deepEqual(reported, []);
});

test('Store runtime validators set gpuNotRead when cached GPU status is cleared, but not on UNSUPPORTED_GPU', async (t) => {
  await withPlatform('win32', 'x64', async () => {
    const userDataDir = createTempUserData(t);
    const storeDist = { isStoreBuild: true, distributionMode: 'store', allowsRuntimeCodeDownload: false };
    const readyStoreCuda = {
      windowsCudaMode: 'system',
      systemCuda: { backends: { speakrs: { ready: true }, llamaCpp: { ready: true } } },
    };
    const unsupportedGpuCuda = {
      windowsCudaMode: 'system',
      systemCuda: {
        backends: {
          speakrs: { ready: false, code: 'UNSUPPORTED_GPU', reason: 'GPU is too old.' },
          llamaCpp: { ready: false, code: 'UNSUPPORTED_GPU', reason: 'GPU is too old.' },
        },
      },
    };
    let liveCachedCuda = null;
    const { service } = registerHandlers({
      distributionMode: storeDist,
      getCachedCudaStatus: () => liveCachedCuda,
    }, userDataDir);

    // Cleared cache mid-validation -> gpuNotRead === true (no Python spawn).
    await assert.rejects(
      service.validateDiarizationRuntime({ engine: 'speakrs', modelRef: 'm', requiredDevice: 'cuda' }),
      (err) => err.gpuNotRead === true && /Re-check/i.test(err.message),
    );
    await assert.rejects(
      service.validateSummaryRuntimeSmoke({
        modelId: 'qwen3.5-9b-q4-k-m',
        runtimeArtifact: { id: 'llama-cpp-win32-x64-cuda-13', executableName: 'llama-cli.exe' },
        runtimeDir: userDataDir,
        cudaStatus: readyStoreCuda,
      }),
      (err) => err.gpuNotRead === true && /Re-check/i.test(err.message),
    );

    // Permanent UNSUPPORTED_GPU -> gpuNotRead is falsy (no Python spawn).
    liveCachedCuda = unsupportedGpuCuda;
    await assert.rejects(
      service.validateDiarizationRuntime({ engine: 'speakrs', modelRef: 'm', requiredDevice: 'cuda' }),
      (err) => !err.gpuNotRead && /GPU is too old/i.test(err.message),
    );
    await assert.rejects(
      service.validateSummaryRuntimeSmoke({
        modelId: 'qwen3.5-9b-q4-k-m',
        runtimeArtifact: { id: 'llama-cpp-win32-x64-cuda-13', executableName: 'llama-cli.exe' },
        runtimeDir: userDataDir,
        cudaStatus: readyStoreCuda,
      }),
      (err) => !err.gpuNotRead && /GPU is too old/i.test(err.message),
    );
  });
});
