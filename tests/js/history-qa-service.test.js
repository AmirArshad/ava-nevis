'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');

const { createChatThreadStore } = require('../../src/main/chat-thread-store');
const {
  createHistoryQaService,
  resolveLlamaServerBinary,
  HISTORY_QA_CANCEL_CODE,
} = require('../../src/main/history-qa-service');

let fakePid = 30000;
function createFakeProcess() {
  const proc = new EventEmitter();
  fakePid += 1;
  proc.pid = fakePid;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const stdinEmitter = new EventEmitter();
  stdinEmitter.chunks = [];
  stdinEmitter.write = (data) => {
    if (data !== undefined) {
      const str = String(data);
      stdinEmitter.chunks.push(str);
      proc._stdinText = stdinEmitter.chunks.join('');
      stdinEmitter.emit('data', str);
    }
    return true;
  };
  stdinEmitter.end = (data) => {
    if (data !== undefined) {
      const str = String(data);
      stdinEmitter.chunks.push(str);
      proc._stdinText = stdinEmitter.chunks.join('');
      stdinEmitter.emit('data', str);
    }
    stdinEmitter.emit('end');
  };
  proc.stdin = stdinEmitter;
  proc.kill = (signal = 'SIGTERM') => {
    proc.killedSignal = signal;
    setImmediate(() => proc.emit('close', 0));
  };
  return proc;
}

function makeQaHarness({
  tmpDir,
  platform = 'linux',
  arch = 'x64',
  aiStatus = null,
  cudaReady = true,
  createServerSibling = true,
  serverShaOverride = null,
  idleTimeoutMs = 60 * 1000,
  onQaRunnerPayload = null,
  checkStatus = null,
  queueAction = null,
  getSummaryArtifactPath = null,
  getSummaryArtifactForPlatform = null,
  getSummaryDeviceMemory = async () => null,
  ensureSummaryProcessExited = async () => {},
  // H-6: new installs run the pinned llama.cpp CUDA 13.5 build; 12 models a
  // legacy CUDA 12 install (before H-6) that has not been repaired yet.
  runtimeCudaMajor = 13,
  verifyLlamaCudaMaps = null,
} = {}) {
  const recordingsDir = path.join(tmpDir, 'recordings');
  const runtimeArtifactStub = runtimeCudaMajor === 12
    ? { id: 'llama-cpp-v0.3.0-linux-x64-cuda-12.8', acceleration: 'cuda' }
    : { id: `llama-cpp-b13368-${platform}-x64-cuda-13.5`, platform, acceleration: 'cuda', cudaMajor: 13 };
  const extractDir = path.join(tmpDir, 'ai-addons', 'models', 'summary', 'qwen3.5-9b-q4-k-m', 'runtime', `${platform}-${arch}`, 'extract', runtimeCudaMajor === 12 ? 'cuda-12.8' : 'cuda-13.5');
  const modelDir = path.join(tmpDir, 'ai-addons', 'models', 'summary', 'qwen3.5-9b-q4-k-m');
  fs.mkdirSync(recordingsDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  if (platform === 'linux' && runtimeCudaMajor === 12) {
    fs.mkdirSync(path.join(tmpDir, 'ai-addons', 'cuda', 'python'), { recursive: true });
  }
  const cliPath = path.join(extractDir, platform === 'win32' ? 'llama-cli.exe' : 'llama-cli');
  fs.writeFileSync(cliPath, 'cli-binary');
  const serverPath = path.join(extractDir, platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  if (createServerSibling) {
    fs.writeFileSync(serverPath, 'fake-llama-server-binary');
  }
  const serverBytes = fs.existsSync(serverPath) ? fs.readFileSync(serverPath) : Buffer.alloc(0);
  const pinnedLinuxServer = {
    runtimeId: runtimeArtifactStub.id,
    sha256: serverShaOverride || createHash('sha256').update(serverBytes).digest('hex'),
    sizeBytes: serverBytes.length,
  };

  const modelPath = path.join(modelDir, 'Qwen3.5-9B-Q4_K_M.gguf');
  fs.writeFileSync(modelPath, 'gguf');

  const events = [];
  const handlers = new Map();
  const spawnedServers = [];
  const spawnedPython = [];
  const retrievalPayloads = [];
  const answerPayloads = [];
  let queueRuns = 0;

  const chatThreadStore = createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs });
  let syncCalls = 0;
  const historySearchService = {
    getGeneration: () => 1,
    enqueueOperation: (action) => action(),
    retainProcessUntilExit: () => {},
    getIndexPath: () => path.join(tmpDir, 'search', 'history-index.sqlite'),
    async ensureSynced() {
      syncCalls += 1;
      return { synced: true };
    },
  };

  let retrievalEvidence = [
    {
      evidenceId: 'E1',
      meetingId: 'm1',
      meetingTitle: 'Launch Sync',
      meetingDate: '2026-11-18T10:00:00',
      startSec: 65,
      endSec: 80,
      speaker: 'Alice',
      excerpt: 'Beta launches December 4.',
      text: 'Beta launches December 4.',
      sourceTranscriptHash: 'sha256:123',
    },
  ];
  let searchedMeetingCount = 1;
  let healthHealthy = true;
  let computeBusy = false;
  const getModelByIdCalls = [];
  const summaryCudaProbes = [];
  const managedCudaProbes = [];
  const mapsChecks = [];

  const service = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform,
    arch,
    idleTimeoutMs,
    pinnedLinuxServer,
    pythonConfig: { backendPath: path.join(tmpDir, 'backend') },
    getBackendModuleArgs: (mod, args) => ['-m', mod, ...args],
    getAiAddonRuntimeOptions: (opts) => opts || {},
    getSummaryDeviceMemory,
    ensureSummaryProcessExited,
    checkAiAddonSetupStatus: checkStatus || (async () => aiStatus || ({
      features: {
        summary: {
          status: 'ready',
          setupComplete: true,
          modelId: 'qwen3.5-9b-q4-k-m',
          cache: { valid: true },
          runtimeCache: { valid: true },
        },
      },
    })),
    getSummaryArtifactForPlatform: getSummaryArtifactForPlatform || (() => ({ id: 'qwen-artifact', modelId: 'qwen3.5-9b-q4-k-m', fileName: 'Qwen3.5-9B-Q4_K_M.gguf' })),
    getSummaryRuntimeArtifactForPlatform: () => ({ ...runtimeArtifactStub }),
    getModelById: (feature, modelId) => {
      getModelByIdCalls.push([feature, modelId]);
      return { id: modelId, label: 'Qwen 3.5 9B (Q4_K_M)' };
    },
    getSummaryArtifactPath: getSummaryArtifactPath || (() => modelPath),
    getSummaryRuntimeDir: () => path.dirname(path.dirname(extractDir)),
    buildSummaryRuntimeEnv: () => (runtimeCudaMajor === 12
      ? { LD_LIBRARY_PATH: extractDir }
      : { LD_LIBRARY_PATH: extractDir, AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT: extractDir, AVANEVIS_LLAMA_CUDA_MAJOR: '13' }),
    verifyLlamaCudaMaps: async (args) => {
      mapsChecks.push(args);
      if (verifyLlamaCudaMaps) {
        return verifyLlamaCudaMaps(args);
      }
      return { cudaLibraries: [`${extractDir}/libcudart.so.13`, '/usr/lib/libcuda.so.1'], violations: [] };
    },
    resolveSummaryCudaStatus: async (opts) => {
      summaryCudaProbes.push(opts);
      return cudaReady ? {
        feature: 'summary',
        profile: 'cuda13',
        statusCode: 'ready',
        installed: true,
        deviceAvailable: true,
        runtimeLoadable: true,
        missingLibraries: [],
        matchedProfile: 'cuda13',
      } : {
        feature: 'summary',
        profile: 'cuda13',
        statusCode: 'driverTooOld',
        installed: true,
        deviceAvailable: true,
        runtimeLoadable: false,
        missingLibraries: [],
        matchedProfile: null,
        error: 'NVIDIA driver 535.0 is older than 580.65.06.',
      };
    },
    resolveCudaStatusForTranscription: async () => (managedCudaProbes.push(true), cudaReady ? {
      statusCode: 'ready',
      installed: true,
      deviceAvailable: true,
      runtimeLoadable: true,
      missingLibraries: [],
      matchedProfile: 'cuda12',
    } : {
      statusCode: 'missing',
      installed: false,
      deviceAvailable: false,
      runtimeLoadable: false,
      missingLibraries: ['libcublas.so.12'],
      matchedProfile: null,
    }),
    historySearchService,
    chatThreadStore,
    enqueueAiComputeAction: async (action) => {
      queueRuns += 1;
      return queueAction ? queueAction(action) : action();
    },
    enqueueGpuResourceActionForQa: async (action) => action(),
    hasPendingAiComputeWork: () => computeBusy,
    sendToRenderer(channel, payload) {
      events.push({ channel, payload });
    },
    assertTrustedRendererSender(event) {
      if (event && event.untrusted) {
        throw new Error('Untrusted IPC sender');
      }
    },
    allocateLoopbackPort: async () => 45678,
    probeServerHealth: async () => healthHealthy,
    spawnServerProcess(exePath, args, opts) {
      const proc = createFakeProcess();
      spawnedServers.push({ exePath, args, env: opts.env, cwd: opts.cwd, proc });
      return proc;
    },
    spawnTrackedPython(args) {
      const proc = createFakeProcess();
      spawnedPython.push({ args, proc });
      if (args.includes('history_qa.qa_runner') && args.includes('--two-phase')) {
        let stdinBuf = '';
        let closed = false;
        proc.once('close', () => { closed = true; });
        const handleLine = (line) => {
          if (closed || !line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.op === 'retrieve') {
            proc._retrievePayload = msg;
            retrievalPayloads.push(msg);
            setImmediate(() => {
              if (closed) return;
              const currentEvidence = retrievalEvidence;
              proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
                phase: 'retrieved',
                evidenceCount: currentEvidence.length,
                searchedMeetingCount,
                evidence: currentEvidence,
              })}\n`));
              if (currentEvidence.length === 0) {
                proc.emit('close', 0);
              }
            });
          } else if (msg.op === 'abort') {
            setImmediate(() => {
              if (!closed) proc.emit('close', 0);
            });
          } else if (msg.op === 'answer') {
            answerPayloads.push(msg);
            setImmediate(() => {
              if (closed) return;
              if (onQaRunnerPayload) {
                onQaRunnerPayload(msg, proc);
                return;
              }
              proc.stderr.emit('data', Buffer.from(`${JSON.stringify({
                type: 'progress',
                feature: 'history-qa',
                phase: 'generating',
                percent: 60,
                message: 'Synthesizing locally…',
              })}\n`));
              proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
                status: 'answered',
                answerMarkdown: 'Beta launches on December 4 [E1].',
                citations: msg.evidence || retrievalEvidence,
                searchedMeetingCount,
                evidenceCount: (msg.evidence || retrievalEvidence).length,
              })}\n`));
              proc.emit('close', 0);
            });
          }
        };
        proc.stdin.on('data', (chunk) => {
          stdinBuf += String(chunk);
          const lines = stdinBuf.split('\n');
          stdinBuf = lines.pop();
          for (const line of lines) handleLine(line);
        });
        proc.stdin.on('end', () => {
          if (stdinBuf.trim()) {
            const tail = stdinBuf;
            stdinBuf = '';
            handleLine(tail);
          }
        });
        return proc;
      }
      setImmediate(() => {
        if (args.includes('history_qa.retrieval')) {
          const parsed = JSON.parse(proc._stdinText || '{}');
          retrievalPayloads.push(parsed);
          proc.stdout.emit('data', Buffer.from(JSON.stringify({
            searchedMeetingCount,
            evidence: retrievalEvidence,
          })));
          proc.emit('close', 0);
        } else if (args.includes('history_qa.qa_runner')) {
          const stdinPayload = JSON.parse(proc._stdinText || '{}');
          answerPayloads.push(stdinPayload);
          if (onQaRunnerPayload) {
            onQaRunnerPayload(stdinPayload, proc);
            return;
          }
          proc.stderr.emit('data', Buffer.from(`${JSON.stringify({
            type: 'progress',
            feature: 'history-qa',
            phase: 'generating',
            percent: 60,
            message: 'Synthesizing locally…',
          })}\n`));
          proc.stdout.emit('data', Buffer.from(JSON.stringify({
            status: 'answered',
            answerMarkdown: 'Beta launches on December 4 [E1].',
            citations: retrievalEvidence,
            searchedMeetingCount,
            evidenceCount: retrievalEvidence.length,
          })));
          proc.emit('close', 0);
        }
      });
      return proc;
    },
    collectPythonProcessOutput(python) {
      let stdout = '';
      let stderr = '';
      python.stdout.on('data', (d) => { stdout += String(d); });
      python.stderr.on('data', (d) => { stderr += String(d); });
      return {
        getStdout: () => stdout,
        getStderr: () => stderr,
        assertStdoutWithinLimit() {},
      };
    },
    terminateProcessBestEffort: async (proc) => {
      if (proc && typeof proc.kill === 'function') {
        proc.kill('SIGTERM');
      }
    },
  });

  service.registerIpc({
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
  });

  return {
    service,
    handlers,
    events,
    spawnedServers,
    spawnedPython,
    retrievalPayloads,
    answerPayloads,
    getQueueRuns: () => queueRuns,
    getSyncCalls: () => syncCalls,
    setRetrievalEvidence(next, count = 1) {
      retrievalEvidence = next;
      searchedMeetingCount = count;
    },
    setHealthHealthy(val) {
      healthHealthy = val;
    },
    setComputeBusy(val) {
      computeBusy = val;
    },
    getModelByIdCalls: () => getModelByIdCalls,
    summaryCudaProbes,
    managedCudaProbes,
    mapsChecks,
    extractDir,
  };
}

