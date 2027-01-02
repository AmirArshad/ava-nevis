'use strict';

// Set-up and validation requests of both engines: refusals, options passed on, progress and clean-up.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { registerEngineSetupIpc } = require('../../src/main/transcription/engine-setup-ipc');
const { downloadKept } = require('../../src/ai-addon/download-parts');
const catalog = require('../../src/main/qwen3-asr-catalog');
const { describeEngineError } = require('../../src/renderer/transcription-error-helpers');

const SETUP = 'setup-transcription-engine';
const CHECK = 'validate-transcription-engine';
const QWEN = 'qwen3-asr';
const MODEL_ID = catalog.QWEN3_ASR_DEFAULT_MODEL_ID;
const modelFile = (modelId) => path.join('model-folder', ...catalog.getQwen3AsrModelSpec(modelId).files[0].path.split('/'));
const READY_CHECK = { ok: true, modelId: MODEL_ID, device: 'cpu', modelDir: 'model-folder', executablePath: 'program' };
const fail = (message, code) => { throw Object.assign(new Error(message), code ? { code } : {}); };

/** The handlers on fake engines. `points[step]` hooks a step and may return what it answers. */
function createHandlers({ store = false, points = {}, overrides = {} } = {}) {
  const handlers = {};
  const log = [];
  const calls = {};
  const controllers = new Map();
  const snapshots = new Map();
  const job = {
    quitting: false,
    cancel() { for (const controller of controllers.values()) controller.abort(); },
    quit() { job.quitting = true; },
    snapshot() {
      const [[id, { operationId, startedAt, updatedAt, ...rest }]] = snapshots;
      assert.deepEqual([operationId, updatedAt >= startedAt, controllers.has(id)], [id, true, true]);
      return rest;
    },
  };
  const step = async (name, detail) => {
    log.push(name);
    if (detail !== undefined) (calls[name] ||= []).push(detail);
    return points[name] ? points[name](job, detail) : undefined;
  };
  const registerProcess = () => {};
  registerEngineSetupIpc({ handle: (channel, handler) => { handlers[channel] = handler; } }, {
    QWEN3_ASR_STORE_DISABLED_REASON: 'Not in Store builds.',
    app: { getPath: () => 'user-data' }, path, fs, os: { totalmem: () => 16, freemem: () => 8 },
    enqueueGpuResourceAction: async (action) => { await step('GPU slot'); return action(); },
    enqueueAiComputeAction: async (action) => { await step('compute slot'); return action(); },
    runWallClockComputeAction: async ({ timeoutMs, label, terminateProcess, action }) => {
      assert.equal(terminateProcess, terminateProcessBestEffort);
      log.push(`run ${label}, ${timeoutMs / 60000} min`);
      return action(registerProcess);
    },
    terminateProcessBestEffort,
    sendToRenderer: (channel, { operationId, ...payload }) => {
      assert.equal(channel, 'transcription-engine-setup-progress');
      assert.equal(typeof operationId, 'string');
      log.push(payload);
    },
    assertTrustedRendererSender: (event) => { if (event !== 'trusted') throw new Error('untrusted sender'); },
    isQuitCommitted: () => job.quitting,
    isStoreDistributionMode: () => store,
    distributionMode: store ? 'store' : 'direct',
    parakeetSetupControllers: controllers, parakeetSetupSnapshots: snapshots,
    invalidateParakeetProbeCache: () => { log.push('forget probes'); },
    parakeetTargetOptions: (options) => ({ target: options }),
    createQwen3AsrError: (message, code) => Object.assign(new Error(message), { code }),
    detectHasCuda13: async (options) => { await step('GPU check', options); return true; },
    resolveCpuAvx2Support: async () => { await step('CPU check'); return true; },
    resolveDefaultQwen3AsrDeviceSync: ({ hasCuda13, cpuSupportsAvx2 }) => `best of ${hasCuda13}/${cpuSupportsAvx2}`,
    resolveQwen3AsrModelFilePath: (modelDir, spec) => path.join(modelDir, ...spec.files[0].path.split('/')),
    getQwen3AsrEngineStatus: async (options) => (await step('read status', options)) || { status: 'installed', runtimeId: 'runtime', device: 'cpu', modelId: 'from status' },
    runQwen3AsrBootstrapValidate: async (options) => { await step('try the program', options); return { tried: true }; },
    setupQwen3AsrImplementation: async (options) => step('set up', options),
    setupParakeetImplementation: async (options) => step('set up', options),
    validateQwen3AsrImplementation: async (options) => {
      const found = await step('check files', options);
      return found === undefined ? READY_CHECK : found;
    },
    validateParakeetImplementation: async (options) => step('check files', options),
    languageDetector: { addTo: (status) => status, install: async (options) => step('add the language check', options), removeWhenUnused() { log.push('language check no longer needed?'); } },
    ...overrides,
  });
  const invoke = async (channel, options, event = 'trusted') => {
    const reply = await handlers[channel](event, options);
    assert.deepEqual([controllers.size, snapshots.size], [0, 0], 'the operation is still registered');
    const { operationId, ...rest } = reply;
    return operationId === undefined ? rest : { ...rest, named: typeof operationId === 'string' };
  };
  return { handlers, invoke, log, calls, job, controllers, snapshots, registerProcess, phases: () => log.map((entry) => entry.phase || entry) };
}
const terminateProcessBestEffort = () => {};

