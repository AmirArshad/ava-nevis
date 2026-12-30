'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  cleanupQwen3AsrTempDirs,
  createTranscriptionService,
} = require('../../src/main/transcription-service');
const { createAudioImportService } = require('../../src/main/audio-import-service');
const {
  ENGINE_QWEN3_ASR,
  QWEN3_ASR_DEFAULT_MODEL_ID,
  getQwen3AsrModelSpec,
  resolveQwen3AsrRuntimeSpec,
} = require('../../src/main/qwen3-asr-catalog');
const {
  getQwen3AsrModelDir,
  getQwen3AsrRuntimeDir,
  getQwen3AsrRuntimeExecutablePath,
} = require('../../src/main/qwen3-asr-runtime');
const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
const {
  runWallClockComputeAction,
  getActiveWallClockComputeJobs,
} = require('../../src/main-process/compute-timeout-helpers');

function createQueue() {
  const pending = [];
  return {
    enqueue(action) {
      return new Promise((resolve, reject) => {
        pending.push({ action, resolve, reject });
      });
    },
    async runNext() {
      const item = pending.shift();
      if (!item) return null;
      try {
        const result = await item.action();
        item.resolve(result);
        return result;
      } catch (error) {
        item.reject(error);
        throw error;
      }
    },
    async flush() {
      while (pending.length > 0) {
        try {
          await this.runNext();
        } catch (_error) {
          // Expected when tests assert rejections.
        }
      }
    },
    get pendingCount() {
      return pending.length;
    },
  };
}

function createFakeChild({ stdout = '', stderrLines = [], exitCode = 0, autoClose = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  if (autoClose) {
    queueMicrotask(() => {
      for (const line of stderrLines) {
        child.stderr.emit('data', Buffer.from(`${line}\n`));
      }
      if (stdout) {
        child.stdout.emit('data', Buffer.from(stdout));
      }
      child.emit('close', exitCode);
    });
  }
  return child;
}

/** `tinyasr-cli` counts as not built, also where it was: with it every set-up goes on with the files of the language check. */
const FS_WITHOUT_TINYASR = {
  ...fs,
  lstatSync(target, ...rest) {
    if (/tinyasr-cli(\.exe)?$/.test(String(target))) throw Object.assign(new Error('not built'), { code: 'ENOENT' });
    return fs.lstatSync(target, ...rest);
  },
};

function createHarness(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-ipc-'));
  const recordingsDir = path.join(root, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });

  const events = [];
  const handlers = {};
  const computeQueue = createQueue();
  let quitCommitted = false;
  let pendingCompute = false;

  const ipcMain = {
    handle(channel, fn) {
      handlers[channel] = fn;
    },
  };

  const spawnedCalls = [];

  const service = createTranscriptionService({
    app: { getPath: () => root, isPackaged: false },
    path,
    fs: FS_WITHOUT_TINYASR,
    os,
    pythonConfig: {
      backendPath: path.join(root, 'backend'),
      pythonExe: 'python',
      ffmpegPath: 'ffmpeg',
    },
    spawnTrackedPython: (args, opts) => {
      spawnedCalls.push({ args, opts });
      if (typeof overrides.onSpawn === 'function') {
        return overrides.onSpawn(args, opts);
      }
      return createFakeChild({ stdout: '{"id":"m1","success":true}', exitCode: 0 });
    },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    enqueueAiComputeAction: overrides.immediateQueue
      ? (action) => Promise.resolve().then(action)
      : (action) => computeQueue.enqueue(action),
    createAbortableComputeAction: overrides.createAbortableComputeAction
      || (({ action }) => (overrides.immediateQueue
        ? Promise.resolve().then(action)
        : computeQueue.enqueue(action))),
    hasPendingAiComputeWork: () => pendingCompute || computeQueue.pendingCount > 0,
    getCachedCudaStatus: () => ({ available: false }),
    buildCudaRuntimeEnv: (env) => env || {},
    getAiAddonRuntimeOptions: () => ({}),
    collectPythonProcessOutput: (python) => {
      let stdout = '';
      let stderr = '';
      if (python && python.stdout) {
        python.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      }
      if (python && python.stderr) {
        python.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      }
      return {
        getStdout: () => stdout,
        getStderr: () => stderr,
        assertStdoutWithinLimit: () => {},
      };
    },
    sendToRenderer: (channel, payload) => {
      events.push({ channel, payload });
    },
    appendSpawnLogBuffer: (buf, chunk) => `${buf}${chunk}`,
    appendSpawnJsonStdout: (buf, chunk) => `${buf}${chunk}`,
    assertTrustedRendererSender: () => {},
    getRecordingsDir: () => recordingsDir,
    assertSafeExistingRecordingAudioPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    assertSafeExistingTranscriptPath: (p) => p,
    terminateProcessBestEffort: async (proc) => {
      if (proc && typeof proc.kill === 'function') {
        proc.kill();
      }
    },
    summarizeDiarizationError: (msg) => String(msg || ''),
    sanitizeTranscriptionError: (msg) => String(msg || ''),
    buildTranscriptionPlaceholderMarkdown: () => '# Recording\n\n## Transcript\n\nPending...\n',
    isQuitCommitted: () => quitCommitted,
    runWallClockComputeAction,
    getActiveWallClockComputeJobs,
    detectCpuAvx2SupportImplementation: () => false,
    detectQwen3AsrCuda13: async () => false,
    ...overrides,
  });

  service.registerIpc(ipcMain);

  return {
    root,
    recordingsDir,
    service,
    handlers,
    events,
    computeQueue,
    spawnedCalls,
    setQuitCommitted: (val) => { quitCommitted = Boolean(val); },
    setPendingCompute: (val) => { pendingCompute = Boolean(val); },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('Qwen status, setup and validation use the installed CPU default and honor explicit CUDA', async (t) => {
  if (process.platform === 'darwin' || process.arch !== 'x64') return t.skip('CPU/CUDA runtime selection requires x64 Windows or Linux');
  const seen = [];
  const h = createHarness({
    immediateQueue: true,
    detectQwen3AsrCuda13: async () => true,
    getQwen3AsrStatusImplementation: async ({ device }) => { seen.push(['status', device]); return { status: 'ready', runtime: { device, installed: true }, models: [] }; },
    setupQwen3AsrImplementation: async ({ device }) => { seen.push(['setup', device]); return { device }; },
    validateQwen3AsrImplementation: async ({ device }) => { seen.push(['validate', device]); return { ok: false }; },
  });
  t.after(h.cleanup);
  const spec = resolveQwen3AsrRuntimeSpec({ platform: process.platform, arch: process.arch, device: 'cpu', cpuSupportsAvx2: false });
  const dir = getQwen3AsrRuntimeDir(h.root, spec.runtimeId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'install.json'), '{}');
  for (const channel of ['get-transcription-engine-status', 'setup-transcription-engine', 'validate-transcription-engine']) {
    await h.handlers[channel]({}, { engine: 'qwen3-asr' });
    await h.handlers[channel]({}, { engine: 'qwen3-asr', device: 'cuda' });
  }
  for (const operation of ['status', 'setup', 'validate']) {
    const devices = seen.filter(([name]) => name === operation).map(([, device]) => device);
    assert.ok(devices.includes('cpu'), `${operation} defaults to CPU`);
    assert.ok(devices.includes('cuda'), `${operation} honors CUDA`);
  }
});

test('Windows Qwen status sees Direct system CUDA before check-cuda runs', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows system CUDA cache');
  const reads = [];
  const h = createHarness({
    detectQwen3AsrCuda13: null,
    getCachedCudaStatus: () => null,
    getSystemCudaStatus: async (options) => {
      reads.push(options);
      return { driver: { available: true, maxCudaMajor: 13, computeCapability: '8.9' } };
    },
    getQwen3AsrStatusImplementation: async ({ device, hasCuda13 }) => ({ device, hasCuda13, models: [] }),
  });
  t.after(h.cleanup);
  const status = await h.handlers['get-transcription-engine-status']({}, { engine: 'qwen3-asr' });
  assert.deepEqual(reads, [{ cachedOnly: true }]);
  assert.equal(status.device, 'cuda');
  assert.equal(status.hasCuda13, true);
});

