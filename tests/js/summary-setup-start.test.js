'use strict';

// The summary setup up to its first download: what it refuses, what it repairs
// without a download, and what a refusal leaves behind.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { cancel, failWith, outcomeOf, createSummaryFixture } = require('./summary-setup-fixture');
const { validateSummaryModel } = require('../../src/ai-addon/summary-setup');
const { MICROSOFT_STORE_ADVICE } = require('../../src/renderer/app-repair-helpers');

// Whole also where it is shown: a cut would take the warning about the recordings with it.
const STORE_RUNTIME_DAMAGED = `The Summaries & Chat files that come with AvaNevis are missing or damaged. ${MICROSOFT_STORE_ADVICE} (The bundled Store llama.cpp runtime directory is missing.)`;

const STORE = { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false };

const abortWhen = (name) => {
  const controller = new AbortController();
  return { on: { [name]: () => controller.abort() }, options: { cancelSignal: controller.signal } };
};

// Refusals before anything is shown or touched.
const REFUSED = {
  'an unknown model': {
    run: () => ({ options: { modelId: 'no-such-model' } }), throws: { message: 'Unknown summary model.' },
  },
  'a setup that is already cancelled': {
    run: () => ({ options: { cancelSignal: AbortSignal.abort() } }),
    throws: { code: 'AI_ADDON_SETUP_CANCELLED', message: 'Summaries & Chat setup was cancelled.' },
  },
  'a failed memory reading': {
    run: () => ({ options: { deviceMemory: undefined, getDeviceMemory: async () => { throw new Error('no reading'); } } }),
    throws: { message: 'no reading' },
  },
  'a device that is too small': {
    run: () => ({ options: { deviceMemory: { totalBytes: 1, availableBytes: 1 } } }),
    throws: { message: 'Needs more graphics memory than this GPU has. Choose a smaller model.' },
  },
  'a retired model outside Repair': {
    kind: 'retired', run: () => ({}),
    throws: { message: 'Qwen3.5 4B has been replaced by Bonsai 2 9B. Download Bonsai 2 9B in Settings instead.' },
  },
  'a retired default model outside Repair': {
    kind: 'retired', run: () => ({ options: { modelId: undefined } }),
    throws: { message: 'Qwen3.5 4B has been replaced by Bonsai 2 9B. Download Bonsai 2 9B in Settings instead.' },
  },
};

for (const [name, { kind, run, throws }] of Object.entries(REFUSED)) {
  test(`setup refuses ${name} and touches nothing`, async (t) => {
    const f = createSummaryFixture(t, { kind });
    f.putWeights(0);
    f.installRuntime(f.runtimeDir, 'damaged');
    f.saveRecord('ready');
    const before = [f.files(), f.readRecord()];
    const result = await f.run(run(f));
    for (const [key, value] of Object.entries(throws)) assert.equal(result.error?.[key], value);
    assert.deepEqual(result.steps, []);
    assert.deepEqual([result.files, result.record], before);
  });
}

test('setup refuses to Repair a retired model that was never installed', async (t) => {
  const f = createSummaryFixture(t, { kind: 'retired' });
  const result = await f.run({ options: { runtimeOnlyRepair: true } });
  assert.match(result.error.message, /^Qwen3\.5 4B has been replaced by Bonsai 2 9B\./);
  assert.deepEqual([result.steps, result.files, result.record], [[], {}, null]);
});

test('the first progress is shown before the call returns when the memory is given', async (t) => {
  const f = createSummaryFixture(t);
  const shown = [];
  const countAtReturn = async (options) => {
    shown.length = 0;
    const promise = f.run({
      downloads: { 'archive 0': failWith('stop') }, options: { emitProgress: (event) => shown.push(event), ...options },
    });
    const count = shown.length;
    await promise;
    return count;
  };
  assert.equal(await countAtReturn({}), 1);
  assert.deepEqual(shown[0], {
    feature: 'summary', phase: 'downloading', message: 'Checking Summaries & Chat files…', percent: 0, modelId: f.modelId,
  });
  assert.equal(await countAtReturn({ deviceMemory: undefined }), 0, 'a memory reading comes first');
});

const weights = (f, text) => f.modelFiles.forEach((_file, index) => f.putWeights(index, text));
const oldRuntime = (f) => f.put(path.join(f.oldRuntimeDir, 'extract', f.runtime.executableName), 'old');
const store = (f) => ({
  distributionMode: STORE, resourcesPath: path.join(path.dirname(f.userDataDir), 'resources'),
  cudaStatus: { systemCuda: { backends: { llamaCpp: { ready: true } } } },
});
const badPins = (f) => { f.runtime.artifacts[0].sha256 = ''; };