test('set-up and validation refuse a stranger, Quit, Store builds and a second operation', async () => {
  for (const [channel, word] of [[SETUP, 'setup'], [CHECK, 'validation']]) {
    const { handlers } = createHandlers();
    await assert.rejects(handlers[channel]('stranger', { engine: QWEN }), /untrusted sender/);
    for (const [engine, store, act, expected] of [
      [QWEN, true, () => {}, { ok: false, engine: QWEN, code: 'STORE_RUNTIME_DOWNLOAD_DISABLED', message: 'Not in Store builds.' }],
      [QWEN, false, (h) => h.job.quit(), { ok: false, engine: QWEN, code: 'QUIT_IN_PROGRESS', message: `Qwen3-ASR ${word} was skipped because the app is quitting.` }],
      [QWEN, false, (h) => h.controllers.set('other', {}), { ok: false, engine: QWEN, code: 'QWEN3_ASR_SETUP_BUSY',
        message: 'A transcription engine setup or check is already in progress. Wait for that to finish, then try again.' }],
      ['parakeet', false, (h) => h.job.quit(), { ok: false, code: 'QUIT_IN_PROGRESS', message: `Parakeet ${word} was skipped because the app is quitting.` }],
      ['parakeet', false, (h) => h.controllers.set('other', {}), { ok: false, code: 'PARAKEET_SETUP_BUSY',
        message: 'A transcription engine setup or check is already in progress. Wait for that to finish, then try again.' }],
      ['whisper', false, () => {}, { ok: false, code: 'UNKNOWN_ENGINE', message: 'Unknown transcription engine.' }],
    ]) {
      const harness = createHandlers({ store });
      act(harness);
      assert.deepEqual(await harness.handlers[channel]('trusted', { engine }), expected, `${channel} ${engine} ${expected.code}`);
      assert.deepEqual(harness.log, []);
    }
    for (const options of [undefined, null, 'parakeet', 0]) assert.equal((await handlers[channel]('trusted', options)).code, 'UNKNOWN_ENGINE');
  }
});

test('Qwen3-ASR set-up passes the request on and reports the new status', async () => {
  const snapshot = { id: `${QWEN}:${MODEL_ID}`, source: QWEN, feature: QWEN, engine: QWEN, modelId: MODEL_ID, operation: 'install',
    phase: 'downloading', status: 'active', downloadedBytes: 0, totalBytes: 0, percent: 0, speedBytesPerSec: null, etaSeconds: null, cancellable: true };
  let seen;
  const harness = createHandlers({ points: { 'GPU check': (job) => { seen = job.snapshot(); } } });
  const reply = await harness.invoke(SETUP, { engine: QWEN });
  assert.deepEqual(seen, snapshot);
  assert.deepEqual(harness.log, ['GPU check', 'CPU check', 'set up', 'add the language check', 'read status',
    { engine: QWEN, modelId: MODEL_ID, operation: 'install', phase: 'completed', downloadedBytes: 0, totalBytes: 0, percent: 100, status: 'installed' }]);
  assert.deepEqual(reply, { status: 'installed', runtimeId: 'runtime', device: 'cpu', modelId: MODEL_ID, ok: true, named: true });
  assert.equal(harness.calls['GPU check'][0].allowLiveProbe, true);
  const [{ operationId, cancelSignal, isQuitCommitted, runSmokeValidation, runPromotion, onProgress, ...options }] = harness.calls['set up'];
  assert.deepEqual(options, { userDataDir: 'user-data', modelId: MODEL_ID, device: 'best of true/true', platform: process.platform, arch: process.arch,
    totalRamBytes: 16, freeRamBytes: 8, cpuSupportsAvx2: true, hasCuda13: true, distributionMode: 'direct', downloader: downloadKept, fsModule: fs });
  assert.equal(cancelSignal, harness.calls['GPU check'][0].cancelSignal);
  assert.deepEqual([operationId, isQuitCommitted, runSmokeValidation, runPromotion, onProgress].map((value) => typeof value),
    ['string', 'function', 'function', 'function', 'function']);
  assert.deepEqual(harness.calls['read status'], [{ modelId: MODEL_ID, device: null, includeStorage: true }]);
});

