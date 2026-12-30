'use strict';

// The summary setup while it replaces the llama.cpp runtime: a failure or a
// cancel must give back the runtime that was there, whole.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cancel, failWith, outcomeOf, createSummaryFixture } = require('./summary-setup-fixture');
const { installSummaryRuntime } = require('../../src/ai-addon/summary-runtime-install');
const { AI_ADDON_CANCEL_CODE } = require('../../src/ai-addon/progress-events');

const weights = (f) => f.modelFiles.forEach((_file, index) => f.putWeights(index));
const damagedRuntime = (f) => f.installRuntime(f.runtimeDir, 'damaged');
const olderRuntime = (f) => f.put(path.join(f.oldRuntimeDir, 'extract', f.runtime.executableName), 'old');
// A working install on an older runtime; setting it up again is a Repair.
const repairable = (f) => { weights(f); olderRuntime(f); f.saveRecord('ready'); };
const REPAIR = { runtimeOnlyRepair: true };

const abortAt = (step) => {
  const controller = new AbortController();
  return { on: { [step]: () => controller.abort() }, options: { cancelSignal: controller.signal } };
};

// seed: what is on disk before. run: what goes wrong. expect: see outcomeOf().
const CASES = {
  'the download fails, nothing was there': {
    seed: () => {}, run: () => ({ downloads: { 'archive 0': failWith('net down') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: net down',
      files: {},
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'save error', 'show error/error',
        'read memory',
      ],
    },
  },
  'the second archive fails, a damaged runtime was there': {
    seed: damagedRuntime, run: () => ({ downloads: { 'archive 1': failWith('net down') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: net down',
      files: { runtime: 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'delete runtime.staging', 'save error',
        'show error/error', 'read memory',
      ],
    },
  },
  'a failure without a message': {
    seed: () => {}, run: () => ({ downloads: { 'archive 0': failWith('') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: Local summary runtime setup failed.',
      files: {},
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'save error', 'show error/error',
        'read memory',
      ],
    },
  },
  'a private runtime outlives a failed download': {
    seed: (f) => { weights(f); f.installRuntime(f.privateRuntimeDir, 'changed'); f.saveRecord('ready'); },
    run: () => ({ downloads: { 'archive 0': failWith('net down') } }),
    expect: {
      ends: 'returns ready',
      record: 'ready, check error, error as shown (default)',
      shows: 'error/ready: Repair failed: net down. The model keeps using its CUDA 12 runtime.',
      files: { 'weights 0': 'weights', 'private runtime': 'changed' },
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'save ready', 'show error/ready',
        'read memory',
      ],
    },
  },
  'staging left by an earlier run is replaced, and removed after a failure': {
    seed: (f) => f.installRuntime(`${f.runtimeDir}.staging`, 'stale'),
    run: () => ({ downloads: { 'archive 1': failWith('net down') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: net down',
      files: {},
      steps: [
        'show downloading 0%', 'delete runtime.staging', 'download archive 0', 'download archive 1', 'delete runtime.staging',
        'save error', 'show error/error', 'read memory',
      ],
    },
  },
  'the new runtime cannot be moved in': {
    seed: damagedRuntime, run: () => ({ on: { 'runtime.staging -> runtime': failWith('in use') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: in use',
      files: { runtime: 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime -> runtime.backup (locked)',
        'runtime.backup -> runtime (locked)', 'delete runtime.staging', 'save error', 'show error/error', 'read memory',
      ],
    },
  },
  'the new runtime cannot be moved in, nothing was there': {
    seed: () => {}, run: () => ({ on: { 'runtime.staging -> runtime': failWith('in use') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: in use',
      files: {},
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'delete runtime.staging', 'save error',
        'show error/error', 'read memory',
      ],
    },
  },
  'the old runtime cannot be moved away': {
    seed: damagedRuntime, run: () => ({ on: { 'runtime -> runtime.backup': failWith('in use') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: in use',
      files: { runtime: 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'delete runtime.staging', 'save error',
        'show error/error', 'read memory',
      ],
    },
  },
  'a backup of an interrupted run is put back before a failed move': {
    seed: (f) => f.installRuntime(`${f.runtimeDir}.backup`, 'interrupted'),
    run: () => ({ on: { 'runtime.staging -> runtime': failWith('in use') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: in use',
      files: { runtime: 'interrupted' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime.backup -> runtime (locked)',
        'runtime -> runtime.backup (locked)', 'runtime.backup -> runtime (locked)', 'delete runtime.staging', 'save error',
        'show error/error', 'read memory',
      ],
    },
  },
  'a backup of an interrupted run is dropped when a runtime is there': {
    seed: (f) => { damagedRuntime(f); f.installRuntime(`${f.runtimeDir}.backup`, 'interrupted'); },
    run: () => ({ downloads: { 'weights 0': failWith('net down') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: net down',
      files: { runtime: 'new' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'delete runtime.backup (locked)',
        'runtime -> runtime.backup (locked)', 'runtime.staging -> runtime (locked)', 'download weights 0',
        'delete runtime.backup (locked)', 'save error', 'show error/error', 'read memory',
      ],
    },
  },
  'a backup of an interrupted run is replaced by a good setup': {
    seed: (f) => f.installRuntime(`${f.runtimeDir}.backup`, 'interrupted'), run: () => ({}),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime.backup -> runtime (locked)',
        'runtime -> runtime.backup (locked)', 'runtime.staging -> runtime (locked)', 'download weights 0',
        'show validating 100%', 'weights 0.download -> weights 0 (locked)', 'show validating 100%', 'smoke test',
        'save ready', 'show ready/ready 100%', 'read memory', 'delete runtime.backup (locked)',
      ],
    },
  },
  'cancelled in the download, no weights': {
    seed: damagedRuntime, run: () => ({ downloads: { 'archive 0': cancel } }),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { runtime: 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'show cancelled/notConfigured 0%',
        'read memory',
      ],
    },
  },
  'cancelled just before the new runtime moves in': {
    seed: damagedRuntime, run: () => abortAt('lock'),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { runtime: 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'delete runtime.staging',
        'show cancelled/notConfigured 0%', 'read memory',
      ],
    },
  },
  'cancelled in the download, good weights': {
    seed: (f) => { weights(f); damagedRuntime(f); f.saveRecord('ready'); }, run: () => ({ downloads: { 'archive 0': cancel } }),
    expect: {
      ends: 'returns error',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { 'weights 0': 'weights', runtime: 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'show cancelled/ready 0%', 'read memory',
      ],
    },
  },
  'cancelled in the download, a ready retired model': {
    kind: 'retired', seed: (f) => { weights(f); f.saveRecord('ready'); },
    run: () => ({ downloads: { 'archive 0': cancel }, options: REPAIR }),
    expect: {
      ends: 'returns error',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { 'weights 0': 'weights' },
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'show cancelled/ready 0%', 'read memory',
      ],
    },
  },
  'cancelled in the download, a retired model with an error': {
    kind: 'retired', seed: (f) => { weights(f); f.saveRecord('error', { error: 'Earlier.' }); },
    run: () => ({ downloads: { 'archive 0': cancel }, options: REPAIR }),
    expect: {
      ends: 'returns error',
      record: 'error, check notConfigured, error Earlier. (default)',
      shows: 'cancelled/error 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { 'weights 0': 'weights' },
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'show cancelled/error 0%', 'read memory',
      ],
    },
  },
  'cancelled in the download, a retired model without a record': {
    kind: 'retired', seed: weights, run: () => ({ downloads: { 'archive 0': cancel }, options: REPAIR }),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { 'weights 0': 'weights' },
      feature: 'notConfigured, check notConfigured, error null',
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'save no record',
        'show cancelled/notConfigured 0%', 'read memory',
      ],
    },
  },
  'a damaged runtime and an older one: the setup works': {
    seed: (f) => { repairable(f); damagedRuntime(f); }, run: () => ({}),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime -> runtime.backup (locked)',
        'runtime.staging -> runtime (locked)', 'show validating 95%', 'smoke test', 'save ready',
        'delete old runtime (locked)', 'show ready/ready 100%', 'read memory', 'delete runtime.backup (locked)',
      ],
    },
  },
  'Repair works': {
    seed: repairable, run: () => ({}),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime.staging -> runtime (locked)',
        'show validating 95%', 'smoke test', 'save ready', 'delete old runtime (locked)', 'show ready/ready 100%',
        'read memory',
      ],
    },
  },
  'Repair is cancelled in its smoke test': {
    seed: repairable, run: () => ({ on: { 'smoke test': cancel } }),
    expect: {
      ends: 'returns ready',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Repair was cancelled. The model keeps using its older runtime until Repair finishes.',
      files: { 'weights 0': 'weights', 'old runtime': 'old' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime.staging -> runtime (locked)',
        'show validating 95%', 'smoke test', 'delete runtime (locked)', 'show cancelled/ready 0%', 'read memory',
      ],
    },
  },
  'Repair cannot save its result': {
    seed: repairable, run: () => ({ on: { save: failWith('disk full') } }),
    expect: {
      ends: 'throws disk full',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'validating 95%: Checking the Summaries & Chat model…',
      files: { 'weights 0': 'weights', 'old runtime': 'old' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime.staging -> runtime (locked)',
        'show validating 95%', 'smoke test', 'delete runtime (locked)',
      ],
    },
  },
  'Repair is cancelled while the new runtime moves in': {
    seed: repairable, run: () => abortAt('runtime.staging -> runtime'),
    expect: {
      ends: 'returns ready',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Repair was cancelled. The model keeps using its older runtime until Repair finishes.',
      files: { 'weights 0': 'weights', 'old runtime': 'old' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime.staging -> runtime (locked)',
        'delete runtime (locked)', 'show cancelled/ready 0%', 'read memory',
      ],
    },
  },
  'a private runtime outlives a cancelled Repair': {
    seed: (f) => { weights(f); f.installRuntime(f.privateRuntimeDir, 'changed'); f.saveRecord('ready'); },
    run: () => ({ downloads: { 'archive 0': cancel } }),
    expect: {
      ends: 'returns ready',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Repair was cancelled. The model keeps using its CUDA 12 runtime until Repair finishes.',
      files: { 'weights 0': 'weights', 'private runtime': 'changed' },
      steps: ['show downloading 0%', 'download archive 0', 'delete runtime.staging', 'show cancelled/ready 0%', 'read memory'],
    },
  },
  'a private runtime outlives a cancel without weights': {
    seed: (f) => f.installRuntime(f.privateRuntimeDir, 'changed'), run: () => ({ downloads: { 'archive 0': cancel } }),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { 'private runtime': 'changed' },
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'show cancelled/notConfigured 0%',
        'read memory',
      ],
    },
  },
  'Repair is cancelled in the download': {
    seed: repairable, run: () => ({ downloads: { 'archive 0': cancel } }),
    expect: {
      ends: 'returns ready',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Repair was cancelled. The model keeps using its older runtime until Repair finishes.',
      files: { 'weights 0': 'weights', 'old runtime': 'old' },
      steps: ['show downloading 0%', 'download archive 0', 'delete runtime.staging', 'show cancelled/ready 0%', 'read memory'],
    },
  },
  'Repair fails in the download': {
    seed: repairable, run: () => ({ downloads: { 'archive 0': failWith('net down') } }),
    expect: {
      ends: 'returns ready',
      record: 'ready, check error, error as shown (default)',
      shows: 'error/ready: Repair failed: net down. The model keeps using its older runtime.',
      files: { 'weights 0': 'weights', 'old runtime': 'old' },
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'save ready', 'show error/ready',
        'read memory',
      ],
    },
  },
  'Repair fails without a message': {
    seed: repairable, run: () => ({ downloads: { 'archive 0': failWith('') } }),
    expect: {
      ends: 'returns ready',
      record: 'ready, check error, error as shown (default)',
      shows: 'error/ready: Repair failed: the llama.cpp b13368 runtime could not be set up. The model keeps using its older runtime.',
      files: { 'weights 0': 'weights', 'old runtime': 'old' },
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'save ready', 'show error/ready',
        'read memory',
      ],
    },
  },
  'Repair fails its smoke test': {
    seed: repairable, run: () => ({ on: { 'smoke test': failWith('smoke failed') } }),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check error, error as shown (default)',
      shows: 'error/ready: Repair failed: smoke failed. The model keeps using its older runtime.',
      files: { 'weights 0': 'weights', 'old runtime': 'old' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime.staging -> runtime (locked)',
        'show validating 95%', 'smoke test', 'save error', 'show error/error', 'read memory', 'delete runtime (locked)',
        'save ready', 'show error/ready', 'read memory',
      ],
    },
  },
  'a damaged runtime and an older one: the smoke test fails': {
    seed: (f) => { repairable(f); damagedRuntime(f); }, run: () => ({ on: { 'smoke test': failWith('smoke failed') } }),
    expect: {
      ends: 'returns error (checked)',
      record: 'error, check error, error as shown (default)',
      shows: 'error/error: smoke failed',
      files: { 'weights 0': 'weights', 'old runtime': 'old', runtime: 'new' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime -> runtime.backup (locked)',
        'runtime.staging -> runtime (locked)', 'show validating 95%', 'smoke test', 'save error', 'show error/error',
        'read memory', 'delete runtime.backup (locked)',
      ],
    },
  },
  'a damaged runtime and an older one: cancelled in the smoke test': {
    seed: (f) => { repairable(f); damagedRuntime(f); }, run: () => ({ on: { 'smoke test': cancel } }),
    expect: {
      ends: 'returns error',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { 'weights 0': 'weights', 'old runtime': 'old', runtime: 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime -> runtime.backup (locked)',
        'runtime.staging -> runtime (locked)', 'show validating 95%', 'smoke test', 'delete runtime (locked)',
        'runtime.backup -> runtime (locked)', 'show cancelled/ready 0%', 'read memory',
      ],
    },
  },
  'a damaged runtime and an older one: the result cannot be saved': {
    seed: (f) => { repairable(f); damagedRuntime(f); }, run: () => ({ on: { save: failWith('disk full') } }),
    expect: {
      ends: 'throws disk full',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'validating 95%: Checking the Summaries & Chat model…',
      files: { 'weights 0': 'weights', 'old runtime': 'old', runtime: 'new' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime -> runtime.backup (locked)',
        'runtime.staging -> runtime (locked)', 'show validating 95%', 'smoke test', 'delete runtime.backup (locked)',
      ],
    },
  },
  'a first runtime cannot save its result': {
    seed: (f) => { weights(f); damagedRuntime(f); }, run: () => ({ on: { save: failWith('disk full') } }),
    expect: {
      ends: 'throws disk full',
      record: 'none',
      shows: 'validating 95%: Checking the Summaries & Chat model…',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime -> runtime.backup (locked)',
        'runtime.staging -> runtime (locked)', 'show validating 95%', 'smoke test', 'delete runtime.backup (locked)',
      ],
    },
  },
  'the backup cannot be removed after a good setup': {
    seed: (f) => { weights(f); damagedRuntime(f); }, run: () => ({ on: { 'delete runtime.backup': failWith('in use') } }),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'weights', runtime: 'new', 'runtime.backup': 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime -> runtime.backup (locked)',
        'runtime.staging -> runtime (locked)', 'show validating 95%', 'smoke test', 'save ready',
        'show ready/ready 100%', 'read memory',
      ],
    },
  },
  'the smoke test fails on good weights': {
    seed: (f) => { weights(f); damagedRuntime(f); }, run: () => ({ on: { 'smoke test': failWith('smoke failed') } }),
    expect: {
      ends: 'returns error (checked)',
      record: 'error, check error, error as shown',
      shows: 'error/error: smoke failed',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime -> runtime.backup (locked)',
        'runtime.staging -> runtime (locked)', 'show validating 95%', 'smoke test', 'save error', 'show error/error',
        'read memory', 'delete runtime.backup (locked)',
      ],
    },
  },
  'cancelled in the smoke test, good weights': {
    seed: (f) => { weights(f); damagedRuntime(f); f.saveRecord('ready'); }, run: () => ({ on: { 'smoke test': cancel } }),
    expect: {
      ends: 'returns error',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { 'weights 0': 'weights', runtime: 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime -> runtime.backup (locked)',
        'runtime.staging -> runtime (locked)', 'show validating 95%', 'smoke test', 'delete runtime (locked)',
        'runtime.backup -> runtime (locked)', 'show cancelled/ready 0%', 'read memory',
      ],
    },
  },
  'cancelled in the smoke test, a retired model with an error': {
    kind: 'retired', seed: (f) => { weights(f); f.saveRecord('error', { error: 'Earlier.' }); },
    run: () => ({ on: { 'smoke test': cancel }, options: REPAIR }),
    expect: {
      ends: 'returns error',
      record: 'error, check notConfigured, error Earlier. (default)',
      shows: 'cancelled/error 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { 'weights 0': 'weights' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime.staging -> runtime (locked)',
        'show validating 95%', 'smoke test', 'delete runtime (locked)', 'show cancelled/error 0%', 'read memory',
      ],
    },
  },
  'cancelled in the smoke test, and the record cannot be saved': {
    seed: (f) => { weights(f); damagedRuntime(f); f.saveRecord('ready'); },
    run: () => ({ on: { 'smoke test': cancel, save: failWith('disk full') } }),
    expect: {
      ends: 'returns error',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { 'weights 0': 'weights', runtime: 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'download archive 1', 'runtime -> runtime.backup (locked)',
        'runtime.staging -> runtime (locked)', 'show validating 95%', 'smoke test', 'delete runtime (locked)',
        'runtime.backup -> runtime (locked)', 'show cancelled/ready 0%', 'read memory',
      ],
    },
  },
  'cancelled in the download, and the record cannot be saved': {
    seed: (f) => { weights(f); damagedRuntime(f); f.saveRecord('ready'); },
    run: () => ({ downloads: { 'archive 0': cancel }, on: { save: failWith('disk full') } }),
    expect: {
      ends: 'returns error',
      record: 'ready, check notConfigured, error null (default)',
      shows: 'cancelled/ready 0%: Summaries & Chat setup was cancelled. Partial downloads were removed.',
      files: { 'weights 0': 'weights', runtime: 'damaged' },
      steps: [
        'show downloading 0%', 'download archive 0', 'delete runtime.staging', 'show cancelled/ready 0%', 'read memory',
      ],
    },
  },
};

