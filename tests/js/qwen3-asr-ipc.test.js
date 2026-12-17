'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createTranscriptionService } = require('../../src/main/transcription-service');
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
    fs,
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
        models: {
          'qwen3-asr-0.6b': { id: 'qwen3-asr-0.6b', installed: true, valid: true, status: 'ready' },
          'qwen3-asr-1.7b': { id: 'qwen3-asr-1.7b', installed: true, valid: true, status: 'ready' },
        },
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
  assert.ok(status.models['qwen3-asr-0.6b']);
  assert.ok(status.models['qwen3-asr-1.7b']);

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
  assert.equal(progressEvents[1].engine, 'qwen3-asr');
  assert.equal(progressEvents[1].phase, 'completed');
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
  assert.equal(capturedSpawn.opts.env.HF_TOKEN_PATH, os.devNull);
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

test('queued Qwen3-ASR transcription verifies artifacts, spawns bootstrap CLI, forwards progress, and commits metadata', async (t) => {
  const modelSpec = getQwen3AsrModelSpec('qwen3-asr-0.6b');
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
      modelId: 'qwen3-asr-0.6b',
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
      return { ...meetingRecord, transcriptionStatus: 'completed' };
    },
    onSpawn: (args, opts) => {
      if (args[0] === 'meeting_manager' && args.includes('get')) {
        return createFakeChild({ stdout: JSON.stringify(meetingRecord), exitCode: 0 });
      }
      if (args[0] === 'transcription.qwen3_asr_bootstrap') {
        transcribeSpawn = { args, opts };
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
            modelId: 'qwen3-asr-0.6b',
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
    audioPath: audioFile,
    transcriptPath: transcriptFile,
    duration: 12.5,
    language: 'fa',
    transcriptionStatus: 'pending',
    transcriptionRequest: request,
  };

  const result = await h.service.admitMeetingTranscriptionJob({
    meetingId: meetingRecord.id,
    title: meetingRecord.title,
    durationSeconds: 12.5,
    request,
  });

  assert.equal(result.engine, 'qwen3-asr');
  assert.ok(transcribeSpawn);
  const cli = transcribeSpawn.args;
  assert.equal(cli[0], 'transcription.qwen3_asr_bootstrap');
  assert.equal(cli[cli.indexOf('--mode') + 1], 'transcribe');
  assert.equal(cli[cli.indexOf('--model-id') + 1], 'qwen3-asr-0.6b');
  assert.equal(cli[cli.indexOf('--language') + 1], 'fa');
  assert.equal(cli[cli.indexOf('--context-terms') + 1], 'AvaNevis CrispASR');
  assert.equal(cli[cli.indexOf('--temp-root') + 1], path.join(h.root, 'temp', 'qwen3-asr'));
  assert.equal(cli[cli.indexOf('--title') + 1], 'Farsi Sync');
  assert.equal(transcribeSpawn.opts.env.HF_TOKEN_PATH, os.devNull);

  const progressMsgs = h.events
    .filter((e) => e.channel === 'transcription-progress')
    .map((e) => e.payload);
  assert.ok(progressMsgs.some((msg) => typeof msg === 'string' && msg.includes('Transcribed chunk 1 of 2')));

  assert.ok(committedPayload);
  assert.equal(committedPayload.meetingId, 'meeting-qwen-1');
  assert.equal(committedPayload.payload.result.transcriptionEngine, 'qwen3-asr');
  assert.equal(committedPayload.payload.result.transcriptionModelId, 'qwen3-asr-0.6b');
  assert.equal(committedPayload.payload.result.transcriptionComputeType, 'Q4_K');
  assert.equal(committedPayload.payload.result.detectedLanguage, 'fa');
  assert.equal(committedPayload.payload.result.languageSource, 'qwen3-asr-detected');
  const expectedDevice = runtimeRes.device === 'metal' ? 'mps' : runtimeRes.device;
  assert.equal(committedPayload.payload.result.transcriptionDevice, expectedDevice);
});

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
  assert.equal(res.code, 'IMPORT_SETUP_REQUIRED');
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