test('zero-hit preflight never acquires compute queue or loads llama-server', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-zero-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const h = makeQaHarness({ tmpDir });
  assert.equal(h.service.getModelState().status, 'unloaded');

  h.setRetrievalEvidence([], 3);
  const res = await h.handlers.get('ask-history')({}, { question: 'Where is Atlantis?' });
  assert.equal(res.status, 'no_matching_excerpts');
  assert.equal(res.failureReason, 'no_matching_excerpts');
  assert.equal(res.modelLoaded, false);
  assert.equal(h.getQueueRuns(), 0);
  assert.equal(h.spawnedServers.length, 0);
  assert.equal(h.service.getModelState().status, 'unloaded');
  assert.equal(h.getSyncCalls(), 1);
});

test('lazy llama-server boots with 127.0.0.1 + LLAMA_API_KEY env, reuses warm session, and manual unload clears VRAM', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-warm-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const endpoint = process.env.HF_ENDPOINT;
  process.env.HF_ENDPOINT = 'https://hub.example';
  t.after(() => { if (endpoint === undefined) delete process.env.HF_ENDPOINT; else process.env.HF_ENDPOINT = endpoint; });
  let capturedRunnerPayloads = [];
  const h = makeQaHarness({
    tmpDir,
    onQaRunnerPayload(payload, proc) {
      capturedRunnerPayloads.push(payload);
      proc.stdout.emit('data', Buffer.from(JSON.stringify({
        status: 'answered',
        answerMarkdown: 'Grounded [E1].',
        citations: payload.evidence,
        searchedMeetingCount: 1,
        evidenceCount: 1,
      })));
      proc.emit('close', 0);
    },
  });

  const first = await h.handlers.get('ask-history')({}, { question: 'When is launch?' });
  assert.equal(first.status, 'answered');
  assert.equal(first.modelLoaded, true);
  assert.equal(h.spawnedServers.length, 1);
  // Single Python invocation per grounded Chat turn (two-phase retrieval + answer, zero separate retrieval spawn).
  assert.equal(h.spawnedPython.length, 1);
  assert.equal(h.spawnedPython.filter((e) => e.args.includes('history_qa.retrieval')).length, 0);
  assert.deepEqual(h.getModelByIdCalls()[0], ['summary', 'qwen3.5-9b-q4-k-m']);
  assert.equal(h.service.getModelState().modelName, 'Qwen 3.5 9B (Q4_K_M)');

  h.setComputeBusy(true);

  const srv = h.spawnedServers[0];
  assert.ok(srv.args.includes('127.0.0.1'));
  assert.ok(srv.args.includes('--no-webui'));
  assert.ok(srv.args.includes('--no-warmup'));
  assert.equal(srv.args[srv.args.indexOf('--flash-attn') + 1], 'auto');
  assert.equal(srv.args[srv.args.indexOf('--cache-ram') + 1], '1024');
  assert.equal(srv.args.includes('--cache-type-k'), false);
  assert.ok(!srv.args.some((a) => a.includes('LLAMA_API_KEY') || a.length === 64));
  const token = srv.env.LLAMA_API_KEY;
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(srv.env.HF_ENDPOINT, undefined);
  assert.equal(srv.env.HF_HUB_OFFLINE, '1');
  assert.equal(capturedRunnerPayloads[0].executionMode, 'server');
  assert.equal(capturedRunnerPayloads[0].serverUrl, 'http://127.0.0.1:45678');
  assert.equal(capturedRunnerPayloads[0].serverToken, token);

  // Model state pushed to renderer must NEVER contain token or port!
  const modelEvents = h.events.filter((e) => e.channel === 'history-qa-model-state');
  assert.ok(modelEvents.some((e) => e.payload.status === 'loading'));
  assert.ok(modelEvents.some((e) => e.payload.status === 'loaded'));
  for (const evt of modelEvents) {
    assert.equal(JSON.stringify(evt).includes(token), false);
    assert.equal(JSON.stringify(evt).includes('45678'), false);
  }

  // Second question in same thread reuses warm server cleanly & surfaces queued copy when busy.
  const second = await h.handlers.get('ask-history')({}, {
    threadId: first.thread.id,
    question: 'Remind me who spoke?',
  });
  assert.equal(second.status, 'answered');
  assert.equal(h.spawnedServers.length, 1);
  assert.equal(h.spawnedPython.length, 2);
  assert.equal(capturedRunnerPayloads[1].history.length, 2);
  assert.ok(
    h.events.some((e) => e.channel === 'history-qa-progress' && /Queued behind active local AI work/.test(e.payload.message)),
  );

  // Manual unload kills server and transitions cleanly to unloaded.
  const unloadRes = await h.handlers.get('unload-history-qa-model')({});
  assert.equal(unloadRes.unloaded, true);
  assert.equal(h.service.getModelState().status, 'unloaded');
  assert.equal(srv.proc.killedSignal, 'SIGTERM');
});

test('idle timeout and competing GPU work trigger automatic safety unloads', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-auto-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const h = makeQaHarness({ tmpDir, idleTimeoutMs: 60 });
  await h.handlers.get('ask-history')({}, { question: 'Launch date?' });
  assert.equal(h.service.isModelLoaded(), true);

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(h.service.isModelLoaded(), false);
  assert.equal(h.service.getModelState().status, 'unloaded');

  // Re-load, then unload for competing work.
  await h.handlers.get('ask-history')({}, { question: 'Launch date again?' });
  assert.equal(h.service.isModelLoaded(), true);
  await h.service.ensureUnloadedForCompetingWork('competing_compute');
  assert.equal(h.service.isModelLoaded(), false);
  assert.equal(h.service.getModelState().reason, 'competing_compute');
});

test('Linux falls back to llama-cli when llama-server sibling is absent or checksum fails, and eligibility fails closed without CUDA', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-fallback-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let capturedPayload = null;
  const h = makeQaHarness({
    tmpDir,
    createServerSibling: false,
    onQaRunnerPayload(payload, proc) {
      capturedPayload = payload;
      proc.stdout.emit('data', Buffer.from(JSON.stringify({
        status: 'answered',
        answerMarkdown: 'From CLI [E1].',
        citations: payload.evidence,
        searchedMeetingCount: 1,
        evidenceCount: 1,
      })));
      proc.emit('close', 0);
    },
  });

  const res = await h.handlers.get('ask-history')({}, { question: 'Launch?' });
  assert.equal(res.status, 'answered');
  assert.equal(capturedPayload.executionMode, 'cli');
  assert.equal(h.spawnedServers.length, 0);
  assert.equal(h.service.getModelState().status, 'unloaded');

  // Checksum mismatch also forces cli fallback cleanly.
  const mismatchBin = resolveLlamaServerBinary({
    runtimeDir: path.dirname(path.dirname(h.extractDir)),
    runtimeArtifact: { id: 'llama-cpp-b13368-linux-x64-cuda-13.5' },
    platform: 'linux',
    fsModule: fs,
    pathModule: path,
    pinnedLinuxServer: { runtimeId: 'llama-cpp-b13368-linux-x64-cuda-13.5', sha256: '0'.repeat(64), sizeBytes: 1 },
  });
  assert.equal(mismatchBin.mode, 'cli');

  // CUDA 13 installs never consult the managed CUDA 12 tree (Speaker ID's).
  assert.equal(fs.existsSync(path.join(tmpDir, 'ai-addons', 'cuda')), false);
  assert.ok(h.summaryCudaProbes.length >= 1);
  assert.equal(h.managedCudaProbes.length, 0);

  // A GPU/driver without CUDA 13 fails closed before any model process starts (no CPU fallback).
  const tmpBadCuda = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-badcuda-'));
  t.after(() => fs.rmSync(tmpBadCuda, { recursive: true, force: true }));
  const badCudaHarness = makeQaHarness({ tmpDir: tmpBadCuda, cudaReady: false });
  await assert.rejects(() => badCudaHarness.handlers.get('ask-history')({}, { question: 'Launch?' }), /CUDA 13\. NVIDIA driver 535\.0[^]*CPU mode is not supported/);
  assert.equal(badCudaHarness.spawnedServers.length, 0);
  assert.equal(badCudaHarness.answerPayloads.length, 0);
  assert.ok(badCudaHarness.spawnedPython[0].proc.killedSignal);
  assert.equal(badCudaHarness.managedCudaProbes.length, 0);
});

test('Linux legacy CUDA 12 Chat install keeps the managed CUDA 12 gate until Repair', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-legacy-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const h = makeQaHarness({ tmpDir, runtimeCudaMajor: 12 });
  const res = await h.handlers.get('ask-history')({}, { question: 'Launch?' });
  assert.equal(res.status, 'answered');
  assert.equal(h.managedCudaProbes.length, 1);
  assert.equal(h.summaryCudaProbes.length, 0);
  assert.equal(h.mapsChecks.length, 0);
  await h.handlers.get('unload-history-qa-model')({});

  // Remove the managed CUDA 12 runtime dir -> fail closed on Linux eligibility, pointing at Repair.
  fs.rmSync(path.join(tmpDir, 'ai-addons', 'cuda'), { recursive: true, force: true });
  const elig = await h.handlers.get('get-history-qa-eligibility')({});
  assert.equal(elig.eligible, false);
  assert.match(elig.reason, /older CUDA 12 runtime[^]*Repair/);
  await assert.rejects(() => h.handlers.get('ask-history')({}, { question: 'Hi' }), /CUDA/);

  // Even when the dir exists, a not-ready managed CUDA 12 result fails closed.
  const tmpBadCuda = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-legacy-bad-'));
  t.after(() => fs.rmSync(tmpBadCuda, { recursive: true, force: true }));
  const badCudaHarness = makeQaHarness({ tmpDir: tmpBadCuda, cudaReady: false, runtimeCudaMajor: 12 });
  await assert.rejects(() => badCudaHarness.handlers.get('ask-history')({}, { question: 'Launch?' }), /CUDA 12 runtime/);
  assert.equal(badCudaHarness.spawnedServers.length, 0);
});

test('Linux llama-server that maps CUDA libraries from a second source or the wrong major is stopped before Chat uses it', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-maps-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { verifyLinuxLlamaCudaMaps } = require('../../src/main-process/linux-summary-cuda');
  const root = '/home/user/.config/AvaNevis/ai-addons/runtimes/llama-cpp/llama-cpp-b13368-linux-x64-cuda-13.5/extract';
  let mapsText = '';
  const h = makeQaHarness({
    tmpDir,
    // /proc maps are POSIX; use a fixed POSIX root so this also runs on Windows CI.
    verifyLlamaCudaMaps: (args) => verifyLinuxLlamaCudaMaps({
      ...args,
      allowedRoot: root,
      readFileFn: (target) => {
        assert.equal(target, `/proc/${args.pid}/maps`);
        return mapsText;
      },
      realpathFn: (p) => p,
    }),
  });
  mapsText = [
    `7f0000000000-7f0000001000 r-xp 00000000 00:00 1 ${root}/libcudart.so.13.2.75`,
    `7f0000002000-7f0000003000 r-xp 00000000 00:00 2 ${root}/libcublas.so.13.4.0.1`,
    '7f0000004000-7f0000005000 r-xp 00000000 00:00 3 /usr/lib/libcuda.so.620.85.02',
    `7f0000006000-7f0000007000 r-xp 00000000 00:00 4 ${root}/libggml-cuda.so`,
  ].join('\n');
  const ok = await h.handlers.get('ask-history')({}, { question: 'Launch?' });
  assert.equal(ok.status, 'answered');
  assert.equal(h.mapsChecks.length, 1);
  assert.equal(h.mapsChecks[0].allowedRoot, h.extractDir);
  assert.equal(h.mapsChecks[0].expectedMajor, 13);
  assert.equal(h.mapsChecks[0].pid, h.spawnedServers[0].proc.pid);
  await h.handlers.get('unload-history-qa-model')({});

  // The managed CUDA 12 tree leaking in (second source, wrong major) is fatal.
  mapsText += '\n7f0000008000-7f0000009000 r-xp 00000000 00:00 5 /home/user/.config/AvaNevis/ai-addons/cuda/python/nvidia/cublas/lib/libcublas.so.12';
  await assert.rejects(() => h.handlers.get('ask-history')({}, { question: 'Launch?' }), /CUDA libraries from more than one source|outside|libcublas\.so\.12/);
  const second = h.spawnedServers[1];
  assert.ok(second, 'a second llama-server was spawned');
  assert.ok(second.proc.killedSignal, 'the offending llama-server was stopped');
  assert.equal(h.service.getModelState().status, 'unloaded');
});

