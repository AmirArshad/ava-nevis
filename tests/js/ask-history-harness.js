'use strict';

/**
 * Runs the real Chat service for the ask-history pins, with a real thread store in a temp
 * folder and fake processes. One trace keeps every step, event, kill and answer in order:
 *
 *   sync             a dependency was called           >queued          a progress event
 *   run:two-phase    a process was started             state:loaded     a model state event
 *   kill:two-phase   the service asked for its end     abort:two-phase  it was told to stop
 *   settled          askHistory answered the caller    slot-free        the queue slot was freed
 *
 * `on` changes one step: `{ 'eligibility#2': (h, ...args) => ... }` runs at the second call.
 */

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createChatThreadStore } = require('../../src/main/chat-thread-store');
const { createHistoryQaService, HISTORY_QA_CANCEL_CODE } = require('../../src/main/history-qa-service');

const ARCH = { linux: 'x64', win32: 'x64', darwin: 'arm64' };
const MODEL_ID = 'qwen3.5-9b-q4-k-m';
const STOPPED = 'Response generation was stopped.';
const RECORDING_CHANGED = 'A recording used for this answer changed. Please ask again.';
const SETUP_RUNNING = 'Local AI setup is in progress; please retry.';
const EVIDENCE = Object.freeze({
  evidenceId: 'E1', meetingId: 'm1', meetingTitle: 'Launch Sync', meetingDate: '2026-11-18T10:00:00', excerpt: 'Beta launches December 4.',
});
const RETRIEVED = Object.freeze({ evidence: [EVIDENCE], searchedMeetingCount: 1 });
const ANSWERED = Object.freeze({ status: 'answered', answerMarkdown: 'December 4 [E1].', citations: [EVIDENCE] });
const READY_GPU = Object.freeze({
  statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true, missingLibraries: [],
});

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const cancel = (reason = 'Stopped by the test.') => (h) => { h.service.cancelActiveQuestion(reason); };
const fail = (message, extra = {}) => () => { throw Object.assign(new Error(message), extra); };
/** Writes the library as a commit does, then reports the change. `m1` is the recording of the evidence. */
const writeLibrary = (h, records) => fs.writeFileSync(path.join(h.tmpDir, 'recordings', 'meetings.json'), JSON.stringify(records));
const readLibrary = (h) => JSON.parse(fs.readFileSync(path.join(h.tmpDir, 'recordings', 'meetings.json'), 'utf8'));
const changeOther = (h) => { writeLibrary(h, [...readLibrary(h), { id: `new-${h.generation}`, title: 'New' }]); h.generation += 1; };
const changeUsed = (h) => {
  writeLibrary(h, readLibrary(h).map((record) => (record.id === 'm1' ? { ...record, title: `Renamed ${h.generation}` } : record)));
  h.generation += 1;
};