test('Qwen3-ASR set-up prefers what was installed over what was asked for', async () => {
  const installed = { modelId: 'installed model', runtimeId: 'installed runtime', device: 'cuda' };
  for (const [asked, returned, status, passed, read, reply, last] of [
    [{ modelId: ' asked model ', device: ' cuda ', operation: 'repair' }, undefined, {}, ['asked model', 'cuda', 'repair'], ['asked model', 'cuda'],
      ['asked model', undefined, undefined], 'ready'],
    [{ modelId: 'asked model', device: 'cpu', repair: true }, installed, { status: 'ok', runtimeId: 'r', device: 'cpu' }, ['asked model', 'cpu', 'repair'],
      ['installed model', 'cuda'], ['installed model', 'installed runtime', 'cuda'], 'ok'],
    [{ modelId: ' ', device: ' ', repair: 'yes' }, undefined, { runtimeId: 'r', device: 'cpu' }, [MODEL_ID, 'best of true/true', 'install'], [MODEL_ID, null],
      [MODEL_ID, 'r', 'cpu'], 'ready'],
    [{ modelId: 7, device: 7 }, undefined, {}, [MODEL_ID, 'best of true/true', 'install'], [MODEL_ID, null], [MODEL_ID, undefined, undefined], 'ready'],
  ]) {
    let operation;
    const harness = createHandlers({ points: { 'set up': (job) => { operation = job.snapshot().operation; return returned; }, 'read status': () => status } });
    const answer = await harness.invoke(SETUP, { engine: QWEN, ...asked });
    const [setup] = harness.calls['set up'];
    assert.deepEqual([setup.modelId, setup.device, operation], passed);
    assert.deepEqual([harness.calls['read status'][0].modelId, harness.calls['read status'][0].device], read);
    assert.deepEqual([answer.modelId, answer.runtimeId, answer.device], reply);
    const done = harness.log.at(-1);
    assert.deepEqual([done.phase, done.modelId, done.status], ['completed', reply[0], last]);
  }
  const bare = createHandlers({ overrides: { os: {} } });
  await bare.invoke(SETUP, { engine: QWEN });
  assert.deepEqual([bare.calls['set up'][0].totalRamBytes, bare.calls['set up'][0].freeRamBytes], [null, null]);
});

test('Qwen3-ASR set-up forwards progress, except the last step', async () => {
  const harness = createHandlers({ points: { 'set up': (job, { onProgress }) => {
    for (const progress of [null, undefined, { phase: 'ready' }, {}, { phase: 'extracting', modelId: 'other', downloadedBytes: 5, totalBytes: 10,
      speedBytesPerSec: 2.4, etaSeconds: 1.6, message: 'Unpacking' }, { phase: 'verifying', percent: 72 }]) onProgress(progress);
  } } });
  await harness.invoke(SETUP, { engine: QWEN });
  const base = { engine: QWEN, modelId: MODEL_ID, operation: 'install', downloadedBytes: 0, totalBytes: 0 };
  assert.deepEqual(harness.log.slice(3, -3), [
    { ...base, phase: 'downloading', percent: 0 },
    { ...base, modelId: 'other', phase: 'extracting', downloadedBytes: 5, totalBytes: 10, percent: 50, speedBytesPerSec: 2, etaSeconds: 2, message: 'Unpacking' },
    { ...base, phase: 'verifying', percent: 72 },
  ]);
});

test('Qwen3-ASR set-up tries the program in its own time limit and installs in the GPU slot', async () => {
  const waited = [];
  const act = async (job, { runSmokeValidation, runPromotion, cancelSignal }) => {
    assert.deepEqual(await runSmokeValidation({ modelDir: 'model-folder', executablePath: 'program', modelId: MODEL_ID, device: 'cpu', cancelSignal }), { tried: true });
    assert.equal(await runPromotion({ cancelSignal, onWaiting: () => waited.push('waiting'), action: async () => 'installed' }), 'installed');
    assert.equal(await runPromotion({ cancelSignal, action: async () => 'again' }), 'again');
  };
  const harness = createHandlers({ points: { 'set up': act } });
  assert.equal((await harness.invoke(SETUP, { engine: QWEN })).ok, true);
  assert.deepEqual(harness.log.slice(2, 7), ['set up', 'run Qwen3-ASR setup validation, 15 min', 'try the program', 'GPU slot', 'GPU slot']);
  assert.deepEqual(waited, ['waiting']);
  const [{ cancelSignal, ...tried }] = harness.calls['try the program'];
  assert.deepEqual(tried, { runtimeBin: 'program', modelPath: modelFile(MODEL_ID), modelId: MODEL_ID, device: 'cpu', registerProcess: harness.registerProcess });
  assert.equal(cancelSignal, harness.calls['set up'][0].cancelSignal);
  const shared = createHandlers({ points: { 'set up': act }, overrides: { enqueueGpuResourceAction: undefined } });
  await shared.invoke(SETUP, { engine: QWEN });
  assert.equal(shared.log.filter((entry) => entry === 'compute slot').length, 2);
});