test('cancel-history-qa aborts in-flight generation and forceKillOnShutdown cleans resident server', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-cancel-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let signalGenerationStarted;
  const generationStarted = new Promise((resolve) => { signalGenerationStarted = resolve; });
  const h = makeQaHarness({
    tmpDir,
    onQaRunnerPayload(_payload, _proc) {
      // Hold open until cancel-history-qa terminates it!
      signalGenerationStarted();
    },
  });

  const pending = h.handlers.get('ask-history')({}, { question: 'Slow answer' });
  await generationStarted;
  const cancelRes = await h.handlers.get('cancel-history-qa')({});
  assert.equal(cancelRes.canceled, true);

  await assert.rejects(() => pending, (err) => err && err.code === HISTORY_QA_CANCEL_CODE);

  // Resident server stayed loaded until forceKillOnShutdown runs.
  assert.equal(h.spawnedServers.length, 1);
  h.service.forceKillOnShutdown();
  assert.equal(h.spawnedServers[0].proc.killedSignal, 'SIGKILL');
});


test('admission reserves synchronously and cancellation interrupts pending eligibility', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-admission-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const harness = makeQaHarness({ tmpDir, checkStatus: () => new Promise(() => {}) });
  const first = harness.service.askHistory({ question: 'first' });
  await assert.rejects(harness.service.askHistory({ question: 'second' }), /already being generated/);
  assert.equal(harness.service.cancelActiveQuestion().canceled, true);
  await assert.rejects(first, (error) => error.code === HISTORY_QA_CANCEL_CODE);
  assert.equal(harness.spawnedPython.length, 0);
});

test('canceled queued question never starts model work', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-queue-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let release;
  let queued;
  const waiting = new Promise((resolve) => { queued = resolve; });
  const harness = makeQaHarness({ tmpDir, queueAction: (action) => new Promise((resolve, reject) => {
    release = () => Promise.resolve().then(action).then(resolve, reject);
    queued();
  }) });
  const pending = harness.service.askHistory({ question: 'when?' });
  await waiting;
  harness.service.cancelActiveQuestion();
  release();
  await assert.rejects(pending, (error) => error.code === HISTORY_QA_CANCEL_CODE);
  assert.equal(harness.spawnedServers.length, 0);
  assert.equal(harness.answerPayloads.length, 0);
  assert.ok(harness.spawnedPython[0].proc.killedSignal);
});

test('a question keeps its lines for the model and the chat, and the search reads one line', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-lines-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const harness = makeQaHarness({ tmpDir });
  const question = 'When is launch?\n  first();\n\n  second();';
  const { thread } = await harness.service.askHistory({ question: `  ${question.replaceAll('\n', '\r\n')}\n` });
  await harness.service.askHistory({ question: 'And then?', threadId: thread.id });
  const oneLine = 'When is launch? first(); second();';
  assert.equal(harness.answerPayloads[0].question, question);
  assert.equal(thread.messages[0].content, question);
  assert.equal(harness.retrievalPayloads[0].question, oneLine);
  assert.equal(harness.retrievalPayloads[1].threadContext.lastQuestion, oneLine);
});

test('a long question is not cut in the middle of an emoji', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-long-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const harness = makeQaHarness({ tmpDir });
  await harness.service.askHistory({ question: `${'a'.repeat(1999)}\u{1f600} more` });
  const asked = harness.answerPayloads.map((payload) => payload.question);
  assert.ok(asked.length > 0 && asked.every((question) => question.isWellFormed() && question.length <= 2000), asked.join());
});

test('idle unload waits until an active warm question finishes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-warm-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let count = 0;
  let finish;
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const harness = makeQaHarness({ tmpDir, idleTimeoutMs: 30, onQaRunnerPayload(_payload, proc) {
    count += 1;
    const respond = () => {
      proc.stdout.emit('data', JSON.stringify({ status: 'answered', answerMarkdown: 'answer', citations: [], evidenceCount: 1 }));
      proc.emit('close', 0);
    };
    if (count === 1) respond();
    else { finish = respond; signalStarted(); }
  } });
  await harness.service.askHistory({ question: 'first' });
  const pending = harness.service.askHistory({ question: 'second' });
  await started;
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(harness.spawnedServers[0].proc.killedSignal, undefined);
  finish();
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.ok(harness.spawnedServers[0].proc.killedSignal);
});

test('switching models unloads prior resident server with model_changed without self-canceling the new turn', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-model-switch-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const modelPathA = path.join(tmpDir, 'model-a.gguf');
  const modelPathB = path.join(tmpDir, 'model-b.gguf');
  fs.writeFileSync(modelPathA, 'gguf-a');
  fs.writeFileSync(modelPathB, 'gguf-b');

  let activeModelId = 'qwen3.5-9b-q4-k-m';
  let activeModelPath = modelPathA;
  const h = makeQaHarness({
    tmpDir,
    getSummaryArtifactPath: () => activeModelPath,
    checkStatus: async () => ({
      features: {
        summary: {
          status: 'ready',
          setupComplete: true,
          modelId: activeModelId,
          cache: { valid: true },
          runtimeCache: { valid: true },
        },
      },
    }),
  });

  const first = await h.service.askHistory({ question: 'First model question?' });
  assert.equal(first.status, 'answered');
  assert.equal(h.spawnedServers.length, 1);

  activeModelId = 'qwen3.5-4b-q4-k-m';
  activeModelPath = modelPathB;
  const second = await h.service.askHistory({ question: 'Second model question?' });
  assert.equal(second.status, 'answered');
  assert.equal(h.spawnedServers.length, 2);
  assert.equal(h.spawnedServers[0].proc.killedSignal, 'SIGTERM');

  const modelStates = h.events
    .filter((e) => e.channel === 'history-qa-model-state')
    .map((e) => ({ status: e.payload.status, reason: e.payload.reason }));
  assert.ok(modelStates.some((s) => s.status === 'unloading' && s.reason === 'model_changed'));
  assert.ok(modelStates.some((s) => s.status === 'unloaded' && s.reason === 'model_changed'));
});


test('ask-history forwards draftMarkdown streaming progress, threadContext, shifted citations history, and failure metadata', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-v31-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const runnerPayloads = [];
  let turn = 0;
  const h = makeQaHarness({
    tmpDir,
    onQaRunnerPayload(payload, proc) {
      runnerPayloads.push(payload);
      turn += 1;
      if (turn === 1) {
        proc.stderr.emit('data', Buffer.from(`${JSON.stringify({
          type: 'progress',
          feature: 'history-qa',
          phase: 'streaming',
          percent: 65,
          message: 'Writing answer locally…',
          draftMarkdown: 'Draft citing hf_secret_token and Beta',
        })}\n`));
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'answered',
          answerMarkdown: 'Beta launches December 4 [E1].',
          citations: payload.evidence,
          retrievalMode: 'targeted',
          detectedDateFilter: '2026-11-18',
          searchedMeetingCount: 2,
          evidenceCount: 1,
        })));
        proc.emit('close', 0);
        return;
      }
      proc.stdout.emit('data', Buffer.from(JSON.stringify({
        status: 'verification_failed',
        failureReason: 'missing_citations',
        answerMarkdown: 'Unverified output',
        citations: [],
        inspectedSources: payload.evidence,
        retrievalMode: 'overview',
        searchedMeetingCount: 2,
        evidenceCount: 1,
      })));
      proc.emit('close', 0);
    },
  });

  const first = await h.handlers.get('ask-history')({}, { question: 'When does beta launch?' });
  assert.equal(first.status, 'answered');
  assert.equal(first.retrievalMode, 'targeted');
  assert.equal(first.detectedDateFilter, '2026-11-18');
  assert.equal(runnerPayloads[0].stream, true);

  const streamEvt = h.events.find((e) => e.channel === 'history-qa-progress' && e.payload.phase === 'streaming');
  assert.ok(streamEvt);
  assert.equal(streamEvt.payload.draftMarkdown, 'Draft citing [redacted-token] and Beta');

  // Switch evidence to m2 in "All recordings" scope and ask a follow-up.
  h.setRetrievalEvidence([
    {
      evidenceId: 'E1',
      meetingId: 'm2',
      meetingTitle: 'Vendor Sync',
      meetingDate: '2026-11-19T10:00:00',
      startSec: 12,
      endSec: 25,
      speaker: 'Bob',
      tag: 'call',
      kind: 'transcript',
      excerpt: 'Vendor contract signed.',
      text: 'Vendor contract signed.',
      sourceTranscriptHash: 'sha256:456',
    },
  ], 2);

  const second = await h.handlers.get('ask-history')({}, {
    threadId: first.thread.id,
    question: 'What else did he say about that?',
  });
  assert.equal(second.status, 'verification_failed');
  assert.equal(second.failureReason, 'missing_citations');
  assert.equal(second.assistantMessage.inspectedSources.length, 1);
  assert.equal(second.assistantMessage.inspectedSources[0].meetingId, 'm2');

  // Conversation history retained across shifted cited meeting IDs in All scope!
  assert.equal(runnerPayloads[1].history.length, 2);

  // threadContext was forwarded to retrieval preflight on the follow-up turn.
  const secondRetrievalPayload = h.retrievalPayloads[1];
  assert.deepEqual(secondRetrievalPayload.threadContext, {
    lastCitedMeetingIds: ['m1'],
    lastQuestion: 'When does beta launch?',
  });

  // Turn 3 after Turn 2 verification_failed still captures lastQuestion from Turn 1 (preceding most recent answered turn).
  await h.handlers.get('ask-history')({}, {
    threadId: first.thread.id,
    question: 'Clarify the timeline?',
  });
  const thirdRetrievalPayload = h.retrievalPayloads[2];
  assert.deepEqual(thirdRetrievalPayload.threadContext, {
    lastCitedMeetingIds: ['m1'],
    lastQuestion: 'When does beta launch?',
  });
});

test('late stderr progress events are suppressed after cancel and threadContext falls back when no answered turn exists', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-late-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const secondRunner = Promise.withResolvers();
  let turn = 0;
  const h = makeQaHarness({
    tmpDir,
    onQaRunnerPayload(payload, proc) {
      turn += 1;
      if (turn === 1) {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'verification_failed',
          failureReason: 'missing_citations',
          answerMarkdown: 'Unverified output',
          citations: [],
          inspectedSources: payload.evidence,
          searchedMeetingCount: 1,
          evidenceCount: 1,
        })));
        proc.emit('close', 0);
        return;
      }
      secondRunner.resolve(proc);
    },
  });

  // Turn 1 fails verification (no answered turns in thread yet).
  const first = await h.handlers.get('ask-history')({}, { question: 'Initial failed question?' });
  assert.equal(first.status, 'verification_failed');

  // Turn 2 should fall back to Turn 1's user question because no answered turn exists yet.
  const pending = h.handlers.get('ask-history')({}, {
    threadId: first.thread.id,
    question: 'Retry question?',
  });
  const heldProc = await secondRunner.promise;
  const secondRetrievalPayload = h.retrievalPayloads[1];
  assert.deepEqual(secondRetrievalPayload.threadContext, {
    lastCitedMeetingIds: [],
    lastQuestion: 'Initial failed question?',
  });

  // Cancel Turn 2 and emit a late stderr progress line before process closes.
  const eventsBeforeCancel = h.events.length;
  await h.handlers.get('cancel-history-qa')({});
  heldProc.stderr.emit('data', Buffer.from(`${JSON.stringify({
    type: 'progress',
    feature: 'history-qa',
    phase: 'streaming',
    percent: 90,
    message: 'Late chunk after cancel',
    draftMarkdown: 'Should never be emitted',
  })}\n`));
  await assert.rejects(() => pending, (err) => err && err.code === HISTORY_QA_CANCEL_CODE);

  const lateProgress = h.events
    .slice(eventsBeforeCancel)
    .filter((e) => e.channel === 'history-qa-progress' && e.payload.message === 'Late chunk after cancel');
  assert.equal(lateProgress.length, 0);
});

test('scope changes exclude whole mixed-citation turns from history and retrieval context', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-scoped-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const payloads = [];
  const h = makeQaHarness({ tmpDir, onQaRunnerPayload(payload, proc) {
    payloads.push(payload);
    proc.stdout.emit('data', JSON.stringify({ status: 'answered', answerMarkdown: 'Answer [E1]', citations: payload.evidence }));
    proc.emit('close', 0);
  } });
  const citation = (id, tag, date) => ({ evidenceId: id, meetingId: id, tag, meetingDate: date, text: 'text', excerpt: 'text' });
  h.setRetrievalEvidence([citation('m1', 'call', '2026-11-18'), citation('m2', 'lecture', '2026-10-01')]);
  const first = await h.handlers.get('ask-history')({}, { question: 'First?' });
  h.setRetrievalEvidence([citation('m1', 'call', '2026-11-18')]);
  await h.handlers.get('ask-history')({}, { threadId: first.thread.id, question: 'Follow up?', scope: { type: 'all', tags: ['call'], dateFrom: '2026-11-01', dateTo: '2026-11-30' } });
  assert.deepEqual(payloads[1].history, []);
  assert.equal(h.retrievalPayloads[1].threadContext, undefined);
});