test('get-transcription-engine-status reads cached Linux summary CUDA 13 probe and live-probes on refresh', { skip: process.platform !== 'linux' }, async (t) => {
  const cacheReads = [];
  let liveProbes = 0;
  const readyLinuxGpu = {
    deviceAvailable: true,
    statusCode: 'ready',
    gpuName: 'NVIDIA GeForce RTX 4070',
    driverVersion: '620.85.02',
    computeCapability: '8.9',
  };
  let cached = readyLinuxGpu;
  const h = createHarness({
    detectQwen3AsrCuda13: null,
    detectCpuAvx2SupportImplementation: () => true,
    getCachedCudaStatus: () => null,
    getCachedSummaryCudaStatus: (options) => {
      cacheReads.push(options);
      return cached;
    },
    resolveSummaryCudaStatus: async () => {
      liveProbes += 1;
      cached = readyLinuxGpu;
      return readyLinuxGpu;
    },
    getQwen3AsrStatusImplementation: async ({ device, hasCuda13 }) => ({ device, hasCuda13, models: [] }),
  });
  t.after(h.cleanup);

  const passiveStatus = await h.handlers['get-transcription-engine-status']({}, { engine: 'qwen3-asr' });
  assert.equal(liveProbes, 0);
  assert.ok(cacheReads.length >= 1);
  assert.equal(passiveStatus.device, 'cuda');
  assert.equal(passiveStatus.hasCuda13, true);

  cached = null;
  const refreshedStatus = await h.handlers['get-transcription-engine-status']({}, { engine: 'qwen3-asr', refresh: true });
  assert.equal(liveProbes, 1);
  assert.equal(refreshedStatus.device, 'cuda');
  assert.equal(refreshedStatus.hasCuda13, true);
});