function createChatHarness(t, {
  platform = 'linux',
  cudaMajor = 13,
  distributionMode = null,
  bundled = false,
  server = true,
  binary = true,
  pin = {},
  inference = null,
  retrieval = RETRIEVED,
  answer = ANSWERED,
  words = { words: [] },
  stdinWritable = true,
  neverExits = [],
  knownModels = null,
  retiredModels = {},
  on = {},
  deps = {},
} = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-ask-'));
  const runtimeDir = path.join(tmpDir, 'runtime');
  // A Store build has its runtime beside the app, without the folder an archive is extracted to.
  const extractDir = bundled ? runtimeDir : path.join(runtimeDir, 'extract');
  const suffix = platform === 'win32' ? '.exe' : '';
  fs.mkdirSync(extractDir, { recursive: true });
  if (binary) fs.writeFileSync(path.join(extractDir, `llama-cli${suffix}`), 'cli');
  if (server) fs.writeFileSync(path.join(extractDir, `llama-server${suffix}`), 'server');
  if (cudaMajor === 12) fs.mkdirSync(path.join(tmpDir, 'ai-addons', 'cuda', 'python'), { recursive: true });
  const runtimeArtifact = cudaMajor === 12
    ? { id: 'llama-cpp-v0.3.0-linux-x64-cuda-12.8', acceleration: 'cuda' }
    : { id: `llama-cpp-b13368-${platform}`, platform, acceleration: platform === 'darwin' ? 'metal' : 'cuda', cudaMajor: 13 };

  const h = {
    tmpDir, runtimeDir, runtimeArtifact, trace: [], events: [], requests: [], spawns: [], processes: {},
    generation: 1, setupInFlight: false, quitCommitted: false, computeBusy: false, openSlots: 0,
  };
  fs.mkdirSync(path.join(tmpDir, 'recordings'));
  writeLibrary(h, [{ id: 'm1', title: 'Launch Sync' }, { id: 'm2', title: 'Budget' }]);
  const counts = {};
  /** Notes the step, then runs what the test hung on it. */
  const step = (name, ...args) => {
    counts[name] = (counts[name] || 0) + 1;
    h.trace.push(name);
    const hook = on[`${name}#${counts[name]}`] || on[name];
    return hook ? hook(h, ...args) : undefined;
  };
  const asyncStep = async (name, ...args) => step(name, ...args);

  function createProcess(label) {
    const proc = Object.assign(new EventEmitter(), {
      label, pid: 4000 + h.trace.length, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter(), closed: false,
    });
    proc.on('close', () => { proc.closed = true; });
    proc.kill = () => {};
    h.processes[label] = proc;
    return proc;
  }
  h.createProcess = createProcess;

  function spawnPython(args, options, trackedAs) {
    const twoPhase = args.includes('--two-phase');
    const label = twoPhase ? 'two-phase' : ({ 'history_qa.retrieval': 'retrieval', 'history_qa.search_words': 'words' }[args[1]] || 'runner');
    h.spawns.push({ label, args, env: options.env, trackedAs });
    step(`run:${label}`);
    const proc = createProcess(label);
    const reply = (value) => {
      proc.stdout.emit('data', Buffer.from(`${JSON.stringify(value)}\n`));
    };
    const receive = (data) => {
      if (data === undefined) return;
      const request = JSON.parse(String(data));
      const op = request.op || { retrieval: 'retrieve', words: 'words' }[label] || 'answer';
      if (op === 'abort') {
        h.trace.push(`abort:${label}`);
        return;
      }
      h.requests.push({ op, label, request });
      h.trace.push(`${op}:${label}`);
      setImmediate(() => {
        if (proc.closed) return;
        // A hook takes over the reply, unless it returns 'reply'.
        if (on[op] && on[op](h, proc, request) !== 'reply') return;
        reply({ retrieve: retrieval, words, answer }[op]);
        if (op !== 'retrieve' || label === 'retrieval') proc.emit('close', 0);
      });
    };
    if (stdinWritable || !twoPhase) proc.stdin.write = receive;
    proc.stdin.end = receive;
    return proc;
  }

  const store = createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs });
  const readStatus = (modelId) => ({
    features: {
      summary: {
        status: 'ready',
        setupComplete: true,
        modelId: modelId || MODEL_ID,
        cache: { valid: true, installed: true },
        runtimeCache: { valid: true, runtimeDir, runtimeArtifact },
      },
    },
  });
  const probe = (name, matchedProfile) => async (options) => (
    await step(name, options) || { ...READY_GPU, matchedProfile, profile: matchedProfile }
  );

  const service = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform,
    arch: ARCH[platform],
    distributionMode,
    resourcesPath: path.join(tmpDir, 'resources'),
    baseEnv: {},
    pythonConfig: { backendPath: path.join(tmpDir, 'backend') },
    getBackendModuleArgs: (moduleName, args = []) => ['-m', moduleName, ...args],
    getAiAddonRuntimeOptions: (options) => options || {},
    checkAiAddonSetupStatus: async (options) => await step('eligibility', options) || readStatus(options.summaryModelId),
    getSummaryArtifactForPlatform: (modelId) => ({ id: `artifact-${modelId}`, modelId, ...(inference ? { inference } : {}) }),
    getSummaryRuntimeArtifactForPlatform: () => runtimeArtifact,
    getModelById: (_feature, modelId) => (knownModels && !knownModels.includes(modelId) ? null : { id: modelId, label: `Label ${modelId}` }),
    getRetiredSummaryModelById: (modelId) => retiredModels[modelId] || null,
    getSummaryArtifactPath: (_dir, artifact) => path.join(tmpDir, `${artifact.id}.gguf`),
    getSummaryRuntimeDir: () => path.join(tmpDir, 'default-runtime'),
    getSummaryDeviceMemory: (options) => asyncStep('memory', options),
    ensureSummaryProcessExited: () => asyncStep('exit-wait'),
    buildSummaryRuntimeEnv: (options) => { step('build-env', options); return { RUNTIME_ENV: '1' }; },
    resolveSummaryCudaStatus: probe('cuda13', 'cuda13'),
    resolveCudaStatusForTranscription: probe('cuda12', 'cuda12'),
    verifyLlamaCudaMaps: () => asyncStep('maps'),
    pinnedLinuxServer: {
      runtimeId: runtimeArtifact.id, sha256: createHash('sha256').update('server').digest('hex'), sizeBytes: 6, ...pin,
    },
    historySearchService: {
      getGeneration: () => h.generation,
      ensureSynced: () => asyncStep('sync'),
      enqueueOperation: async (action) => { await step('index-lock'); return action(); },
      retainProcessUntilExit: (proc) => h.trace.push(`retain:${proc.label}`),
      repairBeforeNextSync: () => h.trace.push('repair-index'),
      getIndexPath: () => path.join(tmpDir, 'search', 'index.sqlite'),
    },
    chatThreadStore: {
      ...store,
      async getThread(...args) { await step('get-thread'); return store.getThread(...args); },
      buildThread(...args) { step('create-thread', ...args); return store.buildThread(...args); },
      async updateThreadModel(...args) { await step('update-model', ...args); return store.updateThreadModel(...args); },
      async appendTurn(threadId, turn, options) {
        await step('append-turn', turn);
        return store.appendTurn(threadId, turn, {
          ...options,
          beforeCommit: () => { step('before-commit'); options.beforeCommit(); },
        });
      },
    },
    enqueueAiComputeAction: async (action) => {
      h.openSlots += 1;
      try {
        await step('queue');
        return await action();
      } finally {
        h.trace.push('slot-free');
        h.openSlots -= 1;
      }
    },
    hasPendingAiComputeWork: () => h.computeBusy,
    hasInFlightAiAddonSetup: () => h.setupInFlight,
    isQuitCommitted: () => h.quitCommitted,
    sendToRenderer(channel, payload) {
      h.events.push({ channel, payload });
      step(channel === 'history-qa-progress' ? `>${payload.phase}` : `state:${payload.status}`);
    },
    allocateLoopbackPort: async () => { await step('port'); return 45678; },
    probeServerHealth: async () => await step('health') !== false,
    spawnServerProcess: (_exe, _args, options) => {
      step('run:server');
      h.serverEnv = options.env;
      return createProcess('server');
    },
    spawnTrackedPython: (args, options) => spawnPython(args, options, 'tracked'),
    spawnSummaryPython: (args, options) => spawnPython(args, options, 'summary'),
    collectPythonProcessOutput(proc) {
      const output = { stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr']) proc[name].on('data', (chunk) => { output[name] += String(chunk); });
      return { getStdout: () => output.stdout, getStderr: () => output.stderr, assertStdoutWithinLimit() {} };
    },
    terminateProcessBestEffort: async (proc) => {
      h.trace.push(`kill:${proc ? proc.label : 'nothing'}`);
      if (proc && !neverExits.includes(proc.label)) setImmediate(() => { if (!proc.closed) proc.emit('close', 0); });
    },
    ...deps,
  });
  const handlers = {};
  service.registerIpc({ handle: (channel, listener) => { handlers[channel] = listener; } });
  Object.assign(h, { service, store, handlers, readStatus });

  t.after(() => {
    service.forceKillOnShutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Asks, and waits until the queue slot is free too. Returns `{ result }` or `{ error }`.
   * `alsoWaitFor` returns another question of the test, which may take the slot after this one.
   */
  h.ask = async (options = {}, ipcOptions, { alsoWaitFor } = {}) => {
    // The service's timers do not keep the process alive, and neither do the fakes.
    const keepAlive = setInterval(() => {}, 5);
    let outcome;
    try {
      outcome = { result: await service.askHistory({ question: 'When is launch?', ...options }, ipcOptions) };
    } catch (error) {
      outcome = { error };
    }
    h.trace.push('settled');
    try {
      await alsoWaitFor?.();
      const deadline = Date.now() + 5000;
      while (h.openSlots > 0 && Date.now() < deadline) await nextTurn(); // eslint-disable-line no-await-in-loop
      for (let i = 0; i < 4; i += 1) await nextTurn(); // eslint-disable-line no-await-in-loop
    } finally {
      clearInterval(keepAlive);
    }
    assert.equal(h.openSlots, 0, 'the queue slot was not freed');
    return outcome;
  };
  h.progress = () => h.events.filter((event) => event.channel === 'history-qa-progress').map((event) => event.payload);
  h.readThreads = async () => {
    const threads = await store.listThreads();
    return Promise.all(threads.map((thread) => store.getThread(thread.id)));
  };
  h.requestFor = (op) => h.requests.findLast((entry) => entry.op === op)?.request;
  h.listTempFiles = () => {
    const dir = store.getChatDir();
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')) : [];
  };
  return h;
}

/**
 * One exit of askHistory: what the caller gets, the last progress event, what is in the thread
 * store, the model state, the whole trace, and that nothing is left behind.
 * `threads` is the message count of each stored thread. A new thread is stored with its first
 * answer, so a failed question has an id in its event and nothing in the store.
 */
async function checkExit(h, outcome, {
  error, code, details, cancelled = false, result, threads, event = true,
  state = 'unloaded/initial', trace, eventThread = threads.length > 0 || trace.includes('create-thread'),
}) {
  if (error) {
    assert.equal(outcome.error?.message, error);
    assert.equal(outcome.error.name === 'AbortError', cancelled);
    assert.equal(outcome.error.code, cancelled ? HISTORY_QA_CANCEL_CODE : code);
    assert.deepEqual(outcome.error.details, details);
  } else {
    assert.equal(outcome.error, undefined);
    assert.equal(outcome.result.status, result);
  }
  const stored = await h.readThreads();
  assert.deepEqual(stored.map((thread) => thread.messages.length), threads);
  const ends = h.progress().filter((payload) => ['completed', 'cancelled', 'error'].includes(payload.phase));
  const threadId = eventThread ? (stored[0]?.id || ends[0]?.threadId) : null;
  const expectedEvent = error
    ? {
      threadId,
      phase: cancelled ? 'cancelled' : 'error',
      message: cancelled ? STOPPED : error,
      ...(code ? { errorCode: code } : {}),
      ...(details ? { errorDetails: details } : {}),
    }
    : { threadId, phase: 'completed', message: 'Done.', percent: 100 };
  assert.deepEqual(ends, event ? [expectedEvent] : []);
  const model = h.service.getModelState();
  assert.equal(`${model.status}/${model.reason}`, state);
  assert.deepEqual(h.trace, trace.split(/\s+/).filter(Boolean));
  assert.deepEqual(h.service.cancelActiveQuestion(), { canceled: false }, 'the question is still active');
  assert.deepEqual(h.listTempFiles(), []);
}

module.exports = {
  ANSWERED, EVIDENCE, MODEL_ID, RECORDING_CHANGED, RETRIEVED, SETUP_RUNNING, STOPPED, cancel, changeOther, changeUsed, checkExit, createChatHarness, fail, nextTurn,
  readLibrary, writeLibrary,
};