test('live memory is checked after server exit, and exact reuse does not reallocate', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-live-fit-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let id = 'qwen3.5-9b-q4-k-m';
  let memoryChecks = 0;
  let gates = 0;
  const h = makeQaHarness({
    tmpDir,
    getSummaryArtifactPath: () => path.join(tmpDir, `${id}.gguf`),
    ensureSummaryProcessExited: async () => { gates += 1; },
    getSummaryDeviceMemory: async () => { memoryChecks += 1; return { availableBytes: 100 }; },
    checkStatus: async () => ({ features: { summary: {
      status: 'ready', setupComplete: true, modelId: id,
      cache: { valid: true }, runtimeCache: { valid: true }, fit: { blocked: false },
    } } }),
  });
  await h.service.askHistory({ question: 'First?' });
  await h.service.askHistory({ question: 'Reuse?' });
  assert.equal(memoryChecks, 1);
  id = 'qwen3.5-4b-q4-k-m';
  await h.service.askHistory({ question: 'Switch?' });
  assert.equal(memoryChecks, 2);
  assert.ok(h.spawnedServers[0].proc.killedSignal);
  assert.ok(gates >= 3);
  await h.service.unloadModel('manual');
  assert.ok(gates >= 4);
});

test('failed process exit or blocked live fit prevents a new model load', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-live-block-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let failGate = true;
  const h = makeQaHarness({
    tmpDir,
    ensureSummaryProcessExited: async () => { if (failGate) throw new Error('Process exit unconfirmed'); },
    getSummaryDeviceMemory: async () => ({ availableBytes: 1 }),
    checkStatus: async (opts) => ({ features: { summary: {
      status: 'ready', setupComplete: true, modelId: 'qwen3.5-9b-q4-k-m',
      cache: { valid: true }, runtimeCache: { valid: true },
      fit: { blocked: Boolean(opts.deviceMemory), reason: 'Not enough memory' },
    } } }),
  });
  await assert.rejects(h.service.askHistory({ question: 'First?' }), /Process exit unconfirmed/);
  failGate = false;
  await assert.rejects(h.service.askHistory({ question: 'Second?' }), /Not enough memory/);
  assert.equal(h.spawnedServers.length, 0);
});

test('CLI fallback waits for model exit and Free memory retries an orphan without stopping an active summary', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-cli-slot-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let exitWaits = 0;
  const h = makeQaHarness({
    tmpDir,
    createServerSibling: false,
    ensureSummaryProcessExited: async () => { exitWaits += 1; },
    onQaRunnerPayload(_payload, proc) {
      proc.stdout.emit('data', JSON.stringify({ status: 'answered', answerMarkdown: 'CLI answer [E1]', citations: [{ evidenceId: 'E1', meetingId: 'm1' }] }));
      proc.emit('close', 0);
    },
  });
  await h.service.askHistory({ question: 'CLI?' });
  assert.ok(exitWaits >= 2);

  let raced = false;
  let activeSummary = true;
  let terminations = 0;
  let orphan = createFakeProcess();
  const { createHistoryQaService } = require('../../src/main/history-qa-service');
  const { createChatThreadStore } = require('../../src/main/chat-thread-store');
  const guarded = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    pythonConfig: { backendPath: tmpDir },
    spawnTrackedPython: () => assert.fail('unused'),
    getBackendModuleArgs: (m, a) => ['-m', m, ...a],
    collectPythonProcessOutput: () => ({}),
    enqueueAiComputeAction: (fn) => fn(),
    getAiAddonRuntimeOptions: () => ({}),
    ensureSummaryProcessExited: async () => {
      raced = true;
      if (terminations === 1) throw new Error('exit unconfirmed');
      orphan = null;
    },
    getOutstandingSummaryProcess: () => orphan,
    hasActiveSummaryGeneration: () => activeSummary,
    terminateProcessBestEffort: async (proc) => { assert.equal(proc, orphan); terminations += 1; },
    historySearchService: { getGeneration: () => 1, ensureSynced: async () => {}, enqueueOperation: (fn) => fn(), getIndexPath: () => path.join(tmpDir, 'idx.sqlite') },
    chatThreadStore: createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs }),
  });
  const res = await guarded.unloadModel('competing_gpu_work');
  assert.equal(res.alreadyUnloaded, true);
  assert.equal(raced, false);
  assert.equal(guarded.getModelState().status, 'unloaded');

  activeSummary = false;
  await assert.rejects(guarded.unloadModel(), /exit unconfirmed/);
  assert.equal(terminations, 1);
  assert.equal(guarded.getModelState().status, 'release_error');
  assert.equal(guarded.getModelState().modelId, null);

  assert.deepEqual(await guarded.unloadModel(), { unloaded: true, alreadyUnloaded: false });
  assert.equal(terminations, 2);
  assert.equal(orphan, null);
  assert.equal(guarded.getModelState().status, 'unloaded');
});

test('get-history-qa-eligibility accepts modelId and falls back to usable library models; askHistory creates thread atomically', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-elig-fallback-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const modelPath = path.join(tmpDir, 'gemma.gguf');
  fs.writeFileSync(modelPath, 'gguf');
  const h = makeQaHarness({
    tmpDir,
    getSummaryArtifactPath: () => modelPath,
    checkStatus: async (opts) => {
      if (opts.summaryModelId === 'gemma-4-e4b') {
        return {
          features: { summary: { status: 'ready', setupComplete: true, modelId: 'gemma-4-e4b', cache: { valid: true }, runtimeCache: { valid: true } } },
          summaryLibrary: { defaultModelId: 'qwen3.5-9b-q4-k-m', models: [{ modelId: 'gemma-4-e4b', installed: true, setupComplete: true, status: 'ready', fit: { blocked: false } }] },
        };
      }
      return {
        features: { summary: { status: 'error', setupComplete: false, modelId: 'qwen3.5-9b-q4-k-m', cache: { valid: false }, runtimeCache: { valid: true } } },
        summaryLibrary: {
          defaultModelId: 'qwen3.5-9b-q4-k-m',
          models: [
            { modelId: 'qwen3.5-9b-q4-k-m', installed: false, setupComplete: false, status: 'error' },
            { modelId: 'gemma-4-e4b', installed: true, setupComplete: true, status: 'ready', fit: { blocked: false } },
          ],
        },
      };
    },
  });
  const fallbackElig = await h.handlers.get('get-history-qa-eligibility')({}, {});
  assert.equal(fallbackElig.eligible, true);
  assert.equal(fallbackElig.modelId, 'gemma-4-e4b');

  const explicitElig = await h.handlers.get('get-history-qa-eligibility')({}, { modelId: 'gemma-4-e4b' });
  assert.equal(explicitElig.eligible, true);
  assert.equal(explicitElig.modelId, 'gemma-4-e4b');

  // Failed default askHistory must not create an orphan empty thread.
  await assert.rejects(() => h.handlers.get('ask-history')({}, { question: 'Fail default?' }));
  const threadsAfterFail = await h.handlers.get('list-chat-threads')({});
  assert.equal(threadsAfterFail.threads.length, 0);

  const ok = await h.handlers.get('ask-history')({}, { question: 'Use override?', threadModelId: 'gemma-4-e4b', modelId: 'gemma-4-e4b' });
  assert.equal(ok.thread.modelId, 'gemma-4-e4b');
});