test('installing is refused after a cancel or Quit, before and after the wait for the slot', async () => {
  const texts = { cancel: ['was canceled.', 'AI_ADDON_SETUP_CANCELLED'], quit: ['was skipped because the app is quitting.', 'QUIT_IN_PROGRESS'] };
  for (const [way, [text, code]] of Object.entries(texts)) {
    for (const late of [false, true]) {
      let installed = false;
      const waiting = [];
      const install = (run) => (job, options) => {
        if (!late) job[way]();
        return options[run]({ cancelSignal: options.cancelSignal, onWaiting: () => waiting.push(1), action: async () => { installed = true; } });
      };
      const harness = createHandlers({ points: { 'set up': install('runPromotion'), 'GPU slot': (job) => { if (late) job[way](); } } });
      const { message, ...reply } = await harness.invoke(SETUP, { engine: QWEN });
      assert.deepEqual([message, reply.code, installed, waiting.length], [`Qwen3-ASR setup ${text}`, code, false, late ? 1 : 0], `${way} ${late}`);
      const parakeet = createHandlers({ points: { 'set up': install('runValidationAndPromotion'),
        'GPU slot': (job) => { if (late) job[way](); } } });
      const refused = await parakeet.invoke(SETUP, { engine: 'parakeet' });
      assert.deepEqual([refused.message, refused.code, installed], [`Parakeet setup ${text}`, code, false], `${way} ${late}`);
    }
  }
});

test('Parakeet set-up passes the request on, reports progress and forgets old probes', async () => {
  let seen;
  const waited = [];
  const harness = createHandlers({ points: { 'set up': async (job, options) => {
    seen = job.snapshot();
    options.emitProgress({ phase: 'downloading' });
    options.emitProgress({ phase: 'verifying', downloadedBytes: 5, totalBytes: 10, speedBytesPerSec: 2.4, etaSeconds: 1.6 });
    const install = { cancelSignal: options.cancelSignal, action: async () => 'installed' };
    assert.equal(await options.runValidationAndPromotion({ ...install, onWaiting: () => waited.push('waiting') }), 'installed');
    assert.equal(await options.runValidationAndPromotion(install), 'installed');
    return { status: 'installed', extra: 1 };
  } } });
  const asked = { engine: 'parakeet', operation: 'repair' };
  const base = { operation: 'repair', downloadedBytes: 0, totalBytes: 0 };
  const wait = 'GPU slot';
  assert.deepEqual(await harness.invoke(SETUP, asked), { status: 'installed', extra: 1, named: true });
  assert.deepEqual(seen, { id: 'parakeet', source: 'parakeet', operation: 'repair', phase: 'downloading', status: 'active', downloadedBytes: 0,
    totalBytes: 0, speedBytesPerSec: null, etaSeconds: null, cancellable: true });
  assert.deepEqual(harness.log, ['forget probes', 'set up', { ...base, phase: 'downloading' },
    { ...base, phase: 'verifying', downloadedBytes: 5, totalBytes: 10, speedBytesPerSec: 2, etaSeconds: 2 }, wait, wait, 'add the language check',
    { ...base, phase: 'completed', status: 'installed' }, 'forget probes']);
  assert.deepEqual(waited, ['waiting']);
  const { target, operation, downloader, cancelSignal, ...rest } = harness.calls['set up'][0];
  assert.deepEqual([target, operation, downloader, cancelSignal.aborted], [asked, 'repair', downloadKept, false]);
  assert.deepEqual(Object.entries(rest).map(([name, value]) => [name, typeof value]), [['operationId', 'string'], ['emitProgress', 'function'],
    ['materializeRuntime', 'function'], ['probeDevice', 'function'], ['checkDeviceEligibility', 'function'], ['isQuitCommitted', 'function'],
    ['runValidationAndPromotion', 'function']]);
  const plain = createHandlers();
  assert.deepEqual(await plain.invoke(SETUP, { engine: 'parakeet', operation: 'other' }), { named: true });
  assert.deepEqual([plain.calls['set up'][0].operation, plain.log.at(-2).status], ['install', 'ready']);
});

test('the download that a person accepted reaches Parakeet set-up, and its question comes back with the facts', async () => {
  for (const [sent, passed] of [
    [{ model: 5, vad: 2, other: 9 }, { model: 5, vad: 2 }], [{ model: 5 }, { model: 5, vad: undefined }],
    [true, undefined], [null, undefined], [undefined, undefined],
  ]) {
    const harness = createHandlers();
    await harness.invoke(SETUP, { engine: 'parakeet', operation: 'repair', acceptedDownload: sent });
    assert.deepEqual(harness.calls['set up'][0].acceptedDownload, passed);
  }
  const downloadFacts = { totalBytes: 5, upperBound: false, parts: [] };
  const code = 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED';
  const asking = createHandlers({ points: { 'set up': () => { throw Object.assign(new Error('More files.'), { code, downloadFacts }); } } });
  assert.deepEqual(await asking.invoke(SETUP, { engine: 'parakeet', operation: 'repair' }),
    { ok: false, code, message: 'More files.', downloadFacts, named: true });
  assert.equal(asking.log.at(-2).phase, 'cancelled', 'a question is no failure, so the downloads list keeps none');
});