// seed: what is on disk before. run: what goes wrong. expect: see outcomeOf().
const CASES = {
  'missing pins, nothing installed': {
    seed: badPins, run: () => ({}),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: Pinned llama.cpp runtime archive metadata is incomplete.',
      files: {},
      steps: ['show downloading 0%', 'save error', 'show error/error'],
    },
  },
  'missing pins, a working older runtime': {
    seed: (f) => { badPins(f); weights(f); oldRuntime(f); f.saveRecord('ready'); }, run: () => ({}),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check error, error as shown (default)',
      shows: 'error/ready: Repair failed: Pinned llama.cpp runtime archive metadata is incomplete. The model keeps using its older runtime.',
      files: { 'weights 0': 'weights', 'old runtime': 'old' },
      steps: ['show downloading 0%', 'save ready', 'show error/ready'],
    },
  },
  'missing pins, an older runtime but damaged weights': {
    seed: (f) => { badPins(f); weights(f, 'damaged'); oldRuntime(f); f.saveRecord('ready'); }, run: () => ({}),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown (default)',
      shows: 'error/error: Pinned llama.cpp runtime archive metadata is incomplete.',
      files: { 'weights 0': 'damaged', 'old runtime': 'old' },
      steps: ['show downloading 0%', 'save error', 'show error/error'],
    },
  },
  'Repair without weights asks for consent': {
    seed: (f) => { f.saveRecord('ready'); }, run: () => ({ options: { runtimeOnlyRepair: true } }),
    expect: {
      ends: 'throws SUMMARY_MODEL_DOWNLOAD_CONSENT_REQUIRED: Summary model artifact is not installed. Confirm Repair again to download replacement model weights.',
      record: 'error, check error, error as shown (default)',
      shows: 'error/error: Summary model artifact is not installed. Confirm Repair again to download replacement model weights.',
      files: {},
      steps: ['show downloading 0%', 'save error', 'show error/error'],
    },
  },
  'Repair with damaged weights asks for consent': {
    seed: (f) => { weights(f, 'damaged'); f.saveRecord('ready'); }, run: () => ({ options: { runtimeOnlyRepair: true } }),
    expect: {
      ends: 'throws SUMMARY_MODEL_DOWNLOAD_CONSENT_REQUIRED: Summary model artifact checksum does not match the pinned checksum. Confirm Repair again to download replacement model weights.',
      record: 'error, check error, error as shown (default)',
      shows: 'error/error: Summary model artifact checksum does not match the pinned checksum. Confirm Repair again to download replacement model weights.',
      files: { 'weights 0': 'damaged' },
      steps: ['show downloading 0%', 'save error', 'show error/error'],
    },
  },
  'Repair of a retired model with damaged weights names the replacement': {
    kind: 'retired',
    seed: (f) => { weights(f, 'damaged'); f.saveRecord('ready'); }, run: () => ({ options: { runtimeOnlyRepair: true } }),
    expect: {
      ends: 'throws Summary model artifact checksum does not match the pinned checksum. Qwen3.5 4B has been replaced by Bonsai 2 9B, so its model files cannot be downloaded again. Remove it and download Bonsai 2 9B instead.',
      record: 'error, check error, error as shown (default)',
      shows: 'error/error: Summary model artifact checksum does not match the pinned checksum. Qwen3.5 4B has been replaced by Bonsai 2 9B, so its model files cannot be downloaded again. Remove it and download Bonsai 2 9B instead.',
      files: { 'weights 0': 'damaged' },
      steps: ['show downloading 0%', 'save error', 'show error/error'],
    },
  },
  'Store without its bundled runtime': {
    seed: weights, run: (f) => ({ options: store(f) }),
    expect: {
      ends: `throws STORE_BUNDLED_RUNTIME_MISSING: ${STORE_RUNTIME_DAMAGED}`,
      record: 'error, check error, error as shown',
      shows: `error/error: ${STORE_RUNTIME_DAMAGED}`,
      files: { 'weights 0': 'weights' },
      steps: ['show downloading 0%', 'save error', 'show error/error'],
    },
  },
  'Store downloads the model and never the runtime': {
    seed: (f) => { f.put(path.join(store(f).resourcesPath, 'runtimes', 'llama-cpp', f.runtime.executableName), 'bundled'); oldRuntime(f); },
    run: (f) => ({ options: store(f) }),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'weights', 'old runtime': 'old' },
      steps: [
        'show downloading 0%', 'download weights 0', 'show validating 100%', 'weights 0.download -> weights 0 (locked)',
        'show validating 100%', 'smoke test', 'save ready', 'show ready/ready 100%', 'read memory',
      ],
    },
  },
  'Store, the download fails': {
    seed: (f) => { f.put(path.join(store(f).resourcesPath, 'runtimes', 'llama-cpp', f.runtime.executableName), 'bundled'); f.installRuntime(); },
    run: (f) => ({ options: store(f), downloads: { 'weights 0': failWith('net down') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: net down',
      files: { runtime: 'new' },
      steps: ['show downloading 0%', 'download weights 0', 'save error', 'show error/error', 'read memory'],
    },
  },
  'a full disk': {
    seed: (f) => { f.installRuntime(f.runtimeDir, 'damaged'); f.saveRecord('error', { error: 'Earlier.' }); },
    run: () => ({ fsMethods: { statfsSync: () => ({ bavail: 1, bsize: 1 }) } }),
    expect: {
      ends: 'throws Not enough free disk space for the summary model download and setup. Free 845.3 MB and retry.',
      record: 'error, check notConfigured, error Earlier. (default)',
      shows: 'downloading 0%: Checking Summaries & Chat files…',
      files: { runtime: 'damaged' },
      steps: ['show downloading 0%'],
    },
  },
  'weights that cannot be read in the first check': {
    seed: (f) => { weights(f); f.installRuntime(); f.saveRecord('ready'); },
    run: () => ({ on: { 'read weights 0': failWith('read failed') } }),
    expect: {
      ends: 'throws read failed',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'downloading 0%: Checking Summaries & Chat files…',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: ['show downloading 0%'],
    },
  },
  'everything installed': {
    seed: (f) => { weights(f); f.installRuntime(); }, run: () => ({}),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: ['show downloading 0%', 'show validating 95%', 'smoke test', 'save ready', 'show ready/ready 100%', 'read memory'],
    },
  },
  'everything installed, the smoke test fails': {
    seed: (f) => { weights(f); f.installRuntime(); f.saveRecord('ready'); },
    run: () => ({ on: { 'smoke test': failWith('smoke failed') } }),
    expect: {
      ends: 'returns error (checked)',
      record: 'error, check error, error as shown (default)',
      shows: 'error/error: smoke failed',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: ['show downloading 0%', 'show validating 95%', 'smoke test', 'save error', 'show error/error', 'read memory'],
    },
  },
  'everything installed, cancelled in the smoke test': {
    seed: (f) => { weights(f); f.installRuntime(); f.put(`${f.modelFiles[0].filePath}.download`, 'part'); f.saveRecord('ready'); },
    run: () => ({ on: { 'smoke test': cancel } }),
    expect: {
      ends: 'returns ready',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Summaries & Chat setup was cancelled. Existing local model and runtime were kept.',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: [
        'show downloading 0%', 'show validating 95%', 'smoke test', 'delete weights 0.download',
        'show cancelled/ready 0%', 'read memory',
      ],
    },
  },
  'everything installed, the record cannot be saved': {
    seed: (f) => { weights(f); f.installRuntime(); },
    run: () => ({ on: { save: failWith('disk full') } }),
    expect: {
      ends: 'throws disk full',
      record: 'none',
      shows: 'validating 95%: Checking the Summaries & Chat model…',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: ['show downloading 0%', 'show validating 95%', 'smoke test'],
    },
  },
  'everything installed, cancelled, and the record cannot be saved': {
    seed: (f) => { weights(f); f.installRuntime(); },
    run: () => ({ on: { 'smoke test': cancel, save: failWith('disk full') } }),
    expect: {
      ends: 'throws disk full',
      record: 'none',
      shows: 'validating 95%: Checking the Summaries & Chat model…',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: ['show downloading 0%', 'show validating 95%', 'smoke test'],
    },
  },
  'a private runtime is adopted without a download': {
    seed: (f) => { weights(f); f.installRuntime(f.privateRuntimeDir); f.saveRecord('ready'); }, run: () => ({}),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: [
        'show downloading 0%', 'private runtime -> runtime (locked)', 'show validating 95%', 'smoke test', 'save ready',
        'show ready/ready 100%', 'read memory',
      ],
    },
  },
  'cancelled while a private runtime is adopted': {
    seed: (f) => { weights(f); f.installRuntime(f.privateRuntimeDir); f.saveRecord('ready'); }, run: () => abortWhen('lock'),
    expect: {
      ends: 'throws AI_ADDON_SETUP_CANCELLED: Summaries & Chat setup was cancelled.',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'downloading 0%: Checking Summaries & Chat files…',
      files: { 'weights 0': 'weights', 'private runtime': 'new' },
      steps: ['show downloading 0%'],
    },
  },
  'a private runtime on another volume stays where it is': {
    seed: (f) => { weights(f); f.installRuntime(f.privateRuntimeDir); f.saveRecord('ready'); },
    run: () => ({ on: { 'private runtime -> runtime': failWith('other volume', { code: 'EXDEV' }) } }),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'weights', 'private runtime': 'new' },
      steps: ['show downloading 0%', 'show validating 95%', 'smoke test', 'save ready', 'show ready/ready 100%', 'read memory'],
    },
  },
  'a private runtime that cannot be moved': {
    seed: (f) => { weights(f); f.installRuntime(f.privateRuntimeDir); f.saveRecord('ready'); },
    run: () => ({ on: { 'private runtime -> runtime': failWith('in use', { code: 'EPERM' }) } }),
    expect: {
      ends: 'throws EPERM: in use',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'downloading 0%: Checking Summaries & Chat files…',
      files: { 'weights 0': 'weights', 'private runtime': 'new' },
      steps: ['show downloading 0%'],
    },
  },
  'a changed private runtime is not adopted': {
    seed: (f) => { weights(f); f.installRuntime(f.privateRuntimeDir, 'changed'); f.saveRecord('ready'); }, run: () => ({}),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime.staging -> runtime (locked)',
        'show validating 95%', 'smoke test', 'save ready', 'delete private runtime (locked)',
        'delete models/summary/qwen3.5-9b-q4-k-m/runtime (locked)', 'show ready/ready 100%', 'read memory',
      ],
    },
  },
  'a valid shared runtime removes the older ones first': {
    seed: (f) => { f.installRuntime(); oldRuntime(f); f.installRuntime(f.privateRuntimeDir); f.saveRecord('error', { error: 'Earlier.' }); },
    run: () => ({ downloads: { 'weights 0': failWith('net down') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown (default)',
      shows: 'error/error: net down',
      files: { runtime: 'new' },
      steps: [
        'show downloading 0%', 'delete private runtime (locked)', 'delete models/summary/qwen3.5-9b-q4-k-m/runtime (locked)',
        'delete old runtime (locked)', 'download weights 0', 'save error', 'show error/error', 'read memory',
      ],
    },
  },
};

for (const [name, { kind, seed, run, expect }] of Object.entries(CASES)) {
  test(`setup: ${name}`, async (t) => {
    const f = createSummaryFixture(t, { kind });
    seed(f);
    const result = await f.run(run(f));
    assert.deepEqual({ ...outcomeOf(f, result), steps: result.steps }, expect);
  });
}

test('Check setup starts no active model on an older shared runtime while Repair is reachable', async (t) => {
  const NEEDS_REPAIR = 'This model needs Repair before it can run.';
  const cases = {
    'an active model': { status: 'error', error: NEEDS_REPAIR },
    'a retired model': { kind: 'retired', runs: true, status: 'ready', error: null },
    'a device where Repair is unavailable': {
      runs: true, options: { deviceMemory: { gpuCompatibility: 'incompatible' } }, status: 'ready', error: null,
    },
  };
  for (const [name, { kind, options, runs = false, status, error }] of Object.entries(cases)) {
    const f = createSummaryFixture(t, { kind });
    f.putWeights(0);
    f.put(path.join(f.oldRuntimeDir, 'extract', f.runtime.executableName), 'old');
    f.saveRecord('ready');
    const result = await f.run({ setup: validateSummaryModel, options });
    assert.equal(result.steps.includes('smoke test'), runs, name);
    assert.deepEqual([result.record.entry.status, result.record.entry.error], [status, error], name);
    assert.equal(result.record.isDefault, true, name);
    assert.deepEqual(result.files, { 'weights 0': 'weights', 'old runtime': 'old' }, name);
  }
});

test('a memory reading that arrives late still refuses the model', async (t) => {
  const f = createSummaryFixture(t);
  const small = async () => ({ totalBytes: 1, availableBytes: 1 });
  const refused = await f.run({ options: { deviceMemory: undefined, getDeviceMemory: small } });
  assert.ok(refused.error);
  assert.deepEqual(refused.steps, []);
  const now = await f.run({ options: { deviceMemory: await small() } });
  assert.equal(refused.error.message, now.error.message);
  // The same late reading, with enough memory, lets the model in.
  const allowed = await f.run({ options: { deviceMemory: undefined } });
  assert.equal(allowed.status?.features.summary.status, 'ready');
  assert.equal(allowed.steps[0], 'read memory');
});