test('ai-addon-ipc checks live VRAM, pre-validates removal, awaits process exit on smoke, and returns status on validate cancel', async (t) => {
  const { EventEmitter } = require('node:events');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-addon-ipc-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { createAiAddonIpc, AI_ADDON_CANCEL_CODE } = require('../../src/main/ai-addon-ipc');
  const { saveAiAddonManifest } = require('../../src/ai-addon/manifest-store');
  const { getKnownSummaryModelById } = require('../../src/ai-addon-state');
  saveAiAddonManifest({
    userDataDir: tmpDir,
    manifest: {
      features: { summary: { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' } },
      summaryLibrary: {
        defaultModelId: 'qwen3.5-9b-q4-k-m',
        models: {
          'qwen3.5-9b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' },
          'qwen3.5-4b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-4b-q4-k-m' },
          'gemma-4-e4b': { status: 'ready', modelId: 'gemma-4-e4b' },
        },
      },
    },
  });
  const memoryCalls = [];
  let exclusiveRemovalCalls = 0;
  let exitWaits = 0;
  let pauseValidationMemory = null;
  let notifyValidationMemoryStarted = null;
  const handlers = new Map();
  const svc = createAiAddonIpc({
    app: { getPath: () => tmpDir },
    path,
    fs,
    pythonConfig: { pythonExe: 'python', backendPath: tmpDir },
    spawnTrackedPython: () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      process.nextTick(() => {
        proc.stdout.emit('data', JSON.stringify({ ok: true }));
        proc.emit('close', 0);
      });
      return proc;
    },
    ensureSummaryProcessExited: async () => { exitWaits += 1; },
    appendSpawnLogBuffer: (a, b) => a + b.toString(),
    sendToRenderer: () => {},
    getSafeStorage: () => ({}),
    assertTrustedRendererSender: () => {},
    buildCudaRuntimeEnv: () => ({}),
    resolveCudaStatusForTranscription: async () => ({
      statusCode: 'ready',
      installed: true,
      deviceAvailable: true,
      runtimeLoadable: true,
      missingLibraries: [],
      matchedProfile: 'cuda12',
    }),
    resolveSummaryCudaStatus: async () => ({
      statusCode: 'ready',
      installed: true,
      deviceAvailable: true,
      runtimeLoadable: true,
      missingLibraries: [],
      matchedProfile: 'cuda13',
    }),
    createAbortableComputeAction: ({ action }) => action(),
    terminateProcessBestEffort: () => {},
    buildManagedDiarizationValidationArgs: () => [],
    buildSummaryArgs: () => ['-m', 'summaries.summary_runner', '--validate-runtime'],
    summarizeDiarizationError: (s) => s,
    summarizeSummaryValidationError: (s) => s,
    getSummaryDeviceMemory: async (opts = {}) => {
      memoryCalls.push(opts);
      if (pauseValidationMemory) {
        notifyValidationMemoryStarted?.();
        await pauseValidationMemory;
      }
      return { totalBytes: 32 * 1024 ** 3, availableBytes: 24 * 1024 ** 3 };
    },
    enqueueGpuExclusiveRemovalAction: (fn) => { exclusiveRemovalCalls += 1; return fn(); },
    checkAiAddonSetupStatus: async (opts = {}) => ({
      summaryLibrary: { defaultModelId: 'qwen3.5-9b-q4-k-m', models: [] },
      features: { summary: { status: 'notConfigured', modelId: opts.summaryModelId || 'qwen3.5-9b-q4-k-m', setupComplete: false } },
    }),
  });
  svc.registerIpc({ handle: (ch, fn) => handlers.set(ch, fn) });

  // remove-summary-model rejects before acquiring GPU exclusive removal queue when replacementModelId is missing.
  await assert.rejects(() => handlers.get('remove-summary-model')({}, { modelId: 'qwen3.5-9b-q4-k-m' }), /replacement default/);
  assert.equal(exclusiveRemovalCalls, 0);

  // set-default-summary-model calls getSummaryDeviceMemory({ live: true }).
  await assert.rejects(() => handlers.get('set-default-summary-model')({}, { modelId: getKnownSummaryModelById('qwen3.5-4b-q4-k-m').id }));
  assert.equal(memoryCalls.at(-1)?.live, true);

  // validateSummaryRuntimeSmoke awaits ensureSummaryProcessExited().
  const smokeRuntimeDir = path.join(tmpDir, 'smoke-runtime');
  fs.mkdirSync(path.join(smokeRuntimeDir, 'extract'), { recursive: true });
  fs.writeFileSync(path.join(smokeRuntimeDir, 'extract', 'llama-cli'), 'fixture');
  for (const library of ['cublas', 'cudnn']) {
    fs.mkdirSync(path.join(tmpDir, 'ai-addons', 'cuda', 'python', 'nvidia', library, 'lib'), { recursive: true });
  }
  await svc.validateSummaryRuntimeSmoke({
    modelId: 'qwen3.5-9b-q4-k-m',
    runtimeArtifact: { executableName: 'llama-cli' },
    runtimeDir: smokeRuntimeDir,
    cudaStatus: { statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda12' },
    summaryCudaStatus: { statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda13' },
  });
  assert.equal(exitWaits, 1);

  // validate-summary-model cancel returns status snapshot (not { canceled: true }) and uses live memory.
  let releaseMemory;
  pauseValidationMemory = new Promise((resolve) => { releaseMemory = resolve; });
  const memoryStarted = new Promise((resolve) => { notifyValidationMemoryStarted = resolve; });
  const pendingValidate = handlers.get('validate-summary-model')({}, { modelId: 'qwen3.5-9b-q4-k-m' });
  await memoryStarted;
  await handlers.get('cancel-summary-model-setup')({});
  pauseValidationMemory = null;
  releaseMemory();
  const canceledStatus = await pendingValidate;
  assert.ok(canceledStatus.summaryLibrary);
  assert.equal(canceledStatus.canceled, undefined);
  assert.ok(memoryCalls.some((c) => c.live === true));
});

test('general chat (scope.type = none) bypasses FTS5/zero-hit gate, enforces CUDA gate, passes contextTokens, and isolates history across mode switches', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-general-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const runnerPayloads = [];
  let turn = 0;
  const h = makeQaHarness({
    tmpDir,
    onQaRunnerPayload(payload, proc) {
      runnerPayloads.push(payload);
      turn += 1;
      if (payload.chatMode === 'general') {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'answered',
          chatMode: 'general',
          answerMarkdown: `General answer ${turn}.`,
          citations: [{ evidenceId: 'E1', meetingId: 'should-be-dropped' }],
          searchedMeetingCount: 99,
          evidenceCount: 99,
        })));
      } else {
        // Cross the production verifier boundary before persisting the turn and testing its follow-up.
        const root = path.resolve(__dirname, '../..');
        const venv = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
        const python = fs.existsSync(venv) ? venv : (process.platform === 'win32' ? 'python' : 'python3');
        const modelReply = {
          answerMarkdown: `Grounded answer ${turn} [E1].`,
          insufficientEvidence: false,
          citations: [{ evidenceId: 'E1', passageKey: 'invented:7', startSec: 999 }],
        };
        const verified = JSON.parse(execFileSync(python, ['-c', [
          'import json, sys',
          'from history_qa.citation_verifier import verify_grounded_response',
          'reply, evidence = json.load(sys.stdin)',
          'print(json.dumps(verify_grounded_response(json.dumps(reply), evidence)))',
        ].join('\n')], { cwd: path.join(root, 'backend'), input: JSON.stringify([modelReply, payload.evidence]), encoding: 'utf8' }));
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          ...verified,
          chatMode: 'grounded',
          retrievalMode: 'direct_full',
          searchedMeetingCount: 1,
          evidenceCount: payload.evidence.length,
        })));
      }
      proc.emit('close', 0);
    },
  });

  // 1. General chat with 0 indexed recordings / 0 evidence bypasses FTS5 sync and retrieval completely.
  h.setRetrievalEvidence([], 0);
  const gen1 = await h.handlers.get('ask-history')({}, {
    question: 'Explain closures in JavaScript',
    scope: { type: 'none' },
  });
  assert.equal(gen1.status, 'answered');
  assert.equal(gen1.chatMode, 'general');
  assert.equal(gen1.searchedMeetingCount, 0);
  assert.equal(gen1.evidenceCount, 0);
  assert.deepEqual(gen1.assistantMessage.citations, []);
  assert.equal(gen1.assistantMessage.chatMode, 'general');
  assert.equal(h.getSyncCalls(), 0);
  assert.equal(h.retrievalPayloads.length, 0);
  assert.equal(h.spawnedPython.filter((e) => e.args.includes('history_qa.retrieval')).length, 0);
  assert.equal(runnerPayloads[0].chatMode, 'general');
  assert.equal(runnerPayloads[0].contextTokens, 32768);
  assert.deepEqual(runnerPayloads[0].evidence, []);
  assert.deepEqual(runnerPayloads[0].history, []);
  assert.equal(
    h.events.some((e) => e.channel === 'history-qa-progress' && e.payload.phase === 'retrieving'),
    false,
  );

  // 2. Follow-up in general mode carries prior general turn cleanly.
  const gen2 = await h.handlers.get('ask-history')({}, {
    threadId: gen1.thread.id,
    question: 'Give a short example',
  });
  assert.equal(gen2.chatMode, 'general');
  assert.equal(h.getSyncCalls(), 0);
  assert.equal(runnerPayloads[1].chatMode, 'general');
  assert.equal(runnerPayloads[1].history.length, 2);
  assert.equal(runnerPayloads[1].history[0].content, 'Explain closures in JavaScript');

  // 3. Switching thread to grounded mode isolates prior general turns from history and retrieval context.
  h.setRetrievalEvidence([
    {
      evidenceId: 'E1',
      meetingId: 'm1',
      meetingTitle: 'Launch Sync',
      meetingDate: '2026-11-18T10:00:00',
      startSec: 65,
      endSec: 80,
      speaker: 'Alice',
      passageKey: 'm1:3',
      kind: 'transcript',
      excerpt: 'Beta launches December 4.',
      text: 'Beta launches December 4.',
      sourceTranscriptHash: 'sha256:123',
    },
  ], 1);
  const gr1 = await h.handlers.get('ask-history')({}, {
    threadId: gen1.thread.id,
    question: 'When does beta launch?',
    scope: { type: 'all' },
  });
  assert.equal(gr1.chatMode, 'grounded');
  assert.equal(gr1.assistantMessage.chatMode, 'grounded');
  assert.equal(gr1.assistantMessage.retrievalMode, 'direct_full');
  assert.equal(gr1.assistantMessage.citations[0].startSec, 65);
  assert.equal(h.getSyncCalls(), 1);
  assert.equal(runnerPayloads[2].chatMode, 'grounded');
  assert.deepEqual(runnerPayloads[2].history, []);
  const firstGroundedRetrieval = h.retrievalPayloads[0];
  assert.equal(firstGroundedRetrieval.contextTokens, 32768);
  assert.equal(firstGroundedRetrieval.threadContext, undefined);
  assert.equal(firstGroundedRetrieval.priorTurnContext, undefined);

  // 4. Second grounded turn passes priorTurnContext (passageKey, speaker, summary) and grounded history.
  const gr2 = await h.handlers.get('ask-history')({}, {
    threadId: gen1.thread.id,
    question: 'What else did she say?',
  });
  assert.equal(gr2.chatMode, 'grounded');
  assert.equal(runnerPayloads[3].history.length, 2);
  const secondGroundedRetrieval = h.retrievalPayloads[1];
  assert.deepEqual(secondGroundedRetrieval.priorTurnContext, {
    lastQuestion: 'When does beta launch?',
    lastCitedMeetingIds: ['m1'],
    lastCitedPassageKeys: ['m1:3'],
    speakers: ['Alice'],
    lastAssistantSummary: 'Grounded answer 3.',
  });

  // 5. Switching back to scope.type = none clears grounded history from the prompt and skips retrieval again.
  const gen3 = await h.handlers.get('ask-history')({}, {
    threadId: gen1.thread.id,
    question: 'Write a haiku about snow',
    scope: { type: 'none' },
  });
  assert.equal(gen3.chatMode, 'general');
  assert.equal(h.getSyncCalls(), 2);
  assert.equal(h.retrievalPayloads.length, 2);
  assert.equal(runnerPayloads[4].chatMode, 'general');
  assert.deepEqual(runnerPayloads[4].history, []);

  // 6. General chat still fails closed on Linux without a CUDA 13 capable GPU and driver.
  const tmpNoCuda = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-gen-nocuda-'));
  t.after(() => fs.rmSync(tmpNoCuda, { recursive: true, force: true }));
  const badCuda = makeQaHarness({ tmpDir: tmpNoCuda, cudaReady: false });
  await assert.rejects(
    () => badCuda.handlers.get('ask-history')({}, { question: 'Hello', scope: { type: 'none' } }),
    /CUDA 13[^]*CPU mode is not supported/,
  );
  assert.equal(badCuda.spawnedServers.length, 0);
});

test('ensureServerRunning passes valid reasoningEffort before reasoningBudget and retrieval preflight receives grounded history', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-effort-hist-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const runnerPayloads = [];
  const h = makeQaHarness({
    tmpDir,
    getSummaryArtifactForPlatform: () => ({
      id: 'qwen-artifact',
      fileName: 'Qwen3.5-9B-Q4_K_M.gguf',
      inference: {
        contextTokens: 32768,
        family: 'qwen',
        promptFormat: 'chatml',
        disableThinking: false,
        reasoningEffort: 'low',
        reasoningBudget: 256,
        lazyMode: 'auto',
      },
    }),
    onQaRunnerPayload(payload, proc) {
      runnerPayloads.push(payload);
      proc.stdout.emit('data', Buffer.from(JSON.stringify({
        status: 'answered',
        chatMode: 'grounded',
        retrievalMode: 'direct_full',
        answerMarkdown: `Answer ${runnerPayloads.length} [E1].`,
        citations: payload.evidence,
        searchedMeetingCount: 1,
        evidenceCount: payload.evidence.length,
      })));
      proc.emit('close', 0);
    },
  });

  const turn1 = await h.handlers.get('ask-history')({}, { question: 'When does beta launch?' });
  assert.equal(turn1.status, 'answered');
  const serverArgs = h.spawnedServers[0].args;
  const effortIdx = serverArgs.indexOf('--reasoning-effort');
  const budgetIdx = serverArgs.indexOf('--reasoning-budget');
  assert.notEqual(effortIdx, -1);
  assert.equal(serverArgs[effortIdx + 1], 'low');
  assert.ok(effortIdx < budgetIdx);
  assert.equal(serverArgs[budgetIdx + 1], '256');
  const lazyIdx = serverArgs.indexOf('--lazy-mode');
  assert.notEqual(lazyIdx, -1);
  assert.equal(serverArgs[lazyIdx + 1], 'auto');

  const firstRetrievalPayload = h.retrievalPayloads[0];
  assert.equal(firstRetrievalPayload.history, undefined);

  await h.handlers.get('ask-history')({}, {
    threadId: turn1.thread.id,
    question: 'What else did Alice mention?',
  });
  const secondRetrievalPayload = h.retrievalPayloads[1];
  assert.deepEqual(secondRetrievalPayload.history, runnerPayloads[1].history);
  assert.equal(secondRetrievalPayload.history.length, 2);
  assert.equal(secondRetrievalPayload.history[0].content, 'When does beta launch?');
  assert.deepEqual(secondRetrievalPayload.history[1].citations, [{ meetingTitle: 'Launch Sync' }]);
});

test('ask-history spawns Qwen4 llama-server with --reasoning off --reasoning-budget 0 --lazy-mode auto and omits --reasoning-effort', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-qwen4-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const h = makeQaHarness({
    tmpDir,
    getSummaryArtifactForPlatform: () => ({
      id: 'qwen4-35b-a3b-metal',
      fileName: 'Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf',
      inference: {
        contextTokens: 32768,
        family: 'qwen',
        promptFormat: 'chatml',
        disableThinking: true,
        reasoningEffort: null,
        reasoningBudget: 0,
        lazyMode: 'auto',
      },
    }),
    onQaRunnerPayload(payload, proc) {
      proc.stdout.emit('data', Buffer.from(JSON.stringify({
        status: 'answered',
        chatMode: 'grounded',
        retrievalMode: 'direct_full',
        answerMarkdown: 'Beta launches Friday [E1].',
        citations: payload.evidence,
        searchedMeetingCount: 1,
        evidenceCount: payload.evidence.length,
      })));
      proc.emit('close', 0);
    },
  });

  const turn = await h.handlers.get('ask-history')({}, { question: 'When does beta launch?' });
  assert.equal(turn.status, 'answered');
  const serverArgs = h.spawnedServers[0].args;
  const reasoningIdx = serverArgs.indexOf('--reasoning');
  assert.notEqual(reasoningIdx, -1);
  assert.equal(serverArgs[reasoningIdx + 1], 'off');
  const budgetIdx = serverArgs.indexOf('--reasoning-budget');
  assert.notEqual(budgetIdx, -1);
  assert.equal(serverArgs[budgetIdx + 1], '0');
  const lazyIdx = serverArgs.indexOf('--lazy-mode');
  assert.notEqual(lazyIdx, -1);
  assert.equal(serverArgs[lazyIdx + 1], 'auto');
  assert.equal(serverArgs.indexOf('--reasoning-effort'), -1);

  // Invalid or missing reasoningEffort must not emit --reasoning-effort.
  const tmpBad = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-effort-bad-'));
  t.after(() => fs.rmSync(tmpBad, { recursive: true, force: true }));
  const hBad = makeQaHarness({
    tmpDir: tmpBad,
    getSummaryArtifactForPlatform: () => ({
      id: 'qwen-artifact',
      fileName: 'Qwen3.5-9B-Q4_K_M.gguf',
      inference: {
        contextTokens: 32768,
        family: 'qwen',
        promptFormat: 'chatml',
        reasoningEffort: 'extreme',
      },
    }),
  });
  await hBad.handlers.get('ask-history')({}, { question: 'Hello', scope: { type: 'none' } });
  assert.equal(hBad.spawnedServers[0].args.includes('--reasoning-effort'), false);
});