test('get-transcription-engine-status returns populated Qwen3-ASR fields and preserves Parakeet / unknown engine behavior', async (t) => {
  let receivedArgs = null;
  const h = createHarness({
    detectCpuAvx2SupportImplementation: () => true,
    detectQwen3AsrCuda13: async () => true,
    getQwen3AsrStatusImplementation: async (args) => {
      receivedArgs = args;
      return {
        ok: true,
        engine: ENGINE_QWEN3_ASR,
        status: 'ready',
        supported: true,
        cpuSupportsAvx2: args.cpuSupportsAvx2,
        hasCuda13: args.hasCuda13,
        recommendedModelId: 'qwen3-asr-1.7b',
        installedModels: ['qwen3-asr-0.6b', 'qwen3-asr-1.7b'],
        models: [
          { id: 'qwen3-asr-0.6b', variant: '0.6b', displayName: 'Qwen3-ASR 0.6B', installed: true, ready: true, needsRepair: false, status: 'ready', downloadBytes: 0, modelBytes: 669_000_000, requiredFreeBytes: 0, fit: { status: 'fits', recommendedModelId: 'qwen3-asr-1.7b', hardBlocked: false, reason: null } },
          { id: 'qwen3-asr-1.7b', variant: '1.7b', displayName: 'Qwen3-ASR 1.7B', installed: true, ready: true, needsRepair: false, status: 'ready', downloadBytes: 0, modelBytes: 1_800_000_000, requiredFreeBytes: 0, fit: { status: 'fits', recommendedModelId: 'qwen3-asr-1.7b', hardBlocked: false, reason: null } },
        ],
        runtime: {
          id: 'crispasr-win-x64-cuda13',
          device: 'cuda',
          installed: true,
          valid: true,
          downloadBytes: 50_000_000,
        },
        storageBytes: 1_234_567,
      };
    },
  });
  t.after(() => h.cleanup());

  const status = await h.handlers['get-transcription-engine-status']({}, {
    engine: 'qwen3-asr',
    includeStorage: true,
    verifyChecksums: true,
  });

  assert.equal(status.ok, true);
  assert.equal(status.engine, 'qwen3-asr');
  assert.equal(status.status, 'ready');
  assert.equal(status.installed, true);
  assert.equal(status.ready, true);
  assert.equal(status.supported, true);
  assert.equal(status.recommendedModelId, 'qwen3-asr-1.7b');
  assert.equal(status.activeModelId, 'qwen3-asr-1.7b');
  assert.equal(status.device, 'cuda');
  assert.equal(status.cpuSupportsAvx2, true);
  assert.equal(status.hasCuda13, true);
  assert.equal(status.runtimeInstalled, true);
  assert.equal(status.runtimeId, 'crispasr-win-x64-cuda13');
  assert.equal(status.runtimeDownloadBytes, 50_000_000);
  assert.equal(status.storageBytes, 1_234_567);
  assert.equal(Array.isArray(status.models), true);
  assert.ok(status.models.find((m) => m.id === 'qwen3-asr-0.6b'));
  assert.ok(status.models.find((m) => m.id === 'qwen3-asr-1.7b'));

  assert.equal(receivedArgs.cpuSupportsAvx2, true);
  assert.equal(receivedArgs.hasCuda13, true);
  assert.equal(receivedArgs.includeStorage, true);
  assert.equal(receivedArgs.verifyChecksums, true);
  assert.ok(Number.isFinite(receivedArgs.totalRamBytes) && receivedArgs.totalRamBytes > 0);
  assert.ok(Number.isFinite(receivedArgs.freeRamBytes) && receivedArgs.freeRamBytes >= 0);

  // Unknown or omitted engine still returns UNKNOWN_ENGINE (unchanged Parakeet contract).
  const unknown = await h.handlers['get-transcription-engine-status']({}, { engine: 'whisper' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'UNKNOWN_ENGINE');
  const omitted = await h.handlers['get-transcription-engine-status']({}, {});
  assert.equal(omitted.ok, false);
  assert.equal(omitted.code, 'UNKNOWN_ENGINE');
});

test('the facts of a transcription download reach the page unchanged, and a Store build gets none of Qwen3-ASR', async (t) => {
  const { getStatus } = require('../../src/main/qwen3-asr-setup');
  const h = createHarness();
  t.after(() => h.cleanup());
  const factsOf = (status) => [status.downloadFacts, ...status.models.map((model) => model.downloadFacts)];
  const shown = await h.handlers['get-transcription-engine-status']({}, { engine: 'qwen3-asr' });
  const read = await getStatus({ userDataDir: h.root, device: shown.device, cpuSupportsAvx2: false });
  assert.deepEqual(factsOf(shown), factsOf(read));
  if (shown.supported) assert.equal(shown.downloadFacts.totalBytes, shown.downloadBytes);

  const parakeet = require('../../src/main/parakeet-setup');
  const target = { userDataDir: h.root, osRelease: os.release() };
  for (const includeStorage of [true, false]) {
    const page = await h.handlers['get-transcription-engine-status']({}, { engine: 'parakeet', includeStorage });
    const stated = parakeet.getStatus({ ...target, adapterId: page.adapterId, includeStorage });
    assert.ok(page.adapterId && page.downloadFacts.totalBytes === page.downloadBytes);
    assert.deepEqual(page.downloadFacts, stated.downloadFacts);
    assert.deepEqual(page.availableAdapters, stated.availableAdapters);
    assert.ok(page.availableAdapters.every((adapter) => adapter.downloadFacts.totalBytes === adapter.downloadBytes));
  }

  const downloadFacts = { totalBytes: 0, upperBound: false, parts: [] };
  const stale = { status: 'not-installed', supported: true, downloadFacts, models: [{ id: 'qwen3-asr-0.6b', downloadFacts }] };
  const without = { status: 'not-installed', models: [{ id: 'qwen3-asr-0.6b' }] };
  for (const [raw, distributionMode, expected] of [
    [stale, null, downloadFacts], [stale, { distributionMode: 'store', allowsRuntimeCodeDownload: false }, null], [without, null, null],
  ]) {
    const other = createHarness({ distributionMode, getQwen3AsrStatusImplementation: async () => raw });
    t.after(() => other.cleanup());
    assert.deepEqual(factsOf(await other.handlers['get-transcription-engine-status']({}, { engine: 'qwen3-asr' })), [expected, expected]);
  }
});

test('setup-transcription-engine for qwen3-asr emits progress, exposes active download snapshot, guards concurrent setup, and ends with one terminal event', async (t) => {
  let releaseDownload;
  const downloadGate = new Promise((resolve) => { releaseDownload = resolve; });

  const h = createHarness({
    setupQwen3AsrImplementation: async ({ modelId, onProgress, operationId }) => {
      onProgress({
        phase: 'downloading-model',
        modelId,
        downloadedBytes: 500,
        totalBytes: 1000,
        percent: 42,
        speedBytesPerSec: 125,
        etaSeconds: 4,
        message: 'Downloading Qwen3-ASR 0.6B...',
      });
      await downloadGate;
      // qwen3-asr-setup emits 'ready' before returning; IPC handler should only emit one terminal 'completed'.
      onProgress({
        phase: 'ready',
        modelId,
        downloadedBytes: 1000,
        totalBytes: 1000,
      });
      return {
        ok: true,
        engine: ENGINE_QWEN3_ASR,
        modelId,
        runtimeId: 'crispasr-test-cpu',
        device: 'cpu',
        operationId,
      };
    },
    getQwen3AsrStatusImplementation: async () => ({
      ok: true,
      engine: ENGINE_QWEN3_ASR,
      status: 'ready',
      supported: true,
      cpuSupportsAvx2: false,
      hasCuda13: false,
      recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
      installedModels: [QWEN3_ASR_DEFAULT_MODEL_ID],
      models: {
        'qwen3-asr-0.6b': { id: 'qwen3-asr-0.6b', installed: true, valid: true, status: 'ready' },
      },
      runtime: { id: 'crispasr-test-cpu', device: 'cpu', installed: true, valid: true, downloadBytes: 100 },
      storageBytes: 1000,
    }),
  });
  t.after(() => h.cleanup());

  const setupPromise = h.handlers['setup-transcription-engine']({}, {
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-0.6b',
    repair: true,
  });

  // Yield microtask so setup starts and emits first progress.
  await new Promise((resolve) => setImmediate(resolve));

  const snapshot = h.service.getActiveDownloadsSnapshot();
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].feature, 'qwen3-asr');
  assert.equal(snapshot[0].engine, 'qwen3-asr');
  assert.equal(snapshot[0].modelId, 'qwen3-asr-0.6b');
  assert.equal(snapshot[0].operation, 'repair');
  assert.equal(snapshot[0].downloadedBytes, 500);
  assert.equal(snapshot[0].totalBytes, 1000);
  assert.equal(snapshot[0].percent, 42);
  assert.equal(h.service.hasActiveDownloadsOrSetup(), true);

  // Concurrent Qwen3-ASR and Parakeet setups are both rejected while active.
  const busyQwen = await h.handlers['setup-transcription-engine']({}, { engine: 'qwen3-asr' });
  assert.equal(busyQwen.ok, false);
  assert.equal(busyQwen.code, 'QWEN3_ASR_SETUP_BUSY');
  const busyParakeet = await h.handlers['setup-transcription-engine']({}, { engine: 'parakeet' });
  assert.equal(busyParakeet.ok, false);
  assert.equal(busyParakeet.code, 'PARAKEET_SETUP_BUSY');

  releaseDownload();
  const result = await setupPromise;
  assert.equal(result.ok, true);
  assert.equal(result.engine, 'qwen3-asr');
  assert.equal(result.status, 'ready');
  assert.equal(h.service.getActiveDownloadsSnapshot().length, 0);
  assert.equal(h.service.hasActiveDownloadsOrSetup(), false);

  const progressEvents = h.events
    .filter((e) => e.channel === 'transcription-engine-setup-progress')
    .map((e) => e.payload);
  assert.equal(progressEvents.length, 2);
  assert.equal(progressEvents[0].engine, 'qwen3-asr');
  assert.equal(progressEvents[0].modelId, 'qwen3-asr-0.6b');
  assert.equal(progressEvents[0].operation, 'repair');
  assert.equal(progressEvents[0].phase, 'downloading-model');
  assert.equal(progressEvents[0].percent, 42);
  assert.equal(progressEvents[1].engine, 'qwen3-asr');
  assert.equal(progressEvents[1].phase, 'completed');
  assert.equal(progressEvents[1].percent, 100);
  assert.equal(progressEvents[1].status, 'ready');
});