test('Qwen3-ASR validation checks the files, then the program, and reports the status', async () => {
  const wait = 'GPU slot';
  let seen;
  const harness = createHandlers({ points: { [wait]: (job) => { seen = job.snapshot(); } } });
  const reply = await harness.invoke(CHECK, { engine: QWEN });
  const base = { engine: QWEN, modelId: MODEL_ID, operation: 'validate', downloadedBytes: 0, totalBytes: 0 };
  const waiting = { ...base, phase: 'waiting-for-validation', percent: 0 };
  assert.deepEqual(harness.log, [waiting, wait, { ...base, phase: 'validating', percent: 50 }, 'GPU check', 'CPU check', 'check files',
    'run Qwen3-ASR validation, 15 min', 'try the program', 'read status', { ...base, phase: 'completed', percent: 100, status: 'installed' }]);
  assert.deepEqual(seen, { id: `${QWEN}:${MODEL_ID}`, source: QWEN, feature: QWEN, engine: QWEN, modelId: MODEL_ID, operation: 'validate',
    phase: 'waiting-for-validation', status: 'active', downloadedBytes: 0, totalBytes: 0, percent: 0, speedBytesPerSec: null, etaSeconds: null, cancellable: true });
  assert.deepEqual(reply, { status: 'installed', runtimeId: 'runtime', device: 'cpu', modelId: 'from status', ok: true, validation: { tried: true }, named: true });
  const [{ cancelSignal, ...checked }] = harness.calls['check files'];
  assert.deepEqual(checked, { userDataDir: 'user-data', modelId: MODEL_ID, device: 'best of true/true', platform: process.platform, arch: process.arch,
    cpuSupportsAvx2: true, hasCuda13: true, distributionMode: 'direct', fsModule: fs });
  const [{ allowLiveProbe, cancelSignal: gpuSignal }] = harness.calls['GPU check'];
  const [{ cancelSignal: programSignal, ...tried }] = harness.calls['try the program'];
  assert.deepEqual([allowLiveProbe, gpuSignal === cancelSignal, programSignal === cancelSignal], [true, true, true]);
  assert.deepEqual(tried, { runtimeBin: 'program', modelPath: modelFile(MODEL_ID), modelId: MODEL_ID, device: 'cpu', registerProcess: harness.registerProcess });
});

test('Qwen3-ASR validation prefers what the check found over what was asked for', async () => {
  const bare = { ok: true, modelDir: 'model-folder', executablePath: 'program' };
  const other = catalog.listQwen3AsrModelSpecs().map((spec) => spec.id).find((id) => id !== MODEL_ID);
  for (const [asked, found, checked, tried, read] of [
    [{ modelId: ` ${other} `, device: ' cuda ' }, bare, [other, 'cuda'], [other, 'cuda'], [other, 'cuda']],
    [{ modelId: other, device: 'cuda' }, READY_CHECK, [other, 'cuda'], [MODEL_ID, 'cpu'], [MODEL_ID, 'cpu']],
    [{ modelId: ' ', device: ' ' }, bare, [MODEL_ID, 'best of true/true'], [MODEL_ID, 'cpu'], [MODEL_ID, null]],
    [{ modelId: 7, device: 7 }, bare, [MODEL_ID, 'best of true/true'], [MODEL_ID, 'cpu'], [MODEL_ID, null]],
  ]) {
    const harness = createHandlers({ points: { 'check files': () => found, 'read status': () => ({}) } });
    assert.equal((await harness.invoke(CHECK, { engine: QWEN, ...asked })).ok, true);
    assert.deepEqual([['check files', checked], ['try the program', tried], ['read status', read]].map(([name]) => {
      const [{ modelId, device }] = harness.calls[name];
      return [modelId, device];
    }), [checked, tried, read]);
    assert.equal(harness.calls['try the program'][0].modelPath, modelFile(tried[0]));
    assert.deepEqual([harness.log.at(-1).modelId, harness.log.at(-1).status], [read[0], 'ready']);
  }
});