test('retired bonsai-2-27b-q2-0 threads stay usable when installed, migrate to bonsai-2.5-27b-q2-0 when replaced, and cannot be newly created uninstalled', async (t) => {
  const { getModelById, getRetiredSummaryModelById, getSummaryArtifactForPlatform } = require('../../src/ai-addon-state');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-bonsai-mig-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const model2Path = path.join(tmpDir, 'Ternary-Bonsai-2-27B-Q2_0.gguf');
  const model25Path = path.join(tmpDir, 'Ternary-Bonsai-2.5-27B-Q2_0.gguf');
  fs.writeFileSync(model2Path, 'gguf2');
  fs.writeFileSync(model25Path, 'gguf25');

  const extractDir = path.join(tmpDir, 'runtime', 'extract');
  fs.mkdirSync(extractDir, { recursive: true });
  fs.writeFileSync(path.join(extractDir, 'llama-cli'), 'cli');
  const serverPath = path.join(extractDir, 'llama-server');
  fs.writeFileSync(serverPath, 'srv');
  const serverBytes = fs.readFileSync(serverPath);

  let installedModels = new Set(['bonsai-2-27b-q2-0']);
  const chatThreadStore = createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs });
  const handlers = new Map();
  const service = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'linux',
    arch: 'x64',
    pinnedLinuxServer: {
      runtimeId: 'llama-cpp-b13368-linux-x64-cuda-13.5',
      sha256: createHash('sha256').update(serverBytes).digest('hex'),
      sizeBytes: serverBytes.length,
    },
    pythonConfig: { backendPath: path.join(tmpDir, 'backend') },
    getBackendModuleArgs: (mod, args) => ['-m', mod, ...args],
    getAiAddonRuntimeOptions: (opts) => opts || {},
    checkAiAddonSetupStatus: async (opts = {}) => {
      const id = opts.summaryModelId || 'qwen3.5-9b-q4-k-m';
      const ready = installedModels.has(id);
      return {
        features: {
          summary: {
            status: ready ? 'ready' : 'notConfigured',
            setupComplete: ready,
            modelId: id,
            cache: { valid: ready },
            runtimeCache: {
              valid: true,
              runtimeDir: path.dirname(extractDir),
              runtimeArtifact: { id: 'llama-cpp-b13368-linux-x64-cuda-13.5', acceleration: 'cuda', cudaMajor: 13 },
            },
          },
        },
        summaryLibrary: { defaultModelId: 'qwen3.5-9b-q4-k-m', models: [] },
      };
    },
    getSummaryArtifactForPlatform: (id, p, a) => getSummaryArtifactForPlatform(id, p, a),
    getSummaryRuntimeArtifactForPlatform: () => ({ id: 'llama-cpp-b13368-linux-x64-cuda-13.5', acceleration: 'cuda', cudaMajor: 13 }),
    getModelById: (feature, id) => getModelById(feature, id),
    getRetiredSummaryModelById: (id) => getRetiredSummaryModelById(id),
    getSummaryArtifactPath: (_dir, artifact) => (artifact.modelId === 'bonsai-2-27b-q2-0' ? model2Path : model25Path),
    getSummaryRuntimeDir: () => path.dirname(extractDir),
    buildSummaryRuntimeEnv: () => ({ AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT: extractDir, AVANEVIS_LLAMA_CUDA_MAJOR: '13' }),
    resolveSummaryCudaStatus: async () => ({
      statusCode: 'ready',
      installed: true,
      deviceAvailable: true,
      runtimeLoadable: true,
      missingLibraries: [],
      matchedProfile: 'cuda13',
    }),
    verifyLlamaCudaMaps: async () => ({ cudaLibraries: [], violations: [] }),
    historySearchService: {
      getGeneration: () => 1,
      enqueueOperation: (action) => action(),
      retainProcessUntilExit: () => {},
      getIndexPath: () => path.join(tmpDir, 'search.sqlite'),
      async ensureSynced() { return { synced: true }; },
    },
    chatThreadStore,
    enqueueAiComputeAction: (fn) => fn(),
    allocateLoopbackPort: async () => 45123,
    probeServerHealth: async () => true,
    spawnServerProcess: () => {
      const proc = createFakeProcess();
      proc.pid = 4242;
      return proc;
    },
    spawnTrackedPython: (_args) => {
      const proc = createFakeProcess();
      process.nextTick(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'answered',
          chatMode: 'general',
          answerMarkdown: 'OK',
          citations: [],
        })));
        proc.emit('close', 0);
      });
      return proc;
    },
    collectPythonProcessOutput(python) {
      let stdout = '';
      let stderr = '';
      python.stdout.on('data', (d) => { stdout += String(d); });
      python.stderr.on('data', (d) => { stderr += String(d); });
      return {
        getStdout: () => stdout,
        getStderr: () => stderr,
        assertStdoutWithinLimit() {},
      };
    },
    terminateProcessBestEffort: async (proc) => {
      if (proc && typeof proc.kill === 'function') {
        proc.kill('SIGTERM');
      }
    },
  });
  service.registerIpc({ handle: (ch, fn) => handlers.set(ch, fn) });

  // Installed legacy Bonsai 2 27B thread continues to run without migration.
  const created = await handlers.get('create-chat-thread')({}, { modelId: 'bonsai-2-27b-q2-0', scope: { type: 'none' } });
  assert.equal(created.thread.modelId, 'bonsai-2-27b-q2-0');
  const turn1 = await handlers.get('ask-history')({}, {
    threadId: created.thread.id,
    modelId: 'bonsai-2-27b-q2-0',
    question: 'Hi',
  });
  assert.equal(turn1.thread.modelId, 'bonsai-2-27b-q2-0');
  assert.equal(turn1.thread.messages.at(-1).modelId, 'bonsai-2-27b-q2-0');

  // After removing Bonsai 2 27B and installing Bonsai 2.5 27B, eligibility and thread migrate cleanly.
  installedModels = new Set(['bonsai-2.5-27b-q2-0']);
  const elig = await handlers.get('get-history-qa-eligibility')({}, { modelId: 'bonsai-2-27b-q2-0' });
  assert.equal(elig.eligible, true);
  assert.equal(elig.modelId, 'bonsai-2.5-27b-q2-0');

  const turn2 = await handlers.get('ask-history')({}, {
    threadId: created.thread.id,
    modelId: 'bonsai-2-27b-q2-0',
    question: 'Follow up',
  });
  assert.equal(turn2.thread.modelId, 'bonsai-2.5-27b-q2-0');
  assert.equal(turn2.thread.messages.at(-1).modelId, 'bonsai-2.5-27b-q2-0');

  // Creating or updating a thread to an uninstalled retired ID is rejected.
  await assert.rejects(() => handlers.get('create-chat-thread')({}, { modelId: 'bonsai-2-27b-q2-0' }), /Invalid Chat model selection/);
  await assert.rejects(() => handlers.get('update-chat-thread-model')({}, { threadId: created.thread.id, modelId: 'bonsai-2-27b-q2-0' }), /Invalid Chat model selection/);

  await service.unloadModel('test_cleanup');
});

test('installed legacy bonsai-2-27b-q2-0 thread preserves thread.modelId on transient ineligibility and migrates only once uninstalled', async (t) => {
  const { getModelById, getRetiredSummaryModelById, getSummaryArtifactForPlatform } = require('../../src/ai-addon-state');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-bonsai-repair-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const model2Path = path.join(tmpDir, 'Ternary-Bonsai-2-27B-Q2_0.gguf');
  const model25Path = path.join(tmpDir, 'Ternary-Bonsai-2.5-27B-Q2_0.gguf');
  fs.writeFileSync(model2Path, 'gguf2');
  fs.writeFileSync(model25Path, 'gguf25');

  const extractDir = path.join(tmpDir, 'runtime', 'extract');
  fs.mkdirSync(extractDir, { recursive: true });
  fs.writeFileSync(path.join(extractDir, 'llama-cli'), 'cli');
  const serverPath = path.join(extractDir, 'llama-server');
  fs.writeFileSync(serverPath, 'srv');
  const serverBytes = fs.readFileSync(serverPath);

  let model2State = { status: 'ready', setupComplete: true, installed: true, valid: true };
  const chatThreadStore = createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs });
  const handlers = new Map();
  const service = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'linux',
    arch: 'x64',
    pinnedLinuxServer: {
      runtimeId: 'llama-cpp-b13368-linux-x64-cuda-13.5',
      sha256: createHash('sha256').update(serverBytes).digest('hex'),
      sizeBytes: serverBytes.length,
    },
    pythonConfig: { backendPath: path.join(tmpDir, 'backend') },
    getBackendModuleArgs: (mod, args) => ['-m', mod, ...args],
    getAiAddonRuntimeOptions: (opts) => opts || {},
    checkAiAddonSetupStatus: async (opts = {}) => {
      const id = opts.summaryModelId || 'qwen3.5-9b-q4-k-m';
      const isLegacy = id === 'bonsai-2-27b-q2-0';
      const summaryEntry = isLegacy
        ? {
            status: model2State.status,
            setupComplete: model2State.setupComplete,
            modelId: id,
            cache: { installed: model2State.installed, valid: model2State.valid },
            runtimeCache: {
              valid: true,
              runtimeDir: path.dirname(extractDir),
              runtimeArtifact: { id: 'llama-cpp-b13368-linux-x64-cuda-13.5', acceleration: 'cuda', cudaMajor: 13 },
            },
          }
        : {
            status: 'ready',
            setupComplete: true,
            modelId: id,
            cache: { installed: true, valid: true },
            runtimeCache: {
              valid: true,
              runtimeDir: path.dirname(extractDir),
              runtimeArtifact: { id: 'llama-cpp-b13368-linux-x64-cuda-13.5', acceleration: 'cuda', cudaMajor: 13 },
            },
          };
      return {
        features: { summary: summaryEntry },
        summaryLibrary: {
          defaultModelId: 'bonsai-2.5-27b-q2-0',
          models: [
            {
              modelId: 'bonsai-2-27b-q2-0',
              installed: model2State.installed,
              setupComplete: model2State.setupComplete,
              status: model2State.status,
            },
            {
              modelId: 'bonsai-2.5-27b-q2-0',
              installed: true,
              setupComplete: true,
              status: 'ready',
            },
          ],
        },
      };
    },
    getSummaryArtifactForPlatform: (id, p, a) => getSummaryArtifactForPlatform(id, p, a),
    getSummaryRuntimeArtifactForPlatform: () => ({ id: 'llama-cpp-b13368-linux-x64-cuda-13.5', acceleration: 'cuda', cudaMajor: 13 }),
    getModelById: (feature, id) => getModelById(feature, id),
    getRetiredSummaryModelById: (id) => getRetiredSummaryModelById(id),
    getSummaryArtifactPath: (_dir, artifact) => (artifact.modelId === 'bonsai-2-27b-q2-0' ? model2Path : model25Path),
    getSummaryRuntimeDir: () => path.dirname(extractDir),
    buildSummaryRuntimeEnv: () => ({ AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT: extractDir, AVANEVIS_LLAMA_CUDA_MAJOR: '13' }),
    resolveSummaryCudaStatus: async () => ({
      statusCode: 'ready',
      installed: true,
      deviceAvailable: true,
      runtimeLoadable: true,
      missingLibraries: [],
      matchedProfile: 'cuda13',
    }),
    verifyLlamaCudaMaps: async () => ({ cudaLibraries: [], violations: [] }),
    historySearchService: {
      getGeneration: () => 1,
      enqueueOperation: (action) => action(),
      retainProcessUntilExit: () => {},
      getIndexPath: () => path.join(tmpDir, 'search.sqlite'),
      async ensureSynced() { return { synced: true }; },
    },
    chatThreadStore,
    enqueueAiComputeAction: (fn) => fn(),
    allocateLoopbackPort: async () => 45124,
    probeServerHealth: async () => true,
    spawnServerProcess: () => {
      const proc = createFakeProcess();
      proc.pid = 4243;
      return proc;
    },
    spawnTrackedPython: () => {
      const proc = createFakeProcess();
      process.nextTick(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'answered',
          chatMode: 'general',
          answerMarkdown: 'OK',
          citations: [],
        })));
        proc.emit('close', 0);
      });
      return proc;
    },
    collectPythonProcessOutput(python) {
      let stdout = '';
      let stderr = '';
      python.stdout.on('data', (d) => { stdout += String(d); });
      python.stderr.on('data', (d) => { stderr += String(d); });
      return {
        getStdout: () => stdout,
        getStderr: () => stderr,
        assertStdoutWithinLimit() {},
      };
    },
    terminateProcessBestEffort: async (proc) => {
      if (proc && typeof proc.kill === 'function') {
        proc.kill('SIGTERM');
      }
    },
  });
  service.registerIpc({ handle: (ch, fn) => handlers.set(ch, fn) });

  // Create a thread while legacy bonsai-2-27b-q2-0 is ready.
  const created = await handlers.get('create-chat-thread')({}, { modelId: 'bonsai-2-27b-q2-0', scope: { type: 'none' } });
  assert.equal(created.thread.modelId, 'bonsai-2-27b-q2-0');

  // Transient/repair-needed ineligibility (installed: true, valid: false, status: 'error')
  // while bonsai-2.5-27b-q2-0 is also installed must not overwrite thread.modelId.
  model2State = { status: 'error', setupComplete: false, installed: true, valid: false };

  const blockedElig = await handlers.get('get-history-qa-eligibility')({}, { modelId: 'bonsai-2-27b-q2-0' });
  assert.equal(blockedElig.eligible, false);
  assert.equal(blockedElig.modelId, 'bonsai-2-27b-q2-0');
  assert.match(blockedElig.reason, /Install or repair/i);
  assert.equal(Object.hasOwn(blockedElig, 'modelInstalled'), false);

  await assert.rejects(
    () => handlers.get('ask-history')({}, {
      threadId: created.thread.id,
      modelId: 'bonsai-2-27b-q2-0',
      question: 'Still broken?',
    }),
    /Install or repair/i,
  );
  const persistedBeforeUninstall = await chatThreadStore.getThread(created.thread.id);
  assert.equal(persistedBeforeUninstall.modelId, 'bonsai-2-27b-q2-0');

  // Draft thread with broken retired modelId must reject without creating a thread.
  await assert.rejects(
    () => handlers.get('ask-history')({}, {
      threadModelId: 'bonsai-2-27b-q2-0',
      scope: { type: 'none' },
      question: 'Draft broken?',
    }),
    /Invalid Chat model selection/,
  );
  assert.equal((await chatThreadStore.listThreads()).length, 1);

  // Once bonsai-2-27b-q2-0 is uninstalled, eligibility and existing thread migrate cleanly.
  model2State = { status: 'notConfigured', setupComplete: false, installed: false, valid: false };
  const migratedElig = await handlers.get('get-history-qa-eligibility')({}, { modelId: 'bonsai-2-27b-q2-0' });
  assert.equal(migratedElig.eligible, true);
  assert.equal(migratedElig.modelId, 'bonsai-2.5-27b-q2-0');

  const migratedTurn = await handlers.get('ask-history')({}, {
    threadId: created.thread.id,
    modelId: 'bonsai-2-27b-q2-0',
    question: 'Now uninstalled',
  });
  assert.equal(migratedTurn.thread.modelId, 'bonsai-2.5-27b-q2-0');
  assert.equal(migratedTurn.thread.messages.at(-1).modelId, 'bonsai-2.5-27b-q2-0');

  await assert.rejects(
    () => handlers.get('ask-history')({}, {
      threadModelId: 'bonsai-2-27b-q2-0',
      scope: { type: 'none' },
      question: 'Draft after uninstall?',
    }),
    /Invalid Chat model selection/,
  );

  await service.unloadModel('test_cleanup');
});