test('cancel-transcription-engine-setup cancels active Qwen3-ASR setup with or without operationId', async (t) => {
  const h = createHarness({
    setupQwen3AsrImplementation: async ({ cancelSignal }) => new Promise((_resolve, reject) => {
      cancelSignal.addEventListener('abort', () => {
        const err = new Error('Qwen3-ASR setup was cancelled.');
        err.code = 'AI_ADDON_SETUP_CANCELLED';
        reject(err);
      }, { once: true });
    }),
  });
  t.after(() => h.cleanup());

  const setupPromise = h.handlers['setup-transcription-engine']({}, {
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-1.7b',
  });
  await new Promise((resolve) => setImmediate(resolve));

  // Cancel without passing operationId (cancels current active setup).
  const cancelRes = await h.handlers['cancel-transcription-engine-setup']({}, { engine: 'qwen3-asr' });
  assert.equal(cancelRes.ok, true);
  assert.ok(cancelRes.operationId);

  const setupRes = await setupPromise;
  assert.equal(setupRes.ok, false);
  assert.equal(setupRes.code, 'AI_ADDON_SETUP_CANCELLED');

  const terminal = h.events
    .filter((e) => e.channel === 'transcription-engine-setup-progress')
    .map((e) => e.payload)
    .pop();
  assert.equal(terminal.phase, 'cancelled');
  assert.equal(terminal.engine, 'qwen3-asr');
  assert.equal(terminal.modelId, 'qwen3-asr-1.7b');
});