test('Qwen3-ASR validation refuses missing files and a cancel or Quit at each step', async () => {
  const wait = 'GPU slot';
  const cancelled = ['cancelled', 'AI_ADDON_SETUP_CANCELLED', 'Qwen3-ASR validation was canceled.'];
  const quit = ['error', 'QUIT_IN_PROGRESS', 'Qwen3-ASR validation was skipped because the app is quitting.'];
  for (const [point, hook, [phase, code, message], last] of [
    ['check files', () => null, ['error', 'QWEN3_ASR_ARTIFACT_INVALID', 'Qwen3-ASR validation failed.'], 'check files'],
    ['check files', () => ({ ok: false }), ['error', 'QWEN3_ASR_ARTIFACT_INVALID', 'Qwen3-ASR validation failed.'], 'check files'],
    ['check files', () => ({ ok: false, message: 'gone', code: 'E' }), ['error', 'E', 'gone'], 'check files'],
    [wait, (job) => job.cancel(), cancelled, wait], [wait, (job) => job.quit(), quit, wait],
    ['check files', (job) => job.cancel(), cancelled, 'check files'], ['check files', (job) => job.quit(), quit, 'check files'],
  ]) {
    const harness = createHandlers({ points: { [point]: hook } });
    assert.deepEqual(await harness.invoke(CHECK, { engine: QWEN }), { ok: false, engine: QWEN, modelId: MODEL_ID, code, message, named: true });
    assert.equal(harness.log.at(-2), last);
    assert.deepEqual([harness.log.at(-1).phase, harness.log.at(-1).code, harness.log.at(-1).message], [phase, code, message]);
  }
});

test('Parakeet validation runs in the GPU slot and reports the status', async () => {
  const wait = 'GPU slot';
  let seen;
  const harness = createHandlers({ points: { [wait]: (job) => { seen = job.snapshot(); }, 'check files': () => ({ status: 'installed', extra: 1 }) } });
  const base = { operation: 'validate', downloadedBytes: 0, totalBytes: 0 };
  const waiting = { ...base, phase: 'waiting-for-validation' };
  assert.deepEqual(await harness.invoke(CHECK, { engine: 'parakeet' }), { status: 'installed', extra: 1, named: true });
  assert.deepEqual(harness.log, ['forget probes', waiting, wait, { ...base, phase: 'validating' }, 'check files',
    { ...base, phase: 'completed', status: 'installed' }, 'forget probes']);
  assert.deepEqual(seen, { id: 'parakeet', source: 'parakeet', operation: 'validate', phase: 'waiting-for-validation', status: 'active', downloadedBytes: 0,
    totalBytes: 0, speedBytesPerSec: null, etaSeconds: null, cancellable: true });
  const { target, cancelSignal, probeDevice, isQuitCommitted, ...rest } = harness.calls['check files'][0];
  assert.deepEqual([target, cancelSignal.aborted, typeof probeDevice, typeof isQuitCommitted, rest], [{ engine: 'parakeet' }, false, 'function', 'function', {}]);
  const plain = createHandlers();
  await plain.invoke(CHECK, { engine: 'parakeet' });
  assert.equal(plain.log.at(-2).status, 'ready');
  for (const [way, code, message] of [['cancel', 'AI_ADDON_SETUP_CANCELLED', 'Parakeet validation was canceled.'],
    ['quit', 'QUIT_IN_PROGRESS', 'Parakeet validation was skipped because the app is quitting.']]) {
    const stopped = createHandlers({ points: { [wait]: (job) => { job[way](); } } });
    assert.deepEqual(await stopped.invoke(CHECK, { engine: 'parakeet' }), { ok: false, code, message, named: true });
    assert.equal(stopped.log.includes('check files'), false);
  }
});

test('a failure is reported as an error or a cancel, with its code', async () => {
  const cancelThenFail = (job) => { job.cancel(); fail('stopped'); };
  for (const [channel, engine, point, missing, cancelCode] of [
    [SETUP, QWEN, 'set up', 'QWEN3_ASR_ARTIFACT_INVALID', 'QWEN3_ASR_SETUP_CANCELLED'],
    [CHECK, QWEN, 'check files', 'QWEN3_ASR_RUNTIME_INVALID', 'QWEN3_ASR_SETUP_CANCELLED'],
    [SETUP, 'parakeet', 'set up', 'PARAKEET_ARTIFACT_INVALID', 'PARAKEET_SETUP_CANCELLED'],
    [CHECK, 'parakeet', 'check files', 'PARAKEET_ARTIFACT_INVALID', 'PARAKEET_SETUP_CANCELLED'],
  ]) {
    for (const [name, hook, phase, code] of [
      ['without a code', () => fail('stopped'), 'error', missing], ['with a code', () => fail('stopped', 'E'), 'error', 'E'],
      // Whatever a cancel made fail, the event and the reply carry the one cancel code.
      ['cancelled by the engine code', () => fail('stopped', cancelCode), 'cancelled', 'AI_ADDON_SETUP_CANCELLED'],
      ['cancelled by the shared code', () => fail('stopped', 'AI_ADDON_SETUP_CANCELLED'), 'cancelled', 'AI_ADDON_SETUP_CANCELLED'],
      ['cancelled, with another code', (job) => { job.cancel(); fail('stopped', 'E'); }, 'cancelled', 'AI_ADDON_SETUP_CANCELLED'],
      ['cancelled without a code', cancelThenFail, 'cancelled', 'AI_ADDON_SETUP_CANCELLED'],
    ]) {
      const harness = createHandlers({ points: { [point]: hook } });
      const reply = await harness.invoke(channel, { engine });
      const label = `${channel} ${engine} ${name}`;
      assert.deepEqual(reply, { ok: false, ...(engine === QWEN ? { engine, modelId: MODEL_ID } : {}), code, message: 'stopped', named: true }, label);
      const event = harness.log.filter((entry) => entry.phase).at(-1);
      assert.deepEqual([event.phase, event.code, event.message, event.modelId], [phase, code, 'stopped', engine === QWEN ? MODEL_ID : undefined], label);
      assert.equal(harness.log.at(-1), engine === QWEN ? event : 'forget probes', label);
    }
  }
});