test('ensureServerRunning gates b13023+ server optimization flags off for legacy v0.3.0 / b9173 / b12631 runtimes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-legacy-flags-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const legacyHarness = makeQaHarness({
    tmpDir,
    runtimeCudaMajor: 12,
  });

  await legacyHarness.handlers.get('ask-history')({}, {
    question: 'Check legacy flags',
  });
  assert.equal(legacyHarness.spawnedServers.length, 1);
  const legacyArgs = legacyHarness.spawnedServers[0].args;
  assert.equal(legacyArgs.includes('--no-warmup'), false);
  assert.equal(legacyArgs.includes('--flash-attn'), false);
  assert.equal(legacyArgs.includes('--cache-ram'), false);
  assert.equal(legacyArgs.includes('--cache-type-k'), false);
  await legacyHarness.handlers.get('unload-history-qa-model')({});
});

test('llama-server gets the q8_0 KV cache flags on Windows CUDA', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-kv-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const h = makeQaHarness({ tmpDir, platform: 'win32' });
  await h.handlers.get('ask-history')({}, { question: 'Check cache flags' });
  assert.equal(h.spawnedServers.length, 1);
  const { args } = h.spawnedServers[0];
  assert.equal(args[args.indexOf('--cache-type-k') + 1], 'q8_0');
  assert.equal(args[args.indexOf('--cache-type-v') + 1], 'q8_0');
  await h.handlers.get('unload-history-qa-model')({});
});

test('M3: two-phase Chat preserves multi-byte UTF-8 ("café") split across Buffer boundaries on stdout and stderr', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-m3-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const extractDir = path.join(tmpDir, 'runtime', 'extract');
  fs.mkdirSync(extractDir, { recursive: true });
  fs.writeFileSync(path.join(extractDir, 'llama-cli'), 'cli');
  fs.writeFileSync(path.join(extractDir, 'llama-server'), 'srv');
  const modelPath = path.join(tmpDir, 'model.gguf');
  fs.writeFileSync(modelPath, 'gguf');

  const progressEvents = [];
  const runtimeDir = path.join(tmpDir, 'runtime');
  const runtimeArtifact = { id: 'llama-cpp-b13368-darwin-arm64-metal' };
  const artifact = {
    modelId: 'qwen3.5-9b-q4-k-m',
    artifactId: 'qwen-art-1',
    modelLabel: 'Qwen 9B',
    inference: { contextTokens: 32768, family: 'qwen', promptFormat: 'chatml', disableThinking: true },
  };
  const service = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'darwin',
    arch: 'arm64',
    idleTimeoutMs: 60000,
    pythonConfig: { backendPath: tmpDir },
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    enqueueAiComputeAction: (fn) => fn(),
    enqueueGpuResourceActionForQa: (fn) => fn(),
    getAiAddonRuntimeOptions: (opts) => opts || {},
    checkAiAddonSetupStatus: async () => ({
      features: {
        summary: {
          status: 'ready',
          setupComplete: true,
          modelId: 'qwen3.5-9b-q4-k-m',
          artifactId: 'qwen-art-1',
          cache: { valid: true, installed: true },
          runtimeCache: { valid: true, runtimeDir, runtimeArtifact },
          availability: { supported: true },
        },
      },
    }),
    getSummaryArtifactForPlatform: () => artifact,
    getSummaryRuntimeArtifactForPlatform: () => runtimeArtifact,
    getModelById: () => ({ id: 'qwen3.5-9b-q4-k-m', label: 'Qwen 9B' }),
    getSummaryArtifactPath: () => modelPath,
    getSummaryRuntimeDir: () => runtimeDir,
    historySearchService: {
      getGeneration: () => 1,
      enqueueOperation: (fn) => fn(),
      retainProcessUntilExit: () => {},
      getIndexPath: () => path.join(tmpDir, 'idx.sqlite'),
      ensureSynced: async () => {},
    },
    chatThreadStore: createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs }),
    allocateLoopbackPort: async () => 47899,
    probeServerHealth: async () => true,
    spawnServerProcess: () => createFakeProcess(),
    terminateProcessBestEffort: async (proc) => proc?.kill?.(),
    sendToRenderer: (channel, payload) => {
      if (channel === 'history-qa-progress') {
        progressEvents.push(payload);
      }
    },
    spawnTrackedPython: (args) => {
      const proc = createFakeProcess();
      if (args.includes('history_qa.qa_runner') && args.includes('--two-phase')) {
        let phase = 0;
        const handleInput = (chunk) => {
          if (!chunk) return;
          phase += 1;
          if (phase === 1) {
            // Split "café" right between UTF-8 bytes 0xC3 and 0xA9!
            const lineBuf = Buffer.from(`${JSON.stringify({
              phase: 'retrieved',
              evidenceCount: 1,
              searchedMeetingCount: 1,
              detectedDateFilter: '',
              retrievalMode: 'direct_full',
              evidence: [{ id: 'E1', meetingId: 'm1', text: 'Met at the café downtown.' }],
            })}\n`, 'utf8');
            const splitAt = lineBuf.indexOf(0xc3) + 1;
            assert.ok(splitAt > 1);
            setImmediate(() => {
              proc.stdout.emit('data', lineBuf.subarray(0, splitAt));
              proc.stdout.emit('data', lineBuf.subarray(splitAt));
            });
          } else {
            const progressBuf = Buffer.from(`${JSON.stringify({
              type: 'progress',
              feature: 'history-qa',
              phase: 'answering',
              message: 'Generating…',
              draftMarkdown: 'They met at the café.',
            })}\n`, 'utf8');
            const pSplit = progressBuf.indexOf(0xc3) + 1;
            const answerBuf = Buffer.from(`${JSON.stringify({
              status: 'answered',
              answerMarkdown: 'They met at the café [E1].',
              citations: [{ id: 'E1', meetingId: 'm1', title: 'Café Chat', startMs: 1000 }],
            })}\n`, 'utf8');
            const aSplit = answerBuf.indexOf(0xc3) + 1;
            setImmediate(() => {
              proc.stderr.emit('data', progressBuf.subarray(0, pSplit));
              proc.stderr.emit('data', progressBuf.subarray(pSplit));
              proc.stdout.emit('data', answerBuf.subarray(0, aSplit));
              proc.stdout.emit('data', answerBuf.subarray(aSplit));
              proc.emit('close', 0);
            });
          }
        };
        proc.stdin = {
          on() {},
          write: handleInput,
          end: handleInput,
        };
      }
      return proc;
    },
    collectPythonProcessOutput(proc) {
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (c) => { stdout += String(c); });
      proc.stderr.on('data', (c) => { stderr += String(c); });
      return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
    },
  });

  const res = await service.askHistory({ question: 'Where did they meet?' });
  assert.equal(res.status, 'answered');
  assert.equal(res.assistantMessage.content, 'They met at the café [E1].');
  assert.equal(res.assistantMessage.content.includes('\uFFFD'), false);
  const streamed = progressEvents.find((ev) => typeof ev.draftMarkdown === 'string');
  assert.ok(streamed, 'expected streamed draftMarkdown progress event');
  assert.equal(streamed.draftMarkdown, 'They met at the café.');
  assert.equal(streamed.draftMarkdown.includes('\uFFFD'), false);

  await service.unloadModel('manual');
});