test('validate-transcription-engine for qwen3-asr runs qwen3_asr_bootstrap.py --mode validate on compute queue with cleared HF env', async (t) => {
  const modelSpec = getQwen3AsrModelSpec('qwen3-asr-0.6b');
  let capturedSpawn = null;

  const h = createHarness({
    immediateQueue: true,
    validateQwen3AsrImplementation: async ({ userDataDir, modelId }) => {
      const modelDir = getQwen3AsrModelDir(userDataDir, modelId, modelSpec.revision);
      return {
        ok: true,
        engine: ENGINE_QWEN3_ASR,
        modelId,
        revision: modelSpec.revision,
        runtimeId: 'crispasr-test-cpu',
        device: 'cpu',
        modelDir,
        runtimeDir: getQwen3AsrRuntimeDir(userDataDir, 'crispasr-test-cpu'),
        executablePath: path.join(userDataDir, 'crispasr.exe'),
      };
    },
    getQwen3AsrStatusImplementation: async () => ({
      ok: true,
      engine: ENGINE_QWEN3_ASR,
      status: 'ready',
      supported: true,
      cpuSupportsAvx2: false,
      hasCuda13: false,
      recommendedModelId: 'qwen3-asr-0.6b',
      installedModels: ['qwen3-asr-0.6b'],
      models: { 'qwen3-asr-0.6b': { id: 'qwen3-asr-0.6b', installed: true, valid: true, status: 'ready' } },
      runtime: { id: 'crispasr-test-cpu', device: 'cpu', installed: true, valid: true, downloadBytes: 10 },
      storageBytes: 100,
    }),
    onSpawn: (args, opts) => {
      capturedSpawn = { args, opts };
      return createFakeChild({
        stdout: JSON.stringify({ ok: true, engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', device: 'cpu' }),
        exitCode: 0,
      });
    },
  });
  t.after(() => h.cleanup());

  const res = await h.handlers['validate-transcription-engine']({}, {
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-0.6b',
  });

  assert.equal(res.ok, true);
  assert.equal(res.engine, 'qwen3-asr');
  assert.equal(res.status, 'ready');
  assert.equal(res.validation.ok, true);

  assert.ok(capturedSpawn);
  assert.equal(capturedSpawn.args[0], 'transcription.qwen3_asr_bootstrap');
  assert.ok(capturedSpawn.args.includes('--mode'));
  assert.equal(capturedSpawn.args[capturedSpawn.args.indexOf('--mode') + 1], 'validate');
  assert.ok(capturedSpawn.args.includes('--runtime-bin'));
  assert.ok(capturedSpawn.args.includes('--model-path'));
  assert.equal(capturedSpawn.args[capturedSpawn.args.indexOf('--model-id') + 1], 'qwen3-asr-0.6b');
  assert.equal(capturedSpawn.args[capturedSpawn.args.indexOf('--device') + 1], 'cpu');
  assert.equal(capturedSpawn.opts.env.HF_TOKEN, '');
  assert.equal(capturedSpawn.opts.modelJob, true);
  assert.equal(capturedSpawn.opts.env.HF_TOKEN_PATH, os.devNull);
});

test('the setup check of qwen3-asr says when the graphics card was not used', async (t) => {
  const h = createHarness({
    immediateQueue: true,
    validateQwen3AsrImplementation: async ({ modelId }) => ({
      ok: true, modelId, device: 'cuda', modelDir: path.join(os.tmpdir(), 'model'), executablePath: path.join(os.tmpdir(), 'crispasr'),
    }),
    onSpawn: () => createFakeChild({ stderrLines: ['ERROR: QWEN3_ASR_GPU_UNAVAILABLE: no card'], exitCode: 1 }),
  });
  t.after(() => h.cleanup());
  const res = await h.handlers['validate-transcription-engine']({}, { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'QWEN3_ASR_GPU_UNAVAILABLE');
  assert.match(res.message, /^Qwen3-ASR could not use the graphics card \(GPU\) and does not switch/);
});

test('remove-transcription-engine for qwen3-asr rejects when compute is busy and removes model on queue when idle', async (t) => {
  const removedCalls = [];
  const h = createHarness({
    immediateQueue: true,
    removeQwen3AsrImplementation: ({ modelId }) => {
      removedCalls.push(modelId);
      return { ok: true, removedModels: modelId ? [modelId] : ['qwen3-asr-0.6b'], removedRuntimes: true };
    },
    getQwen3AsrStatusImplementation: async () => ({
      ok: true,
      engine: ENGINE_QWEN3_ASR,
      status: 'not-installed',
      supported: true,
      cpuSupportsAvx2: false,
      hasCuda13: false,
      recommendedModelId: 'qwen3-asr-0.6b',
      installedModels: [],
      models: { 'qwen3-asr-0.6b': { id: 'qwen3-asr-0.6b', installed: false, valid: false, status: 'not-installed' } },
      runtime: { id: 'crispasr-test-cpu', device: 'cpu', installed: false, valid: false, downloadBytes: 10 },
      storageBytes: 0,
    }),
  });
  t.after(() => h.cleanup());

  h.setPendingCompute(true);
  const busy = await h.handlers['remove-transcription-engine']({}, {
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-0.6b',
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.code, 'QWEN3_ASR_SETUP_BUSY');
  assert.equal(removedCalls.length, 0);

  h.setPendingCompute(false);
  const removed = await h.handlers['remove-transcription-engine']({}, {
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-0.6b',
  });
  assert.equal(removed.ok, true);
  assert.equal(removed.status, 'not-installed');
  assert.deepEqual(removed.removedModels, ['qwen3-asr-0.6b']);
  assert.equal(removed.removedRuntimes, true);
  assert.deepEqual(removedCalls, ['qwen3-asr-0.6b']);
});

test('queued Qwen3-ASR verifies artifacts, forwards progress and commits metadata', (t) => runQueuedQwen(t, 'success'));
test('a Qwen3-ASR job that did not get the graphics card fails with a GPU error and leaves nothing', (t) => runQueuedQwen(t, 'no-gpu'));
test('queued Qwen3-ASR 1.7B commits Q4_K metadata', (t) => runQueuedQwen(t, 'success', 'qwen3-asr-1.7b'));

async function runQueuedQwen(t, outcome, modelId = 'qwen3-asr-0.6b') {
  const modelSpec = getQwen3AsrModelSpec(modelId);
  const runtimeRes = resolveQwen3AsrRuntimeSpec({
    platform: process.platform,
    arch: process.arch,
    device: null,
    cpuSupportsAvx2: false,
  });
  assert.equal(runtimeRes.ok, true);

  const resolved = resolveTranscriptionRequest(
    {
      engine: 'qwen3-asr',
      modelId,
      language: 'fa',
      contextTerms: 'AvaNevis\n\tCrispASR',
    },
    {
      platform: process.platform,
      arch: process.arch,
      cpuSupportsAvx2: false,
    },
  );
  assert.equal(resolved.ok, true);
  const request = resolved.request;

  let failedReason = null;
  let committedPayload = null;
  let transcribeSpawn = null;
  let meetingRecord = null;

  const h = createHarness({
    immediateQueue: true,
    verifyQwen3AsrModelFilesImplementation: async () => ({ ok: true, modelId: modelSpec.id, files: [] }),
    verifyQwen3AsrRuntimeFilesImplementation: async (runtimeDir, runtimeSpec) => ({
      ok: true,
      runtimeId: runtimeSpec.id,
      executablePath: getQwen3AsrRuntimeExecutablePath(path.dirname(path.dirname(path.dirname(runtimeDir))), runtimeSpec),
    }),
    commitTranscriptionAttempt: async (meetingId, payload) => {
      committedPayload = { meetingId, payload };
      if (outcome !== 'success') throw new Error('commit unavailable');
      return { ...meetingRecord, transcriptionStatus: 'completed' };
    },
    failTranscriptionAttempt: async (_meetingId, _attemptId, reason) => {
      failedReason = reason;
      if (outcome === 'lost') throw new Error('STALE_TRANSCRIPTION_ATTEMPT');
      return { transcriptionStatus: 'failed' };
    },
    onSpawn: (args, opts) => {
      if (args[0] === 'meeting_manager' && args.includes('get')) {
        return createFakeChild({ stdout: JSON.stringify(meetingRecord), exitCode: 0 });
      }
      if (args[0] === 'transcription.qwen3_asr_bootstrap') {
        transcribeSpawn = { args, opts };
        if (outcome === 'no-gpu') {
          return createFakeChild({ stderrLines: [
            JSON.stringify({ type: 'progress', feature: 'transcription', phase: 'transcribing', message: 'Transcribed chunk 1 of 2...', percent: 50 }),
            'ERROR: QWEN3_ASR_GPU_UNAVAILABLE: Qwen3-ASR could not use the graphics card (GPU), so nothing was transcribed.',
          ], exitCode: 1 });
        }
        const outMd = args[args.indexOf('--output-markdown') + 1];
        const outCap = args[args.indexOf('--output-captions') + 1];
        fs.writeFileSync(outMd, '# Test\n\n## Transcript\n\n[00:00] سلام دنیا\n', 'utf8');
        fs.writeFileSync(outCap, JSON.stringify({ schemaVersion: 1, cues: [] }), 'utf8');
        return createFakeChild({
          stderrLines: [
            JSON.stringify({
              type: 'progress',
              feature: 'transcription',
              phase: 'transcribing',
              message: 'Transcribed chunk 1 of 2...',
              percent: 50,
            }),
          ],
          stdout: JSON.stringify({
            engine: 'qwen3-asr',
            modelId,
            device: runtimeRes.device,
            computeType: 'gguf',
            language: 'fa',
            detectedLanguage: 'fa',
            languageSource: 'qwen3-asr-detected',
            duration: 12.5,
            text: 'سلام دنیا',
            segments: [{ start: 0, end: 2.5, text: 'سلام دنیا' }],
            output_file: outMd,
          }),
          exitCode: 0,
        });
      }
      return createFakeChild({ stdout: '{}', exitCode: 0 });
    },
  });
  t.after(() => h.cleanup());

  const audioFile = path.join(h.recordingsDir, 'meeting-farsi.opus');
  const transcriptFile = path.join(h.recordingsDir, 'meeting-farsi.md');
  fs.writeFileSync(audioFile, 'fake-opus');
  fs.writeFileSync(transcriptFile, '# Pending\n');
  meetingRecord = {
    id: 'meeting-qwen-1',
    title: 'Farsi Sync',
    date: '2026-07-09T23:30:05.123456',
    audioPath: audioFile,
    transcriptPath: transcriptFile,
    duration: 12.5,
    language: 'fa',
    transcriptionStatus: 'pending',
    transcriptionRequest: request,
  };

  const job = h.service.admitMeetingTranscriptionJob({
    meetingId: meetingRecord.id,
    title: meetingRecord.title,
    durationSeconds: 12.5,
    request,
  });

  if (outcome === 'no-gpu') {
    await assert.rejects(job, { code: 'QWEN3_ASR_GPU_UNAVAILABLE', message: /^Qwen3-ASR could not use the graphics card / });
    assert.equal(failedReason, 'QWEN3_ASR_GPU_UNAVAILABLE');
    assert.equal(committedPayload, null);
    assert.deepEqual(fs.readdirSync(h.recordingsDir).sort(), ['meeting-farsi.md', 'meeting-farsi.opus']);
    return;
  }
  if (outcome !== 'success') {
    await assert.rejects(job, /commit unavailable/);
    assert.equal(fs.existsSync(committedPayload.payload.candidatePath), outcome === 'lost');
    if (outcome === 'failed') assert.equal(fs.existsSync(committedPayload.payload.captionsCandidatePath), false);
    return;
  }
  const result = await job;
  assert.equal(result.engine, 'qwen3-asr');
  assert.ok(transcribeSpawn);
  const cli = transcribeSpawn.args;
  assert.equal(cli[0], 'transcription.qwen3_asr_bootstrap');
  assert.equal(cli[cli.indexOf('--mode') + 1], 'transcribe');
  assert.equal(cli[cli.indexOf('--model-id') + 1], modelId);
  assert.equal(cli[cli.indexOf('--language') + 1], 'fa');
  assert.equal(cli.includes('--context-terms=AvaNevis CrispASR'), true);
  assert.equal(cli.includes('--recorded-at=2026-07-09T23:30:05.123456'), true);
  const jobTempRoot = cli[cli.indexOf('--temp-root') + 1];
  const resolvedRoot = await fs.promises.realpath(h.root);
  const expectedTempPrefix = path.join(resolvedRoot, 'temp', 'qwen3-asr', 'avanevis-qwen3-asr-');
  assert.ok(
    process.platform === 'win32'
      ? jobTempRoot.toLowerCase().startsWith(expectedTempPrefix.toLowerCase())
      : jobTempRoot.startsWith(expectedTempPrefix),
    `Expected ${jobTempRoot} to start with ${expectedTempPrefix}`,
  );
  assert.equal(fs.existsSync(jobTempRoot), false, 'per-job Qwen3-ASR temp dir must be removed in finally');
  assert.equal(cli.includes('--title=Farsi Sync'), true);
  assert.equal(transcribeSpawn.opts.env.HF_TOKEN_PATH, os.devNull);
  assert.equal(transcribeSpawn.opts.modelJob, true);

  const progressMsgs = h.events
    .filter((e) => e.channel === 'transcription-progress')
    .map((e) => e.payload);
  assert.ok(progressMsgs.some((msg) => typeof msg === 'string' && msg.includes('Transcribed chunk 1 of 2')));

  assert.ok(committedPayload);
  assert.equal(committedPayload.meetingId, 'meeting-qwen-1');
  assert.equal(committedPayload.payload.result.transcriptionEngine, 'qwen3-asr');
  assert.equal(committedPayload.payload.result.transcriptionModelId, modelId);
  assert.equal(committedPayload.payload.result.computeType, modelId === 'qwen3-asr-0.6b' ? 'Q8_0' : 'Q4_K');
  assert.equal(committedPayload.payload.result.transcriptionComputeType, modelSpec.precision);
  assert.equal(committedPayload.payload.result.detectedLanguage, 'fa');
  assert.equal(committedPayload.payload.result.languageSource, 'qwen3-asr-detected');
  const expectedDevice = runtimeRes.device === 'metal' ? 'mps' : runtimeRes.device;
  assert.equal(committedPayload.payload.result.transcriptionDevice, expectedDevice);
}

test('queued Qwen3-ASR transcription fails closed when model or runtime verification fails without spawning Python', async (t) => {
  const resolved = resolveTranscriptionRequest(
    { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', language: 'en' },
    { platform: process.platform, arch: process.arch, cpuSupportsAvx2: false },
  );
  assert.equal(resolved.ok, true);
  const request = resolved.request;

  let bootstrapSpawned = false;
  let failedRecorded = null;
  let meetingRecord = null;

  const h = createHarness({
    immediateQueue: true,
    verifyQwen3AsrModelFilesImplementation: async () => {
      const err = new Error('Qwen3-ASR model file failed SHA-256 verification.');
      err.code = 'QWEN3_ASR_ARTIFACT_INVALID';
      throw err;
    },
    failTranscriptionAttempt: async (meetingId, attemptId, errMsg) => {
      failedRecorded = { meetingId, attemptId, errMsg };
    },
    onSpawn: (args) => {
      if (args[0] === 'meeting_manager' && args.includes('get')) {
        return createFakeChild({ stdout: JSON.stringify(meetingRecord), exitCode: 0 });
      }
      if (args[0] === 'transcription.qwen3_asr_bootstrap') {
        bootstrapSpawned = true;
      }
      return createFakeChild({ stdout: '{}', exitCode: 0 });
    },
  });
  t.after(() => h.cleanup());

  const audioFile = path.join(h.recordingsDir, 'corrupt.opus');
  fs.writeFileSync(audioFile, 'fake-opus');
  meetingRecord = {
    id: 'meeting-corrupt',
    title: 'Corrupt',
    audioPath: audioFile,
    transcriptPath: path.join(h.recordingsDir, 'corrupt.md'),
    transcriptionStatus: 'pending',
    transcriptionRequest: request,
  };

  await assert.rejects(
    () => h.service.admitMeetingTranscriptionJob({ meetingId: meetingRecord.id, request }),
    (error) => error && error.code === 'QWEN3_ASR_ARTIFACT_INVALID',
  );
  assert.equal(bootstrapSpawned, false);
  assert.ok(failedRecorded);
  assert.equal(failedRecorded.meetingId, 'meeting-corrupt');
});

test('validateImportSelection and audio-import-service forward Qwen3-ASR engine, modelId, and contextTerms and check readiness', async (t) => {
  let qwenReady = false;
  const h = createHarness({
    getQwen3AsrStatusImplementation: async () => ({
      ok: true,
      engine: ENGINE_QWEN3_ASR,
      status: qwenReady ? 'ready' : 'not-installed',
      supported: true,
      cpuSupportsAvx2: false,
      hasCuda13: false,
      recommendedModelId: 'qwen3-asr-0.6b',
      installedModels: qwenReady ? ['qwen3-asr-0.6b'] : [],
      models: {
        'qwen3-asr-0.6b': {
          id: 'qwen3-asr-0.6b',
          installed: qwenReady,
          valid: qwenReady,
          status: qwenReady ? 'ready' : 'not-installed',
        },
      },
      runtime: { id: 'crispasr-test-cpu', device: 'cpu', installed: qwenReady, valid: qwenReady, downloadBytes: 10 },
    }),
  });
  t.after(() => h.cleanup());

  await assert.rejects(
    () => h.service.validateImportSelection({
      language: 'fa',
      transcriptionSelection: { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', contextTerms: 'Tehran' },
    }),
    (error) => error && error.code === 'IMPORT_SETUP_REQUIRED',
  );

  qwenReady = true;
  const validated = await h.service.validateImportSelection({
    language: 'fa',
    transcriptionSelection: { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', contextTerms: 'Tehran' },
  });
  assert.equal(validated.engine, 'qwen3-asr');
  assert.equal(validated.modelId, 'qwen3-asr-0.6b');
  assert.equal(validated.language, 'fa');
  assert.equal(validated.contextTerms, 'Tehran');

  // Verify audio-import-service normalizes flat engine/modelId/contextTerms into transcriptionSelection.
  let seenValidationOpts = null;
  const importSvc = createAudioImportService({
    dialog: { showOpenDialog: async () => ({ filePaths: [path.join(h.root, 'clip.wav')] }) },
    getMainWindow: () => null,
    getRecordingsDir: () => h.recordingsDir,
    ffmpegPath: 'ffmpeg',
    validateImportSelection: async (opts) => {
      seenValidationOpts = opts;
      throw Object.assign(new Error('stop early'), { code: 'IMPORT_SETUP_REQUIRED' });
    },
    finalizeRecordingTranscription: async () => ({ success: true }),
    assertTrustedRendererSender: () => {},
    sendToRenderer: () => {},
    isQuitCommitted: () => false,
  });
  fs.writeFileSync(path.join(h.root, 'clip.wav'), 'dummy');
  await importSvc.select();
  const res = await importSvc.start({
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-1.7b',
    language: 'fa',
    contextTerms: 'AvaNevis',
  });
  assert.deepEqual([res.code, res.error], ['IMPORT_SETUP_REQUIRED', 'The selected transcription engine or model needs setup in Settings.'], 'a raw text is not shown');
  assert.deepEqual(seenValidationOpts.transcriptionSelection, {
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-1.7b',
    contextTerms: 'AvaNevis',
  });
});

test('resumePendingTranscriptions admits stored pending Qwen3-ASR meetings without rewriting them to Parakeet', async (t) => {
  const resolved = resolveTranscriptionRequest(
    { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', language: 'fa' },
    { platform: process.platform, arch: process.arch, cpuSupportsAvx2: false },
  );
  assert.equal(resolved.ok, true);
  const request = resolved.request;

  const h = createHarness({
    listMeetings: async () => ([
      {
        id: 'pending-qwen-1',
        title: 'Pending Farsi',
        audioPath: path.join(os.tmpdir(), 'pending.opus'),
        transcriptPath: path.join(os.tmpdir(), 'pending.md'),
        duration: 5,
        language: 'fa',
        transcriptionStatus: 'pending',
        transcriptionRequest: request,
      },
    ]),
  });
  t.after(() => h.cleanup());

  const resumed = await h.service.resumePendingTranscriptions();
  assert.equal(resumed.success, true);
  assert.equal(resumed.enqueuedCount, 1);
  assert.deepEqual(resumed.meetingIds, ['pending-qwen-1']);
  assert.equal(h.computeQueue.pendingCount, 1);
});

test('C4: Store distributionMode blocks Qwen3-ASR setup, validate, import, and queued transcription while allowing remove', async (t) => {
  const storeMode = { distributionMode: 'store', allowsRuntimeCodeDownload: false };
  let removed = false;
  const h = createHarness({
    immediateQueue: true,
    distributionMode: storeMode,
    removeQwen3AsrImplementation: () => {
      removed = true;
      return { ok: true, removedModels: ['qwen3-asr-0.6b'], removedRuntimes: true };
    },
    getQwen3AsrStatusImplementation: async () => ({
      ok: true,
      engine: ENGINE_QWEN3_ASR,
      status: 'unsupported',
      supported: false,
      models: [{ id: 'qwen3-asr-0.6b', installed: false, ready: false, status: 'unsupported' }],
      runtime: null,
      storageBytes: 0,
    }),
  });
  t.after(() => h.cleanup());

  const status = await h.handlers['get-transcription-engine-status']({}, { engine: 'qwen3-asr' });
  assert.equal(status.supported, false);
  assert.equal(status.status, 'unsupported');
  assert.equal(status.reason, 'Qwen3-ASR runtime downloads are not available in Microsoft Store builds.');
  assert.equal(Array.isArray(status.models), true);

  const setupRes = await h.handlers['setup-transcription-engine']({}, { engine: 'qwen3-asr' });
  assert.equal(setupRes.ok, false);
  assert.equal(setupRes.code, 'STORE_RUNTIME_DOWNLOAD_DISABLED');

  const valRes = await h.handlers['validate-transcription-engine']({}, { engine: 'qwen3-asr' });
  assert.equal(valRes.ok, false);
  assert.equal(valRes.code, 'STORE_RUNTIME_DOWNLOAD_DISABLED');

  await assert.rejects(
    () => h.service.validateImportSelection({
      language: 'fa',
      transcriptionSelection: { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b' },
    }),
    (err) => err && err.code === 'STORE_RUNTIME_DOWNLOAD_DISABLED',
  );

  const resolved = resolveTranscriptionRequest(
    { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', language: 'fa' },
    { platform: process.platform, arch: process.arch, cpuSupportsAvx2: false },
  );
  await assert.rejects(
    () => h.service.admitMeetingTranscriptionJob({ meetingId: 'store-blocked-1', request: resolved.request }),
    (err) => err && err.code === 'STORE_RUNTIME_DOWNLOAD_DISABLED',
  );

  const removeRes = await h.handlers['remove-transcription-engine']({}, { engine: 'qwen3-asr' });
  assert.equal(removeRes.ok, true);
  assert.equal(removed, true);
});

test('M1: Parakeet-only paths never invoke AVX2 detection', async (t) => {
  let avx2Calls = 0;
  const h = createHarness({
    detectCpuAvx2SupportImplementation: () => {
      avx2Calls += 1;
      return true;
    },
  });
  t.after(() => h.cleanup());

  h.service.getNewWorkTargetOptions();
  await h.handlers['get-transcription-engine-status']({}, { engine: 'whisper' });
  assert.equal(avx2Calls, 0, 'Parakeet and non-Qwen paths must never invoke AVX2 detection');
});

test('M3: setup-transcription-engine for Qwen3-ASR downloads off-queue and serializes promotion via enqueueGpuResourceAction', async (t) => {
  const gpuQueue = createQueue();
  let downloadStarted = false;
  let promoted = false;
  const h = createHarness({
    enqueueGpuResourceAction: (action) => gpuQueue.enqueue(action),
    setupQwen3AsrImplementation: async ({ modelId, runPromotion }) => {
      downloadStarted = true;
      await runPromotion({
        action: async () => {
          promoted = true;
        },
      });
      return { ok: true, engine: ENGINE_QWEN3_ASR, modelId, runtimeId: 'crispasr-test-cpu', device: 'cpu' };
    },
    getQwen3AsrStatusImplementation: async () => ({
      ok: true,
      engine: ENGINE_QWEN3_ASR,
      status: 'ready',
      supported: true,
      models: [{ id: 'qwen3-asr-0.6b', installed: true, ready: true, status: 'ready' }],
      runtime: { id: 'crispasr-test-cpu', device: 'cpu', installed: true, valid: true, downloadBytes: 10 },
    }),
  });
  t.after(() => h.cleanup());

  const setupPromise = h.handlers['setup-transcription-engine']({}, { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(downloadStarted, true, 'download must start off-queue');
  assert.equal(promoted, false, 'promotion must wait for gpu resource queue');
  assert.equal(gpuQueue.pendingCount, 1);

  await gpuQueue.runNext();
  const res = await setupPromise;
  assert.equal(res.ok, true);
  assert.equal(promoted, true);
});

test('H5 + M4: cleanupQwen3AsrTempDirs sweeps stale job dirs safely and leading-hyphen args use = syntax', async (t) => {
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-sweep-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qwen3-outside-'));
  t.after(() => {
    fs.rmSync(tmpUserData, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const qwenTempRoot = path.join(tmpUserData, 'temp', 'qwen3-asr');
  const staleJobDir = path.join(qwenTempRoot, 'avanevis-qwen3-asr-stale-123');
  const unrelatedDir = path.join(qwenTempRoot, 'keep-other-dir');
  fs.mkdirSync(staleJobDir, { recursive: true });
  fs.writeFileSync(path.join(staleJobDir, 'decoded.wav'), 'audio');
  // Of TinyASR, killed while its sound was evened out.
  const staleTinyAsrDir = path.join(tmpUserData, 'temp', 'tinyasr', 'avanevis-tinyasr-stale-123');
  fs.mkdirSync(staleTinyAsrDir, { recursive: true });
  fs.writeFileSync(path.join(staleTinyAsrDir, 'sound.wav'), 'audio');
  fs.writeFileSync(path.join(staleTinyAsrDir, 'sound.wav.evened'), 'audio');
  fs.mkdirSync(unrelatedDir, { recursive: true });
  const symlinkJobDir = path.join(qwenTempRoot, 'avanevis-qwen3-asr-symlink');
  fs.symlinkSync(outsideDir, symlinkJobDir, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(outsideDir, 'precious.txt'), 'do-not-delete');

  const cleaned = await cleanupQwen3AsrTempDirs(tmpUserData);
  assert.equal(cleaned.removed.length, 2);
  assert.equal(fs.existsSync(staleJobDir), false);
  assert.equal(fs.existsSync(staleTinyAsrDir), false);
  assert.equal(fs.existsSync(unrelatedDir), true);
  assert.equal(fs.existsSync(path.join(outsideDir, 'precious.txt')), true);

  // Leading-hyphen title & contextTerms must use --flag=value syntax.
  const modelSpec = getQwen3AsrModelSpec('qwen3-asr-0.6b');
  const resolved = resolveTranscriptionRequest(
    { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', language: 'en', contextTerms: '--leading-term' },
    { platform: process.platform, arch: process.arch, cpuSupportsAvx2: false },
  );
  let capturedCli = null;
  let meetingRecord = null;
  const h = createHarness({
    immediateQueue: true,
    verifyQwen3AsrModelFilesImplementation: async () => ({ ok: true, modelId: modelSpec.id, files: [] }),
    verifyQwen3AsrRuntimeFilesImplementation: async (_dir, rtSpec) => ({
      ok: true,
      runtimeId: rtSpec.id,
      executablePath: path.join(tmpUserData, 'crispasr.exe'),
    }),
    commitTranscriptionAttempt: async () => ({ ...meetingRecord, transcriptionStatus: 'completed' }),
    onSpawn: (args) => {
      if (args[0] === 'meeting_manager' && args.includes('get')) {
        return createFakeChild({ stdout: JSON.stringify(meetingRecord), exitCode: 0 });
      }
      if (args[0] === 'transcription.qwen3_asr_bootstrap') {
        capturedCli = args;
        const outMd = args[args.indexOf('--output-markdown') + 1];
        fs.writeFileSync(outMd, '# Test\n\n## Transcript\n\n[00:00] hello\n', 'utf8');
        return createFakeChild({
          stdout: JSON.stringify({ engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', device: 'cpu', duration: 1, text: 'hello', segments: [{ start: 0, end: 1, text: 'hello' }] }),
          exitCode: 0,
        });
      }
      return createFakeChild({ stdout: '{}', exitCode: 0 });
    },
  });
  t.after(() => h.cleanup());

  const audioFile = path.join(h.recordingsDir, 'hyphen.opus');
  fs.writeFileSync(audioFile, 'fake');
  meetingRecord = {
    id: 'm-hyphen',
    title: '--leading-title',
    audioPath: audioFile,
    transcriptPath: path.join(h.recordingsDir, 'hyphen.md'),
    duration: 1,
    language: 'en',
    transcriptionStatus: 'pending',
    transcriptionRequest: resolved.request,
  };
  await h.service.admitMeetingTranscriptionJob({ meetingId: 'm-hyphen', title: '--leading-title', request: resolved.request });
  assert.ok(capturedCli);
  assert.equal(capturedCli.includes('--context-terms=--leading-term'), true);
  assert.equal(capturedCli.includes('--title=--leading-title'), true);
});