test('a cancel answers at once while other AI work holds the slot, and nothing runs when the slot is free', async () => {
  const install = (run) => async (job, options) => options[run]({ cancelSignal: options.cancelSignal, action: async () => { throw new Error('installed after a cancel'); } });
  for (const [channel, engine, points] of [
    [SETUP, QWEN, { 'set up': install('runPromotion') }], [SETUP, 'parakeet', { 'set up': install('runValidationAndPromotion') }],
    [CHECK, QWEN, {}], [CHECK, 'parakeet', {}],
  ]) {
    let freeSlot;
    const busy = new Promise((resolve) => { freeSlot = resolve; });
    const harness = createHandlers({ points: { ...points, 'GPU slot': () => busy } });
    const answer = harness.handlers[channel]('trusted', { engine });
    await new Promise(setImmediate);
    assert.equal(harness.log.at(-1), 'GPU slot', `${channel} ${engine} waits for the running job only`);
    await harness.handlers['cancel-transcription-engine-setup']('trusted', { engine });
    const late = new Promise((resolve) => { setTimeout(resolve, 200, { code: 'still waiting' }); });
    assert.equal((await Promise.race([answer, late])).code, 'AI_ADDON_SETUP_CANCELLED', `${channel} ${engine}`);
    const settled = harness.log.length;
    freeSlot();
    await new Promise(setImmediate);
    assert.equal(harness.log.length, settled);
  }
});

test('a Parakeet device check that hangs is stopped and ends with an error', async () => {
  const { runWallClockComputeAction } = require('../../src/main-process/compute-timeout-helpers');
  const { EventEmitter } = require('node:events');
  for (const channel of [SETUP, CHECK]) {
    const children = [];
    const limits = [];
    const probe = (job, options) => options.probeDevice({ runtimeDir: 'runtime', expectedDevice: 'cpu', cancelSignal: options.cancelSignal });
    const harness = createHandlers({ points: { 'set up': probe, 'check files': probe }, overrides: {
      pythonConfig: { pythonExe: 'python', backendPath: 'backend' },
      getBackendModuleArgs: (name, args) => [name, ...args],
      resolveParakeetBundledSitePackages: () => null,
      getParakeetSystemCudaDirs: async () => [],
      requiresStoreParakeetCuda: () => false,
      spawnParakeetPython: () => {},
      spawnParakeetWithStoreCache: () => {
        const child = Object.assign(new EventEmitter(), { exitCode: null, kill: () => {} });
        children.push(child);
        return child;
      },
      terminateProcessBestEffort: async (child) => { child.exitCode = 1; child.emit('close', 1); },
      runWallClockComputeAction: (options) => { limits.push(options.timeoutMs); return runWallClockComputeAction({ ...options, timeoutMs: 20 }); },
    } });
    const reply = await harness.invoke(channel, { engine: 'parakeet' });
    assert.deepEqual([reply.ok, reply.code, children.length, children[0].exitCode, limits], [false, 'PARAKEET_RUNTIME_INVALID', 1, 1, [15 * 60 * 1000]]);
    assert.match(reply.message, /^The Parakeet device check timed out/);
  }
});

test('on Windows a GPU that could not be verified is not called too old, and one that is too old still is', async () => {
  const refuse = async (driver) => {
    const { invoke } = createHandlers({ overrides: {
      getSystemCudaStatus: async () => ({ driver: { available: true, driverVersion: '590.00', ...driver } }),
      setupParakeetImplementation: async ({ checkDeviceEligibility }) => checkDeviceEligibility({ device: 'cuda', platform: 'win32', arch: 'x64' }),
    } });
    const reply = await invoke(SETUP, { engine: 'parakeet', device: 'cuda' });
    assert.equal(reply.code, 'PARAKEET_GPU_UNAVAILABLE');
    return describeEngineError(reply, { platform: 'win32', isStoreBuild: false }).message;
  };
  assert.equal(await refuse({ gpuName: 'RTX 4090', computeCapability: null }),
    'Parakeet v3 was not set up. Couldn’t check the NVIDIA card. Restart your computer and try again. You can also switch to processor in Settings > Transcription.');
  assert.match(await refuse({ gpuName: 'GTX 1080', computeCapability: '6.1' }), /It needs a GTX 16, RTX 20 or newer NVIDIA card \(Turing or newer\)\./);
});