test('a failed Chat answer shows one error line, not progress events or a traceback', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-err-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const extractDir = path.join(tmpDir, 'runtime', 'extract');
  fs.mkdirSync(extractDir, { recursive: true });
  fs.writeFileSync(path.join(extractDir, 'llama-cli'), 'cli');
  fs.writeFileSync(path.join(extractDir, 'llama-server'), 'srv');
  const modelPath = path.join(tmpDir, 'model.gguf');
  fs.writeFileSync(modelPath, 'gguf');

  const runtimeDir = path.join(tmpDir, 'runtime');
  const runtimeArtifact = { id: 'llama-cpp-b13368-darwin-arm64-metal' };
  const artifact = {
    modelId: 'qwen3.5-9b-q4-k-m',
    artifactId: 'qwen-art-1',
    modelLabel: 'Qwen 9B',
    inference: { contextTokens: 32768, family: 'qwen', promptFormat: 'chatml', disableThinking: true },
  };
  const service = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'darwin',
    arch: 'arm64',
    idleTimeoutMs: 60000,
    pythonConfig: { backendPath: tmpDir },
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    enqueueAiComputeAction: (fn) => fn(),
    enqueueGpuResourceActionForQa: (fn) => fn(),
    getAiAddonRuntimeOptions: (opts) => opts || {},
    checkAiAddonSetupStatus: async () => ({
      features: {
        summary: {
          status: 'ready',
          setupComplete: true,
          modelId: 'qwen3.5-9b-q4-k-m',
          artifactId: 'qwen-art-1',
          cache: { valid: true, installed: true },
          runtimeCache: { valid: true, runtimeDir, runtimeArtifact },
          availability: { supported: true },
        },
      },
    }),
    getSummaryArtifactForPlatform: () => artifact,
    getSummaryRuntimeArtifactForPlatform: () => runtimeArtifact,
    getModelById: () => ({ id: 'qwen3.5-9b-q4-k-m', label: 'Qwen 9B' }),
    getSummaryArtifactPath: () => modelPath,
    getSummaryRuntimeDir: () => runtimeDir,
    historySearchService: {
      getGeneration: () => 1,
      enqueueOperation: (fn) => fn(),
      retainProcessUntilExit: () => {},
      getIndexPath: () => path.join(tmpDir, 'idx.sqlite'),
      ensureSynced: async () => {},
    },
    chatThreadStore: createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs }),
    allocateLoopbackPort: async () => 47899,
    probeServerHealth: async () => true,
    spawnServerProcess: () => createFakeProcess(),
    terminateProcessBestEffort: async (proc) => proc?.kill?.(),
    sendToRenderer: () => {},
    spawnTrackedPython: (args) => {
      const proc = createFakeProcess();
      if (args.includes('history_qa.qa_runner') && args.includes('--two-phase')) {
        let phase = 0;
        const handleInput = (chunk) => {
          if (!chunk) return;
          phase += 1;
          if (phase === 1) {
            setImmediate(() => proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
              phase: 'retrieved',
              evidenceCount: 1,
              searchedMeetingCount: 1,
              retrievalMode: 'direct_full',
              evidence: [{ id: 'E1', meetingId: 'm1', text: 'Evidence.' }],
            })}\n`)));
          } else {
            setImmediate(() => {
              proc.stderr.emit('data', Buffer.from([
                'Traceback (most recent call last):',
                `  File "${tmpDir}/qa_runner.py", line 677, in call_llama_server`,
                'ERROR: The local model quit before finishing its answer.',
                JSON.stringify({ type: 'progress', feature: 'history-qa', phase: 'json-repair', message: 'Formatting answer…' }),
                '',
              ].join('\n')));
              proc.emit('close', 1);
            });
          }
        };
        proc.stdin = {
          on() {},
          write: handleInput,
          end: handleInput,
        };
      }
      return proc;
    },
    collectPythonProcessOutput(proc) {
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (c) => { stdout += String(c); });
      proc.stderr.on('data', (c) => { stderr += String(c); });
      return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
    },
  });

  await assert.rejects(service.askHistory({ question: 'Where did they meet?' }), (error) => {
    assert.equal(error.message, 'The local model quit before finishing its answer.');
    return true;
  });

  await service.unloadModel('manual');
});

test('L4: crashed borrowed server clears deferredUnloadReason and answer() bounds hung child close', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-l4-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const terminatedProcs = [];
  const spawnedServers = [];
  const runtimeDir = path.join(tmpDir, 'runtime');
  fs.mkdirSync(path.join(runtimeDir, 'extract'), { recursive: true });
  // Names follow the simulated platform below (darwin), not the host running the test.
  const serverBin = path.join(runtimeDir, 'extract', 'llama-server');
  const cliBin = path.join(runtimeDir, 'extract', 'llama-cli');
  fs.writeFileSync(serverBin, 'fake-server');
  fs.writeFileSync(cliBin, 'fake-cli');
  const modelPath = path.join(tmpDir, 'model.gguf');
  fs.writeFileSync(modelPath, 'gguf');

  const model = {
    id: 'qwen3.5-9b-q4-k-m',
    label: 'Qwen3.5 9B',
    displayName: 'Qwen3.5 9B',
  };
  const runtimeArtifact = {
    id: 'llama-cpp-b13368-macos-arm64-metal',
    fileName: 'llama.zip',
    executableRelativePath: 'extract/llama-cli',
  };
  const artifact = {
    modelId: model.id,
    artifactId: 'qwen-art-l4',
    fileName: 'model.gguf',
    modelLabel: 'Qwen3.5 9B',
    inference: { contextTokens: 32768, family: 'qwen', promptFormat: 'chatml', disableThinking: true },
  };

  const { createSummaryProcessSlot, getSummarySlotCoordinator } = require('../../src/main/summary-process-slot');
  const summarySlot = createSummaryProcessSlot();
  let setupInFlight = false;

  const service = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'darwin',
    arch: 'arm64',
    idleTimeoutMs: 60000,
    pythonConfig: { backendPath: tmpDir },
    getBackendModuleArgs: (mod, args) => ['-m', mod, ...args],
    getRecordingsDir: () => path.join(tmpDir, 'recordings'),
    ensureSummaryProcessExited: summarySlot.ensureExited,
    enqueueAiComputeAction: (fn) => fn(),
    hasInFlightAiAddonSetup: () => setupInFlight,
    enqueueGpuResourceActionForQa: (fn) => fn(),
    getAiAddonRuntimeOptions: (opts) => opts || {},
    chatThreadStore: createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs }),
    historySearchService: {
      getGeneration: () => 1,
      enqueueOperation: (fn) => fn(),
      retainProcessUntilExit: () => {},
      ensureSynced: async () => ({}),
      getIndexPath: () => path.join(tmpDir, 'search', 'history-index.sqlite'),
    },
    checkAiAddonSetupStatus: async () => ({
      features: {
        summary: {
          status: 'ready',
          setupComplete: true,
          modelId: model.id,
          artifactId: artifact.artifactId,
          cache: { valid: true, installed: true },
          runtimeCache: { valid: true, runtimeDir, runtimeArtifact },
          availability: { supported: true },
        },
      },
    }),
    getModelById: () => model,
    getSummaryArtifactForPlatform: () => artifact,
    getSummaryRuntimeArtifactForPlatform: () => runtimeArtifact,
    getSummaryArtifactPath: () => modelPath,
    getSummaryRuntimeDir: () => runtimeDir,
    probeServerHealth: async () => true,
    allocateLoopbackPort: async () => 45123,
    answerCloseGraceMs: 40,
    terminateProcessBestEffort: async (proc) => {
      terminatedProcs.push(proc);
      proc.killed = true;
      setImmediate(() => proc.emit('close', 0));
    },
    spawnServerProcess: () => {
      const proc = createFakeProcess();
      spawnedServers.push(proc);
      return proc;
    },
    spawnTrackedPython: (args) => {
      const proc = createFakeProcess();
      if (args.includes('history_qa.qa_runner') && args.includes('--two-phase')) {
        let phase = 0;
        const onInput = (chunk) => {
          if (!chunk) return;
          phase += 1;
          if (phase === 1) {
            setImmediate(() => {
              proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
                phase: 'retrieved',
                evidenceCount: 1,
                searchedMeetingCount: 1,
                detectedDateFilter: '',
                retrievalMode: 'direct_full',
                evidence: [{ id: 'E1', meetingId: 'm1', text: 'Hung close test.' }],
              })}\n`, 'utf8'));
            });
          } else {
            // Emit final answer JSON line, then intentionally hang (never emit 'close')!
            setImmediate(() => {
              proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
                status: 'answered',
                answerMarkdown: 'Completed promptly despite hung child.',
                citations: [{ id: 'E1', meetingId: 'm1', title: 'Test', startMs: 0 }],
              })}\n`, 'utf8'));
            });
          }
        };
        proc.stdin = { on() {}, write: onInput, end: onInput };
      }
      return proc;
    },
    collectPythonProcessOutput(proc) {
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (c) => { stdout += String(c); });
      proc.stderr.on('data', (c) => { stderr += String(c); });
      return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
    },
  });

  const serverHost = getSummarySlotCoordinator(summarySlot.ensureExited).getServerHost();
  assert.ok(serverHost, 'expected summary server host registered on slot');

  // 1. Borrow server, trigger deferred unload, then crash server #1 before release.
  const b1 = await serverHost.acquireServerForSummary({
    modelId: model.id,
    modelName: model.displayName,
    modelPath,
    runtimeDir,
    artifact,
    runtimeArtifact,
    binaryInfo: { executablePath: serverBin, runtimeDir },
  });
  assert.equal(spawnedServers.length, 1);
  // Request idle unload while borrowed -> sets deferredUnloadReason.
  await service.unloadModel('idle_timeout', { cancelActive: false });
  // Crash server #1 -> must clear stale deferredUnloadReason!
  spawnedServers[0].emit('close', 1);
  b1.release();

  // Borrow fresh server #2 and release it -> server #2 MUST stay resident (not erroneously unloaded)!
  const b2 = await serverHost.acquireServerForSummary({
    modelId: model.id,
    modelName: model.displayName,
    modelPath,
    runtimeDir,
    artifact,
    runtimeArtifact,
    binaryInfo: { executablePath: serverBin, runtimeDir },
  });
  assert.equal(spawnedServers.length, 2);
  b2.release();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(service.getModelState().status, 'loaded', 'fresh server must not be unloaded by stale deferredUnloadReason');

  // 2. answer() bounds close wait when qa_runner hangs after emitting its final JSON line.
  // A real hung child process keeps the event loop alive; this EventEmitter fake does
  // not, and answer()'s close-grace timer is unref'd, so hold a handle while it waits.
  // Without it Node 22 cancels the test on every OS; Node 24 (used in CI) does not.
  const hungChildHandle = setInterval(() => {}, 10);
  const startedAt = Date.now();
  let res;
  let elapsedMs;
  try {
    res = await service.askHistory({ question: 'Does hung close terminate promptly?' });
    elapsedMs = Date.now() - startedAt;
  } finally {
    clearInterval(hungChildHandle);
  }
  assert.equal(res.status, 'answered');
  assert.equal(res.assistantMessage.content, 'Completed promptly despite hung child.');
  assert.ok(elapsedMs < 2000, `expected bounded close, took ${elapsedMs}ms`);
  assert.ok(terminatedProcs.length >= 1, 'hung qa_runner child must be terminated');

  // 3. Releasing a borrowed summary with { aborted: true } recycles the resident server
  // so slot 0 cannot remain stuck burning GPU behind a cancelled summary request.
  const b3 = await serverHost.acquireServerForSummary({
    modelId: model.id,
    modelName: model.displayName,
    modelPath,
    runtimeDir,
    artifact,
    runtimeArtifact,
    binaryInfo: { executablePath: serverBin, runtimeDir },
  });
  assert.equal(service.isModelLoaded(), true);
  const serverToRecycle = spawnedServers[spawnedServers.length - 1];
  const origKill = serverToRecycle.kill.bind(serverToRecycle);
  serverToRecycle.kill = (sig) => {
    const out = origKill(sig);
    setImmediate(() => serverToRecycle.emit('close', 0));
    return out;
  };
  await b3.release({ aborted: true });
  assert.equal(service.isModelLoaded(), false);
  assert.equal(service.getModelState().status, 'unloaded');
  assert.equal(service.getModelState().reason, 'summary_aborted');

  // 4. An add-on setup in progress blocks a new server, and is not reported as a user cancel.
  setupInFlight = true;
  await assert.rejects(serverHost.acquireServerForSummary({
    modelId: model.id,
    modelName: model.displayName,
    modelPath,
    runtimeDir,
    artifact,
    runtimeArtifact,
    binaryInfo: { executablePath: serverBin, runtimeDir },
  }), (error) => {
    assert.notEqual(error.name, 'AbortError');
    assert.match(error.message, /setup is in progress; please retry/);
    return true;
  });
  setupInFlight = false;

  await service.unloadModel('manual');
});

test('Chat blocks a model whose runtime needs Repair before creating a thread, retrieving, or starting llama-server', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-repair-block-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outdatedStatus = {
    features: {
      summary: {
        status: 'ready',
        setupComplete: true,
        runtimeOutdated: true,
        modelId: 'qwen3.5-9b-q4-k-m',
        cache: { installed: true, valid: true },
        runtimeCache: {
          installed: true,
          valid: true,
          runtimeOutdated: true,
          runtimeArtifact: { id: 'llama-cpp-b13023-linux-x64-cuda-13.5', version: 'b13023', acceleration: 'cuda', cudaMajor: 13 },
        },
      },
    },
    summaryLibrary: {
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      models: [
        {
          modelId: 'qwen3.5-9b-q4-k-m',
          installed: true,
          setupComplete: true,
          status: 'ready',
          runtimeOutdated: true,
          fit: { blocked: false },
        },
      ],
    },
  };
  const h = makeQaHarness({ tmpDir, aiStatus: outdatedStatus });

  const elig = await h.handlers.get('get-history-qa-eligibility')({});
  assert.equal(elig.eligible, false);
  assert.equal(elig.errorCode, 'SUMMARY_RUNTIME_REPAIR_REQUIRED');
  assert.equal(elig.reason, 'This model needs Repair before it can run.');
  assert.deepEqual(elig.errorDetails, { modelId: 'qwen3.5-9b-q4-k-m', runtimeBuild: 'b13023' });

  await assert.rejects(
    () => h.handlers.get('ask-history')({}, { question: 'What happened?' }),
    (err) => err
      && err.code === 'SUMMARY_RUNTIME_REPAIR_REQUIRED'
      && err.message === 'This model needs Repair before it can run.'
      && err.details?.modelId === 'qwen3.5-9b-q4-k-m'
      && err.details?.runtimeBuild === 'b13023',
  );
  assert.equal(h.spawnedServers.length, 0);
  assert.equal(h.spawnedPython.length, 0);
  assert.equal(h.getQueueRuns(), 0);
  assert.equal(h.getSyncCalls(), 0);
  assert.equal((await h.handlers.get('list-chat-threads')({})).threads.length, 0);
  const progressErr = h.events.find((e) => e.channel === 'history-qa-progress' && e.payload?.phase === 'error');
  assert.ok(progressErr, 'expected history-qa-progress error event');
  assert.equal(progressErr.payload.errorCode, 'SUMMARY_RUNTIME_REPAIR_REQUIRED');
  assert.deepEqual(progressErr.payload.errorDetails, { modelId: 'qwen3.5-9b-q4-k-m', runtimeBuild: 'b13023' });

  // Healthy runtime remains unaffected.
  const tmpHealthy = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-healthy-'));
  t.after(() => fs.rmSync(tmpHealthy, { recursive: true, force: true }));
  const healthy = makeQaHarness({ tmpDir: tmpHealthy });
  const healthyRes = await healthy.handlers.get('ask-history')({}, { question: 'Launch?' });
  assert.equal(healthyRes.status, 'answered');
  await healthy.handlers.get('unload-history-qa-model')({});
});

test('the delete question can ask for citations without repairing Chat', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-qa-read-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const h = makeQaHarness({ tmpDir });
  const chat = path.join(tmpDir, 'chat');
  fs.mkdirSync(chat, { recursive: true });
  fs.writeFileSync(path.join(chat, 'threads.json'), '{bad');
  const reply = await h.handlers.get('list-chat-threads')({}, { readOnly: true });
  assert.equal(reply.threads, null);
  assert.deepEqual(fs.readdirSync(chat), ['threads.json']);
  assert.equal(fs.readFileSync(path.join(chat, 'threads.json'), 'utf8'), '{bad');
});