for (const [name, { kind, seed, run, expect }] of Object.entries(CASES)) {
  test(`runtime: ${name}`, async (t) => {
    const f = createSummaryFixture(t, { kind });
    seed(f);
    const result = await f.run(run(f));
    assert.deepEqual({ ...outcomeOf(f, result), steps: result.steps }, expect);
  });
}

for (const [platform, arch] of [['darwin', 'arm64'], ['linux', 'x64']]) {
  test(`runtime: a good and a failed setup on ${platform}`, async (t) => {
    const f = createSummaryFixture(t, { platform, arch });
    damagedRuntime(f);
    const failed = await f.run({ on: { 'runtime.staging -> runtime': failWith('in use') } });
    assert.deepEqual([failed.status.features.summary.status, failed.last.message, failed.files], ['error', 'in use', { runtime: 'damaged' }]);
    const good = await f.run();
    assert.deepEqual([good.status.features.summary.status, good.files], ['ready', { 'weights 0': 'weights', runtime: 'new' }]);
  });
}

test('runtime: an error of the last status check reaches the caller, and is never left unhandled', async (t) => {
  const unhandled = [];
  const remember = (error) => unhandled.push(error);
  process.on('unhandledRejection', remember);
  t.after(() => process.off('unhandledRejection', remember));
  const seeds = {
    'missing pins': (f) => { f.runtime.artifacts[0].sha256 = ''; },
    'a failed runtime': () => {},
    'a failed model file': (f) => f.installRuntime(),
  };
  for (const [name, seed] of Object.entries(seeds)) {
    const f = createSummaryFixture(t);
    seed(f);
    let shownError = false;
    const result = await f.run({
      downloads: { 'archive 0': failWith('net down'), 'weights 0': failWith('net down') },
      options: { emitProgress: (event) => { shownError ||= event.phase === 'error'; } },
      fsMethods: {
        existsSync: (target) => {
          // Only the status check itself, not what is read to call it.
          if (shownError && new Error().stack.includes('checkAiAddonSetupStatus')) throw new Error('status check failed');
          return fs.existsSync(target);
        },
      },
    });
    assert.equal(result.error?.message, 'status check failed', name);
    assert.equal(result.record.entry.status, 'error', name);
  }
  await new Promise(setImmediate);
  assert.deepEqual(unhandled, []);
});