test('a set-up without space says how much it needs and how much is free', async () => {
  const full = () => { throw Object.assign(new Error('Not enough free disk space.'), { code: 'INSUFFICIENT_DISK_SPACE', requiredBytes: 900, availableBytes: 8 }); };
  for (const request of [{ engine: QWEN }, { engine: 'parakeet' }]) {
    const { invoke } = createHandlers({ points: { 'set up': full } });
    const answer = await invoke(SETUP, request);
    assert.deepEqual([answer.ok, answer.requiredBytes, answer.availableBytes], [false, 900, 8], request.engine);
  }
});

test('a set-up that ended is reported, and one that was paused, refused or asks the person is not', async () => {
  for (const [options, act, expected] of [
    [{ engine: QWEN, modelId: MODEL_ID }, () => {}, [['download', { id: `${QWEN}:${MODEL_ID}`, failed: false }]]],
    [{ engine: QWEN }, () => fail('broken file', 'QWEN3_ASR_ARTIFACT_INVALID'), [['download', { id: QWEN, failed: true }]]],
    [{ engine: QWEN }, (job) => { job.cancel(); fail('stopped'); }, []],
    [{ engine: 'parakeet' }, () => fail('the model grew', 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED'), []],
    [{ engine: 'whisper' }, () => {}, []],
  ]) {
    const reported = [];
    const harness = createHandlers({ points: { 'set up': act }, overrides: { reportWork: (...args) => reported.push(args) } });
    await harness.invoke(SETUP, options);
    await harness.invoke(CHECK, options);
    assert.deepEqual(reported, expected);
  }
});

test('the computer stays awake from the start of a set-up to its end, also when it is paused or fails', async () => {
  for (const [engine, act, expected] of [
    [QWEN, () => {}, 'completed'],
    [QWEN, (job) => { job.cancel(); fail('stopped'); }, 'cancelled'],
    ['parakeet', () => fail('broken file', 'PARAKEET_ARTIFACT_INVALID'), 'error'],
  ]) {
    let held = 0;
    let heldDuring = null;
    const harness = createHandlers({
      points: { 'set up': async (job) => { await null; heldDuring = held; return act(job); } },
      overrides: { keepAwake: (work) => { held += 1; return work.finally(() => { held -= 1; }); } },
    });
    await harness.invoke(SETUP, { engine });
    assert.deepEqual([heldDuring, held], [1, 0]);
    assert.ok(harness.phases().includes(expected));
  }
});

test('Parakeet removal skips deletion if the app starts quitting while stopping background work', async (t) => {
  const { ADAPTERS, getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
  const { modelDir } = require('../../src/main/parakeet-setup');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-parakeet-remove-quit-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const spec = getAdapterSpec(ADAPTERS.LINUX_CPU);
  const installedModelDir = modelDir(tmpDir, spec.artifactRevision, spec.executionPrecision);
  fs.mkdirSync(installedModelDir, { recursive: true });
  const markerFile = path.join(installedModelDir, 'model.onnx');
  fs.writeFileSync(markerFile, 'weights');

  let stopCalled = false;
  let targetOptionsCalled = false;
  let hasPendingWorkCalled = false;
  let languageCleanupCalled = false;
  const harness = createHandlers({
    overrides: {
      stopBackgroundComputeAction: async () => {
        stopCalled = true;
        harness.job.quit();
      },
      parakeetTargetOptions: () => {
        targetOptionsCalled = true;
        return { userDataDir: tmpDir, platform: 'linux', arch: 'x64', device: 'cpu', fsModule: fs };
      },
      hasPendingAiComputeWork: () => {
        hasPendingWorkCalled = true;
        return false;
      },
      languageDetector: {
        addTo: (status) => status,
        install: async () => {},
        removeWhenUnused() {
          languageCleanupCalled = true;
        },
      },
    },
  });
  const reply = await harness.invoke('remove-transcription-engine', { engine: 'parakeet' });
  assert.deepEqual(reply, {
    ok: false,
    code: 'QUIT_IN_PROGRESS',
    message: 'Parakeet removal was skipped because the app is quitting.',
  });
  assert.equal(stopCalled, true);
  assert.equal(targetOptionsCalled, false);
  assert.equal(hasPendingWorkCalled, false);
  assert.equal(languageCleanupCalled, false);
  assert.equal(fs.existsSync(markerFile), true, 'Parakeet model files on disk must stay intact');
});