test('a cancel ends the check of the downloaded runtime at once and leaves no download', async (t) => {
  const f = createSummaryFixture(t);
  const controller = new AbortController();
  let archivePath;
  let readToTheEnd = false;
  const createReadStream = (target, ...rest) => {
    const stream = fs.createReadStream(target, ...rest);
    if (target.endsWith('.download')) {
      archivePath = target;
      stream.once('data', () => controller.abort());
      stream.once('end', () => { readToTheEnd = true; });
    }
    return stream;
  };
  await assert.rejects(installSummaryRuntime({
    userDataDir: f.userDataDir, platform: f.platform, arch: f.arch, modelId: f.modelId, catalog: f.catalog,
    fsModule: { ...fs, createReadStream }, cancelSignal: controller.signal,
    downloader: async ({ destinationPath }) => fs.writeFileSync(destinationPath, 'archive 0'),
    extractor: async () => assert.fail('a cancelled setup must not unpack'),
  }), { code: AI_ADDON_CANCEL_CODE });
  assert.equal(readToTheEnd, false, 'the rest of the file is not read');
  assert.ok(archivePath);
  assert.equal(fs.existsSync(archivePath), false);
});

test('the smoke test gets the cancel signal, on a new install and on a check', async (t) => {
  const f = createSummaryFixture(t);
  const { signal } = new AbortController();
  const seen = [];
  const options = { cancelSignal: signal, runtimeValidator: async (request) => { seen.push(request); } };
  await f.run({ options });
  await f.run({ options });
  assert.equal(seen.length, 2);
  for (const request of seen) {
    assert.equal(request.cancelSignal, signal);
    assert.deepEqual([request.modelId, request.runtimeDir], [f.modelId, f.runtimeDir]);
    assert.deepEqual(request.summaryCudaStatus, { statusCode: 'ready', ready: true });
  }
});

test('a file that is held for a moment does not end the setup', async (t) => {
  const moves = ['runtime -> runtime.backup', 'runtime.staging -> runtime', 'weights 0.download -> weights 0'];
  for (const move of moves) {
    const f = createSummaryFixture(t);
    damagedRuntime(f);
    let held = 2;
    const result = await f.run({
      on: {
        [move]: () => {
          if (held === 0) return;
          held -= 1;
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        },
      },
    });
    assert.equal(held, 0, move);
    assert.equal(result.record.entry.status, 'ready', move);
    assert.deepEqual(result.files, { 'weights 0': 'weights', runtime: 'new' }, move);
  }
});
