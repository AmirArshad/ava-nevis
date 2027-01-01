'use strict';

// The summary setup while it downloads and checks the model files: what stays,
// what goes, and which record is written when a file fails or a cancel arrives.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getSummaryArtifactForPlatform, getSummaryRuntimeArtifactForPlatform } = require('../../src/ai-addon-state');
const { getSummaryArtifactFilePaths } = require('../../src/ai-addon/manifest-store');
const { downloadKept } = require('../../src/ai-addon/download-parts');
const { removeSummaryModel } = require('../../src/ai-addon/summary-setup');
const { listParts, serveFiles } = require('./fixtures/range-source');
const { serveHttpsLocally } = require('./fixtures/download-server');
const { cancel, failWith, sha256, outcomeOf, createSummaryFixture } = require('./summary-setup-fixture');

const ready = (f) => f.installRuntime();
const damagedRuntime = (f) => f.installRuntime(f.runtimeDir, 'damaged');
const earlier = (f) => f.saveRecord('error', { error: 'Earlier.' });
const writes = (text, after = () => {}) => ({ destinationPath }) => { fs.writeFileSync(destinationPath, text); return after(destinationPath); };
// A download that stops, with what is needed to go on later.
const leavesPart = (error) => writes('part', (target) => { fs.writeFileSync(`${target}.meta.json`, '{}'); error(); });
const netDown = failWith('net down');
const wrongPin = failWith('pin', { code: 'CHECKSUM_MISMATCH' });

const abortAt = (step, extra = {}) => {
  const controller = new AbortController();
  return { on: { [step]: () => controller.abort(), ...extra }, options: { cancelSignal: controller.signal } };
};
const abortAfterDownload = (name, text) => {
  const controller = new AbortController();
  return { downloads: { [name]: writes(text, () => controller.abort()) }, options: { cancelSignal: controller.signal } };
};

// seed: what is on disk before. run: what goes wrong. steps: those that follow
// the step named in `after`. expect: see outcomeOf().
const CASES = {
  // One model file.
  'the download fails': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ downloads: { 'weights 0': netDown } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: net down',
      files: { runtime: 'new' },
      steps: ['delete runtime.backup (locked)', 'save error', 'show error/error', 'read memory'],
    },
  },
  'the download fails without a message': {
    seed: ready, after: 'download weights 0', run: () => ({ downloads: { 'weights 0': failWith('') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: Local summary model download failed.',
      files: { runtime: 'new' },
      steps: ['save error', 'show error/error', 'read memory'],
    },
  },
  'the download stops and can go on later': {
    seed: () => {}, after: 'download weights 0', run: () => ({ downloads: { 'weights 0': leavesPart(netDown) } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: net down',
      files: { 'weights 0.download': 'part', 'weights 0.download.meta.json': '{}', runtime: 'new' },
      steps: ['save error', 'show error/error', 'read memory'],
    },
  },
  'the download stops in the helper, and nothing continues what it left': {
    seed: ready, after: 'download weights 0',
    run: (f) => ({ downloads: { 'weights 0': () => { f.put(path.join(`${f.modelFiles[0].filePath}.download.hf-download`, 'x'), 'part'); netDown(); } } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: net down',
      files: { runtime: 'new' },
      steps: ['delete weights 0.download.hf-download', 'save error', 'show error/error', 'read memory'],
    },
  },
  'the downloader finds a wrong checksum': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ downloads: { 'weights 0': leavesPart(wrongPin) } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: pin',
      files: { runtime: 'new' },
      steps: [
        'delete weights 0.download', 'delete weights 0.download.meta.json', 'delete runtime.backup (locked)',
        'save error', 'show error/error', 'read memory',
      ],
    },
  },
  'cancelled in the download': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ downloads: { 'weights 0': leavesPart(cancel) } }),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'damaged' },
      steps: [
        'delete weights 0.download', 'delete weights 0.download.meta.json', 'delete runtime (locked)',
        'runtime.backup -> runtime (locked)', 'show cancelled/notConfigured 0%', 'read memory',
      ],
    },
  },
  'cancelled in the download, a good runtime was there': {
    seed: ready, after: 'download weights 0', run: () => ({ downloads: { 'weights 0': cancel } }),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'new' },
      steps: ['show cancelled/notConfigured 0%', 'read memory'],
    },
  },
  'cancelled right after the download': {
    seed: damagedRuntime, after: 'download weights 0', run: () => abortAfterDownload('weights 0', 'weights'),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'damaged' },
      steps: [
        'delete weights 0.download', 'delete runtime (locked)', 'runtime.backup -> runtime (locked)',
        'show cancelled/notConfigured 0%', 'read memory',
      ],
    },
  },
  'cancelled while the new file is checked': {
    seed: damagedRuntime, after: 'download weights 0', run: () => abortAt('read weights 0.download'),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'damaged' },
      steps: [
        'show validating 100%', 'delete weights 0.download', 'delete runtime (locked)',
        'runtime.backup -> runtime (locked)', 'show cancelled/notConfigured 0%', 'read memory',
      ],
    },
  },
  'the new file cannot be read': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ on: { 'read weights 0.download': failWith('read failed') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: read failed',
      files: { runtime: 'new' },
      steps: [
        'show validating 100%', 'delete weights 0.download', 'delete runtime.backup (locked)', 'save error',
        'show error/error', 'read memory',
      ],
    },
  },
  'the new file is wrong': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ downloads: { 'weights 0': writes('wrong') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: Downloaded summary setup artifact checksum does not match the pinned checksum.',
      files: { runtime: 'new' },
      steps: [
        'show validating 100%', 'delete weights 0.download', 'delete runtime.backup (locked)', 'save error',
        'show error/error', 'read memory',
      ],
    },
  },
  'the new file cannot be moved in': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ on: { 'weights 0.download -> weights 0': failWith('in use') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: in use',
      files: { runtime: 'new' },
      steps: [
        'show validating 100%', 'delete weights 0.download', 'delete runtime.backup (locked)', 'save error',
        'show error/error', 'read memory',
      ],
    },
  },
  'the smoke test fails on a first install': {
    seed: () => {}, after: 'download weights 0', run: () => ({ on: { 'smoke test': failWith('smoke failed') } }),
    expect: {
      ends: 'returns error (checked)',
      record: 'error, check error, error as shown',
      shows: 'error/error: smoke failed',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: [
        'show validating 100%', 'weights 0.download -> weights 0 (locked)', 'show validating 100%', 'smoke test',
        'save error', 'show error/error', 'read memory',
      ],
    },
  },
  'cancelled in the smoke test of a first install': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ on: { 'smoke test': cancel } }),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'damaged' },
      steps: [
        'show validating 100%', 'weights 0.download -> weights 0 (locked)', 'show validating 100%', 'smoke test',
        'delete runtime (locked)', 'runtime.backup -> runtime (locked)', 'delete weights 0 (locked)',
        'show cancelled/notConfigured 0%', 'read memory',
      ],
    },
  },
  'the last record cannot be saved': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ on: { save: failWith('disk full') } }),
    expect: {
      ends: 'throws disk full',
      record: 'none',
      shows: 'validating 100%: Checking the Summaries & Chat model…',
      files: { 'weights 0': 'weights', runtime: 'new' },
      steps: [
        'show validating 100%', 'weights 0.download -> weights 0 (locked)', 'show validating 100%', 'smoke test',
        'delete runtime.backup (locked)',
      ],
    },
  },
  // A record that cannot be saved changes nothing in what stays on disk.
  'the download fails, and the record cannot be saved': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ downloads: { 'weights 0': netDown }, on: { save: failWith('disk full') } }),
    expect: {
      ends: 'throws disk full',
      record: 'none',
      shows: 'extracting-runtime 45%: Installing the Summaries & Chat runtime…',
      files: { runtime: 'new' },
      steps: ['delete runtime.backup (locked)'],
    },
  },
  'cancelled in the download, and the record cannot be saved': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ downloads: { 'weights 0': cancel }, on: { save: failWith('disk full') } }),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'damaged' },
      steps: [
        'delete runtime (locked)', 'runtime.backup -> runtime (locked)', 'show cancelled/notConfigured 0%',
        'read memory',
      ],
    },
  },
  'cancelled while the new file is checked, and the record cannot be saved': {
    seed: damagedRuntime, after: 'download weights 0', run: () => abortAt('read weights 0.download', { save: failWith('disk full') }),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'damaged' },
      steps: [
        'show validating 100%', 'delete weights 0.download', 'delete runtime (locked)',
        'runtime.backup -> runtime (locked)', 'show cancelled/notConfigured 0%', 'read memory',
      ],
    },
  },
  'the new file is wrong, and the record cannot be saved': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ downloads: { 'weights 0': writes('wrong') }, on: { save: failWith('disk full') } }),
    expect: {
      ends: 'throws disk full',
      record: 'none',
      shows: 'validating 100%: Verifying the Summaries & Chat model download…',
      files: { runtime: 'new' },
      steps: ['show validating 100%', 'delete weights 0.download', 'delete runtime.backup (locked)'],
    },
  },
  'the new file cannot be moved in, and the record cannot be saved': {
    seed: damagedRuntime, after: 'download weights 0',
    run: () => ({ on: { 'weights 0.download -> weights 0': failWith('in use'), save: failWith('disk full') } }),
    expect: {
      ends: 'throws disk full',
      record: 'none',
      shows: 'validating 100%: Verifying the Summaries & Chat model download…',
      files: { runtime: 'new' },
      steps: ['show validating 100%', 'delete weights 0.download', 'delete runtime.backup (locked)'],
    },
  },
  'cancelled in the smoke test of a first install, and the record cannot be saved': {
    seed: damagedRuntime, after: 'download weights 0', run: () => ({ on: { 'smoke test': cancel, save: failWith('disk full') } }),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'damaged' },
      steps: [
        'show validating 100%', 'weights 0.download -> weights 0 (locked)', 'show validating 100%', 'smoke test',
        'delete runtime (locked)', 'runtime.backup -> runtime (locked)', 'delete weights 0 (locked)',
        'show cancelled/notConfigured 0%', 'read memory',
      ],
    },
  },

  // Two model files.
  'both files arrive': {
    kind: 'sharded', seed: () => {}, after: 'show downloading 0%', run: () => ({}),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'shard one', 'weights 1': 'shard two, longer', runtime: 'new' },
      steps: [
        'download archive 0', 'download archive 1', 'runtime.staging -> runtime (locked)', 'download weights 0',
        'show validating 60.12%', 'weights 0.download -> weights 0 (locked)', 'download weights 1', 'show validating 100%',
        'weights 1.download -> weights 1 (locked)', 'show validating 100%', 'smoke test', 'save ready',
        'show ready/ready 100%', 'read memory',
      ],
    },
  },
  'the first file was there': {
    kind: 'sharded', seed: (f) => { ready(f); f.putWeights(0); }, after: 'show downloading 0%', run: () => ({}),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'shard one', 'weights 1': 'shard two, longer', runtime: 'new' },
      steps: [
        'show validating 34.62%', 'download weights 1', 'show validating 100%', 'weights 1.download -> weights 1 (locked)',
        'show validating 100%', 'smoke test', 'save ready', 'show ready/ready 100%', 'read memory',
      ],
    },
  },
  'the first file was there, damaged': {
    kind: 'sharded', seed: (f) => { ready(f); f.putWeights(0, 'damaged'); }, after: 'show downloading 0%', run: () => ({}),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'shard one', 'weights 1': 'shard two, longer', runtime: 'new' },
      steps: [
        'delete weights 0 (locked)', 'download weights 0', 'show validating 34.62%',
        'weights 0.download -> weights 0 (locked)', 'download weights 1', 'show validating 100%',
        'weights 1.download -> weights 1 (locked)', 'show validating 100%', 'smoke test', 'save ready',
        'show ready/ready 100%', 'read memory',
      ],
    },
  },
  'a damaged first file cannot be removed': {
    kind: 'sharded', seed: (f) => { ready(f); f.putWeights(0, 'damaged'); }, after: 'show downloading 0%',
    run: () => ({ on: { 'delete weights 0': failWith('in use') } }),
    expect: {
      ends: 'returns ready (checked)',
      record: 'ready, check ready, error null (default)',
      shows: 'ready/ready 100%: Local summary model is ready.',
      files: { 'weights 0': 'shard one', 'weights 1': 'shard two, longer', runtime: 'new' },
      steps: [
        'download weights 0', 'show validating 34.62%', 'weights 0.download -> weights 0 (locked)', 'download weights 1',
        'show validating 100%', 'weights 1.download -> weights 1 (locked)', 'show validating 100%', 'smoke test',
        'save ready', 'show ready/ready 100%', 'read memory',
      ],
    },
  },
  'the first file was there and cannot be read': {
    kind: 'sharded', seed: (f) => { ready(f); f.putWeights(0); }, after: 'show downloading 0%',
    run: () => ({ on: { 'read weights 0': failWith('read failed') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: read failed',
      files: { 'weights 0': 'shard one', runtime: 'new' },
      steps: ['save error', 'show error/error', 'read memory'],
    },
  },
  'cancelled while the first file, already there, is checked': {
    kind: 'sharded', seed: (f) => { ready(f); f.putWeights(0); earlier(f); }, after: 'show downloading 0%',
    run: () => abortAt('read weights 0'),
    expect: {
      ends: 'returns error',
      record: 'error, check notConfigured, error Earlier. (default)',
      shows: 'cancelled/error 0%: Summaries & Chat setup was cancelled.',
      files: { 'weights 0': 'shard one', runtime: 'new' },
      steps: ['show cancelled/error 0%', 'read memory'],
    },
  },
  'cancelled while the first file, already there but damaged, is checked': {
    kind: 'sharded', seed: (f) => { ready(f); f.putWeights(0, 'damaged'); earlier(f); }, after: 'show downloading 0%',
    run: () => abortAt('read weights 0'),
    expect: {
      ends: 'returns error',
      record: 'error, check notConfigured, error Earlier. (default)',
      shows: 'cancelled/error 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'new', 'weights 0': 'damaged' },
      steps: ['show cancelled/error 0%', 'read memory'],
    },
  },
  'cancelled in the second file, the first one was there with a record': {
    kind: 'sharded', seed: (f) => { damagedRuntime(f); f.putWeights(0); earlier(f); }, after: 'download weights 1',
    run: () => ({ downloads: { 'weights 1': cancel } }),
    expect: {
      ends: 'returns error',
      record: 'error, check notConfigured, error Earlier. (default)',
      shows: 'cancelled/error 0%: Summaries & Chat setup was cancelled.',
      files: { 'weights 0': 'shard one', runtime: 'damaged' },
      steps: [
        'delete runtime (locked)', 'runtime.backup -> runtime (locked)', 'show cancelled/error 0%', 'read memory',
      ],
    },
  },
  'cancelled in the second file, the first one was there without a record': {
    kind: 'sharded', seed: (f) => { ready(f); f.putWeights(0); }, after: 'download weights 1',
    run: () => ({ downloads: { 'weights 1': cancel } }),
    expect: {
      ends: 'returns notConfigured',
      record: 'notConfigured, check notConfigured, error null',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { 'weights 0': 'shard one', runtime: 'new' },
      steps: ['save notConfigured', 'show cancelled/notConfigured 0%', 'read memory'],
    },
  },
  'cancelled in the second file, the first one is from this run': {
    kind: 'sharded', seed: damagedRuntime, after: 'download weights 1', run: () => ({ downloads: { 'weights 1': leavesPart(cancel) } }),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'damaged' },
      steps: [
        'delete weights 1.download', 'delete weights 1.download.meta.json', 'delete runtime (locked)',
        'runtime.backup -> runtime (locked)', 'delete weights 0 (locked)', 'show cancelled/notConfigured 0%',
        'read memory',
      ],
    },
  },
  'cancelled right after the second file': {
    kind: 'sharded', seed: ready, after: 'download weights 1', run: () => abortAfterDownload('weights 1', 'shard two, longer'),
    expect: {
      ends: 'returns notConfigured',
      record: 'none',
      shows: 'cancelled/notConfigured 0%: Summaries & Chat setup was cancelled.',
      files: { runtime: 'new' },
      steps: [
        'delete weights 1.download', 'delete weights 0 (locked)', 'show cancelled/notConfigured 0%', 'read memory',
      ],
    },
  },
  'cancelled while the second file is checked': {
    kind: 'sharded', seed: (f) => { ready(f); f.putWeights(0); earlier(f); }, after: 'download weights 1',
    run: () => abortAt('read weights 1.download'),
    expect: {
      ends: 'returns error',
      record: 'error, check notConfigured, error Earlier. (default)',
      shows: 'cancelled/error 0%: Summaries & Chat setup was cancelled.',
      files: { 'weights 0': 'shard one', runtime: 'new' },
      steps: ['show validating 100%', 'delete weights 1.download', 'show cancelled/error 0%', 'read memory'],
    },
  },
  'the second file fails': {
    kind: 'sharded', seed: () => {}, after: 'download weights 1', run: () => ({ downloads: { 'weights 1': netDown } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: net down',
      files: { 'weights 0': 'shard one', runtime: 'new' },
      steps: ['save error', 'show error/error', 'read memory'],
    },
  },
  'the second file stops and can go on later': {
    kind: 'sharded', seed: () => {}, after: 'download weights 1', run: () => ({ downloads: { 'weights 1': leavesPart(netDown) } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: net down',
      files: { 'weights 0': 'shard one', 'weights 1.download': 'part', 'weights 1.download.meta.json': '{}', runtime: 'new' },
      steps: ['save error', 'show error/error', 'read memory'],
    },
  },
  'the downloader finds a wrong checksum in the second file': {
    kind: 'sharded', seed: damagedRuntime, after: 'download weights 1', run: () => ({ downloads: { 'weights 1': leavesPart(wrongPin) } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: pin',
      files: { 'weights 0': 'shard one', runtime: 'new' },
      steps: [
        'delete weights 1.download', 'delete weights 1.download.meta.json', 'delete runtime.backup (locked)',
        'save error', 'show error/error', 'read memory',
      ],
    },
  },
  'the second file cannot be read': {
    kind: 'sharded', seed: damagedRuntime, after: 'download weights 1', run: () => ({ on: { 'read weights 1.download': failWith('read failed') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: read failed',
      files: { 'weights 0': 'shard one', runtime: 'new' },
      steps: [
        'show validating 100%', 'delete weights 1.download', 'delete runtime.backup (locked)', 'save error',
        'show error/error', 'read memory',
      ],
    },
  },
  'the second file is wrong': {
    kind: 'sharded', seed: damagedRuntime, after: 'download weights 1', run: () => ({ downloads: { 'weights 1': writes('wrong') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: Downloaded summary setup artifact checksum does not match the pinned checksum.',
      files: { 'weights 0': 'shard one', runtime: 'new' },
      steps: [
        'show validating 100%', 'delete weights 1.download', 'delete runtime.backup (locked)', 'save error',
        'show error/error', 'read memory',
      ],
    },
  },
  'the second file cannot be moved in': {
    kind: 'sharded', seed: damagedRuntime, after: 'download weights 1',
    run: () => ({ on: { 'weights 1.download -> weights 1': failWith('in use') } }),
    expect: {
      ends: 'returns error',
      record: 'error, check error, error as shown',
      shows: 'error/error: in use',
      files: { 'weights 0': 'shard one', runtime: 'new' },
      steps: [
        'show validating 100%', 'delete weights 1.download', 'delete runtime.backup (locked)', 'save error',
        'show error/error', 'read memory',
      ],
    },
  },
  'cancelled in the smoke test, the first file was there': {
    kind: 'sharded', seed: (f) => { ready(f); f.putWeights(0); earlier(f); }, after: 'download weights 1',
    run: () => ({ on: { 'smoke test': cancel } }),
    expect: {
      ends: 'returns error',
      record: 'error, check notConfigured, error Earlier. (default)',
      shows: 'cancelled/error 0%: Summaries & Chat setup was cancelled.',
      files: { 'weights 0': 'shard one', runtime: 'new' },
      steps: [
        'show validating 100%', 'weights 1.download -> weights 1 (locked)', 'show validating 100%', 'smoke test',
        'delete weights 1 (locked)', 'show cancelled/error 0%', 'read memory',
      ],
    },
  },
};

for (const [name, { kind, seed, run, after, expect }] of Object.entries(CASES)) {
  test(`model files: ${name}`, async (t) => {
    const f = createSummaryFixture(t, { kind });
    seed(f);
    const result = await f.run(run(f));
    assert.deepEqual({ ...outcomeOf(f, result), steps: result.after(after) }, expect);
  });
}

test('a file system that cannot rename stops the setup before anything is removed', async (t) => {
  const f = createSummaryFixture(t);
  f.installRuntime();
  const result = await f.run({ fsMethods: { renameSync: undefined } });
  assert.equal(result.error.message, 'File system does not support installing summary setup artifacts.');
  assert.deepEqual(result.files, { 'weights 0.download': 'weights', runtime: 'new' });
  assert.equal(result.record, null);
  assert.deepEqual(result.after('download weights 0'), ['show validating 100%']);
});

test('a file that matched its pin in this run stays, however the next file fails', async (t) => {
  const failures = {
    'a wrong file': { downloads: { 'weights 1': writes('wrong') } },
    'a wrong file, found by the downloader': { downloads: { 'weights 1': wrongPin } },
    'an unreadable file': { on: { 'read weights 1.download': failWith('unreadable') } },
    'a file that cannot move in': { on: { 'weights 1.download -> weights 1': failWith('in use') } },
  };
  for (const [name, failure] of Object.entries(failures)) {
    const f = createSummaryFixture(t, { kind: 'sharded' });
    f.installRuntime();
    f.putWeights(0);
    const result = await f.run(failure);
    assert.equal(result.record.entry.status, 'error', name);
    assert.deepEqual(result.files, { 'weights 0': 'shard one', runtime: 'new' }, name);
  }
});

test('a download that fails leaves the other files alone, checked or not', async (t) => {
  const f = createSummaryFixture(t, { kind: 'sharded' });
  damagedRuntime(f);
  f.putWeights(1, 'not checked');
  const result = await f.run({ downloads: { 'weights 0': netDown } });
  assert.equal(result.record.entry.status, 'error');
  assert.deepEqual(result.files, { 'weights 1': 'not checked', runtime: 'new' });
});

test('a cancel in the runtime download also removes a part that an earlier run left', async (t) => {
  const repair = createSummaryFixture(t);
  repair.putWeights(0);
  repair.put(path.join(repair.oldRuntimeDir, 'extract', repair.runtime.executableName), 'old');
  repair.saveRecord('ready');
  const part = ['delete weights 0.download', 'delete weights 0.download.meta.json'];
  for (const [f, kept, steps] of [
    [createSummaryFixture(t), {}, [...part, 'show cancelled/notConfigured 0%', 'read memory']],
    [repair, { 'weights 0': 'weights', 'old runtime': 'old' }, [...part, 'show cancelled/ready 0%', 'read memory']],
  ]) {
    f.put(`${f.modelFiles[0].filePath}.download`, 'part');
    f.put(`${f.modelFiles[0].filePath}.download.meta.json`, '{}');
    const result = await f.run({ downloads: { 'archive 0': cancel } });
    assert.deepEqual(result.after('delete runtime.staging'), steps);
    assert.deepEqual(result.files, kept);
  }
});

test('a file that the downloader hashed against the pin is not hashed again before it moves in', async (t) => {
  for (const [verified, reads] of [['weights', 0], ['other', 1]]) {
    const f = createSummaryFixture(t);
    f.installRuntime();
    let read = 0;
    const result = await f.run({
      downloads: { 'weights 0': writes('weights', () => ({ verifiedSha256: sha256(verified) })) },
      on: { 'read weights 0.download': () => { read += 1; } },
    });
    assert.equal(result.status.features.summary.status, 'ready');
    assert.equal(read, reads, verified);
  }
});

// What a downloader reports, and what is shown for it.
const PROGRESS = [
  [{ percent: 50, downloaded: 3, total: 7 }, [50, 3, 7], [67.31, 12, 26]],
  [{ percent: 250, downloaded: 9, total: 7 }, [100, 7, 7], [100, 18, 26]],
  [{ downloaded: 3 }, [undefined, 3, 7], [46.15, 12, 26]],
  [{}, [undefined, undefined, 7], [undefined, 9, 26]],
  [{ percent: 20, downloaded: 2, speedBytesPerSec: 4, etaSeconds: 99 }, [20, 2, 7, 4, 99], [47.69, 11, 26, 4, 4]],
  [{ percent: 20, downloaded: 17, speedBytesPerSec: 4, etaSeconds: 99 }, [20, 7, 7, 4, 99], [47.69, 26, 26, 4, 0]],
  [{ percent: 20, downloaded: 2, speedBytesPerSec: -1, etaSeconds: -1 }, [20, 2, 7], [47.69, 11, 26]],
  [{ phase: 'validating', downloaded: 7 }, [100, 7, 7], [100, 16, 26]],
  [{ phase: 'downloaded', percent: 50, downloaded: 7 }, [50, 7, 7], [67.31, 16, 26]],
];

for (const [kind, column, file] of [['single', 1, 'weights 0'], ['sharded', 2, 'weights 1']]) {
  test(`the progress of ${file} of a ${kind} model`, async (t) => {
    const f = createSummaryFixture(t, { kind });
    f.installRuntime();
    if (kind === 'sharded') f.putWeights(0);
    const shown = [];
    let watching = false;
    await f.run({
      downloads: {
        [file]: ({ onProgress }) => {
          watching = true;
          for (const [progress] of PROGRESS) onProgress(progress);
          watching = false;
          netDown();
        },
      },
      options: { emitProgress: (event) => watching && shown.push(event), cancelSignal: new AbortController().signal },
    });
    PROGRESS.forEach((row, index) => {
      const event = shown[index];
      const [percent, downloaded, total, speed, eta] = row[column];
      const checking = Boolean(row[0].phase);
      assert.deepEqual({ ...event }, {
        feature: 'summary', modelId: f.modelId, phase: checking ? 'validating' : 'downloading',
        message: checking ? 'Verifying the Summaries & Chat model download…' : 'Downloading the Summaries & Chat model…',
        ...(percent === undefined ? {} : { percent }),
        ...(downloaded === undefined ? {} : { downloadedBytes: downloaded }),
        ...(total === undefined ? {} : { totalBytes: total }),
        ...(speed === undefined ? {} : { speedBytesPerSec: speed }),
        ...(eta === undefined ? {} : { etaSeconds: eta }),
      }, JSON.stringify(row[0]));
    });
  });
}

test('progress is silent after a cancel', async (t) => {
  const f = createSummaryFixture(t);
  f.installRuntime();
  const controller = new AbortController();
  const result = await f.run({
    downloads: { 'weights 0': ({ onProgress }) => { controller.abort(); onProgress({ percent: 50 }); cancel(); } },
    options: { cancelSignal: controller.signal },
  });
  assert.deepEqual(result.events.map((event) => event.phase), ['downloading', 'cancelled']);
});

test('the runtime and the model share the progress bar by their size', async (t) => {
  const f = createSummaryFixture(t);
  const { events } = await f.run({ downloads: { 'weights 0': ({ onProgress }) => { onProgress({ percent: 0 }); netDown(); } } });
  const start = events.filter((event) => event.phase === 'downloading').at(-1).percent;
  const bytes = f.runtime.artifacts.reduce((sum, archive) => sum + archive.sizeBytes, 0);
  assert.equal(start, Math.min(45, Math.round((bytes / (bytes + 7)) * 95)));
  assert.equal(events.filter((event) => event.phase === 'extracting-runtime').at(-1).percent, start);

  const installed = createSummaryFixture(t);
  installed.putWeights(0);
  const repair = await installed.run();
  assert.equal(repair.events.filter((event) => event.phase === 'extracting-runtime').at(-1).percent, 95);
});

test('each downloader gets the pins of the file it fetches', async (t) => {
  const python = { pythonExe: 'python', backendPath: 'backend' };
  for (const kind of ['single', 'sharded']) {
    const f = createSummaryFixture(t, { kind });
    f.installRuntime();
    const direct = [];
    const helper = [];
    const { signal } = new AbortController();
    const seen = (list) => ({ onProgress, onStartedAgain, ...request }) => {
      assert.equal(typeof onProgress, 'function');
      list.push(request);
      fs.writeFileSync(request.destinationPath, f.weights[list.length - 1]);
    };
    const options = { downloader: seen(direct), huggingFaceDownloader: seen(helper), cancelSignal: signal };
    assert.equal((await f.run({ options })).status.features.summary.status, 'ready');
    const expected = f.modelFiles.map((file, index) => ({
      url: file.downloadUrl, destinationPath: `${file.filePath}.download`, expectedSizeBytes: f.weights[index].length,
      expectedSha256: sha256(f.weights[index]), cancelSignal: signal, userDataDir: f.userDataDir,
    }));
    assert.deepEqual(direct, expected);
    assert.equal(helper.length, 0, 'the helper needs Python and the backend');

    f.modelFiles.forEach((file) => fs.rmSync(file.filePath));
    const unreachable = async () => { throw Object.assign(new Error('no route'), { failureCode: 'SOURCE_UNREACHABLE' }); };
    assert.equal((await f.run({ options: { ...options, ...python, downloader: unreachable } })).status.features.summary.status, 'ready');
    helper.forEach(({ artifact, fsModule, ...request }, index) => {
      assert.deepEqual(request, { ...expected[index], ...python });
      assert.equal(typeof fsModule.existsSync, 'function');
      const file = f.modelFiles[index];
      assert.equal(artifact.modelId, f.modelId);
      assert.deepEqual([artifact.fileName, artifact.sha256, artifact.downloadUrl], [file.fileName, file.sha256, file.downloadUrl]);
      assert.equal(artifact.source.repo, f.artifact.source.repo);
      assert.deepEqual(
        [artifact.source.fileName, artifact.source.lfsSha256, artifact.source.downloadUrl], [file.fileName, file.sha256, file.downloadUrl],
      );
      if (kind === 'sharded') {
        assert.deepEqual(
          [artifact.estimatedSizeBytes, artifact.source.sizeBytes, artifact.source.repoPath],
          [file.sizeBytes, file.sizeBytes, file.repoPath || file.fileName],
        );
      }
    });
    assert.equal(helper.length, f.modelFiles.length);
  }
});

test('a cancelled check after a failed one keeps the failure', async (t) => {
  const f = createSummaryFixture(t);
  f.putWeights(0);
  f.installRuntime();
  const failed = await f.run({ on: { 'smoke test': failWith('smoke failed') } });
  assert.equal(failed.record.entry.status, 'error');
  assert.equal(failed.record.isDefault, false);
  const cancelled = await f.run({ on: { 'smoke test': cancel } });
  assert.deepEqual(cancelled.record, failed.record);
  assert.equal(cancelled.last.status, 'error');
});

test('the backup of a damaged runtime goes once the outcome is known', async (t) => {
  const f = createSummaryFixture(t, { kind: 'sharded' });
  damagedRuntime(f);
  const stopped = await f.run({ downloads: { 'weights 1': netDown } });
  assert.deepEqual(stopped.files, { 'weights 0': 'shard one', runtime: 'new' });
  // An earlier version left one beside a good runtime.
  f.put(path.join(`${f.runtimeDir}.backup`, 'extract', f.runtime.executableName), 'damaged');
  const good = await f.run();
  assert.equal(good.status.features.summary.status, 'ready');
  assert.deepEqual(good.files, { 'weights 0': 'shard one', 'weights 1': f.weights[1], runtime: 'new' });
  f.put(path.join(`${f.runtimeDir}.backup`, 'extract', f.runtime.executableName), 'damaged');
  assert.equal((await f.run()).files['runtime.backup'], undefined, 'a check removes it too');
});

test('a cancel in the runtime download keeps the record of a model file that stays on disk', async (t) => {
  const f = createSummaryFixture(t, { kind: 'sharded' });
  f.putWeights(0);
  earlier(f);
  const result = await f.run({ downloads: { 'archive 0': cancel } });
  assert.deepEqual([result.record.entry.status, result.record.entry.error], ['error', 'Earlier.']);
  assert.deepEqual(result.files, { 'weights 0': 'shard one' });
});

test('a wrong first file leaves a second file that was never checked', async (t) => {
  for (const wrong of [writes('wrong'), wrongPin]) {
    const f = createSummaryFixture(t, { kind: 'sharded' });
    f.installRuntime();
    f.putWeights(1);
    const result = await f.run({ downloads: { 'weights 0': wrong } });
    assert.equal(result.record.entry.status, 'error');
    assert.deepEqual(result.files, { 'weights 1': f.weights[1], runtime: 'new' });
    // The next setup checks it before it is used.
    f.putWeights(1, 'damaged');
    const next = await f.run();
    assert.equal(next.status.features.summary.status, 'ready');
    assert.deepEqual(next.files, { 'weights 0': 'shard one', 'weights 1': f.weights[1], runtime: 'new' });
  }
});

test('no saved or shown error holds a local path', async (t) => {
  const f = createSummaryFixture(t);
  ready(f);
  const { filePath } = f.modelFiles[0];
  const other = path.join(os.homedir(), 'My Models', 'llama cli.exe');
  for (const [text, expected] of [
    [`EPERM: operation not permitted, rename '${filePath}.download' -> '${filePath}'`,
      "EPERM: operation not permitted, rename '[path]' -> '[path]'"],
    [`spawn ${other} ENOENT`, null],
    ['open /opt/models/weights.gguf failed', 'open [path] failed'],
    ['The download stopped at 3 / 7 GB (HTTP 503).', 'The download stopped at 3 / 7 GB (HTTP 503).'],
  ]) {
    const { record, last } = await f.run({ on: { 'weights 0.download -> weights 0': failWith(text) } });
    assert.equal(record.entry.status, 'error');
    for (const shown of [record.entry.error, record.entry.lastValidation.message, last.message]) {
      if (expected) assert.equal(shown, expected);
      assert.ok(!shown.toLowerCase().includes(os.homedir().toLowerCase()), shown);
      assert.ok(!shown.includes(path.basename(os.homedir())), shown);
    }
  }
});

test('a paused setup goes on where it stopped: runtime, finished file and part', async (t) => {
  const f = createSummaryFixture(t, { kind: 'sharded' });
  const archives = f.runtime.artifacts.map((archive, index) => [archive.downloadUrl, `archive ${index}`]);
  const [one, two] = f.modelFiles.map((file) => file.downloadUrl);
  const server = await serveFiles(t, Object.fromEntries([...archives, [one, f.weights[0]], [two, f.weights[1]]]));
  const options = (more) => ({ options: { downloader: downloadKept, ...more } });
  const libraryRow = (status) => status.summaryLibrary.models.find((model) => model.modelId === f.modelId);
  const paused = await f.run(options({ cancelSignal: server.pauseAt(two, 6) }));
  assert.equal(paused.last.message, 'Paused. Resume where you left off.');
  assert.deepEqual(server.ask(), [...archives.map(([url]) => url), one, two]);
  const savedBytes = archives.map(([, text]) => text).join('').length + f.weights[0].length + 6;
  assert.equal(libraryRow(paused.status).downloadFacts.savedBytes, savedBytes);
  assert.equal(Object.keys(paused.files).some((name) => name.startsWith('weights')), false);

  const resumed = await f.run(options());
  assert.deepEqual(server.ask(), [`${two} from 6`]);
  assert.equal(resumed.status.features.summary.status, 'ready');
  const downloading = resumed.events.filter(({ phase, downloadedBytes }) => phase === 'downloading' && downloadedBytes >= 0);
  assert.ok(downloading.length > 0 && downloading.every((event) => event.continuedFromBytes === f.weights[0].length + 6));
  assert.deepEqual(listParts(f.userDataDir), []);
});

test('without a connection a saved part waits, and the helper does not start the file again', async (t) => {
  const f = createSummaryFixture(t);
  f.installRuntime();
  const url = f.modelFiles[0].downloadUrl;
  const server = await serveFiles(t, { [url]: f.weights[0] });
  await f.run({ options: { downloader: downloadKept, cancelSignal: server.pauseAt(url, 3) } });
  const helper = [];
  const offline = async () => { throw Object.assign(new Error('no route'), { failureCode: 'SOURCE_UNREACHABLE' }); };
  const run = await f.run({ options: { downloader: offline, pythonExe: 'python', backendPath: 'backend', huggingFaceDownloader: async () => helper.push('asked') } });
  assert.deepEqual([helper, run.last.message, listParts(f.userDataDir).length], [[], 'no route', 2]);
});

test('what only the helper can get past asks the helper, and what it leaves goes', async (t) => {
  for (const [name, answer] of [
    ['a reset before any answer', (response, request) => request.socket.resetAndDestroy()],
    ['a redirect to a host that is not on the list', (response) => { response.writeHead(302, { location: 'https://files.example.com/x' }); response.end(); }],
  ]) {
    await t.test(name, async (inner) => {
      inner.mock.method(console, 'warn', () => {});
      const f = createSummaryFixture(inner);
      f.installRuntime();
      await serveHttpsLocally(inner, (_url, response, request) => answer(response, request));
      const asked = [];
      const huggingFaceDownloader = async ({ destinationPath }) => {
        asked.push(path.basename(destinationPath));
        fs.mkdirSync(`${destinationPath}.hf-download`);
        fs.writeFileSync(`${destinationPath}.hf-download/blob.incomplete`, 'half');
        throw new Error('the helper lost its connection');
      };
      const run = await f.run({ options: { downloader: downloadKept, pythonExe: 'python', backendPath: 'backend', huggingFaceDownloader } });
      assert.deepEqual([asked.length, run.last.message], [1, 'the helper lost its connection']);
      assert.equal(Object.keys(run.files).some((file) => file.includes('hf-download')), false);
    });
  }
});

test('removing a paused model leaves the runtime that another paused model needs', async (t) => {
  for (const isOtherPaused of [true, false]) {
    const f = createSummaryFixture(t);
    f.installRuntime();
    const other = f.catalog.summary.models.map((model) => getSummaryArtifactForPlatform(model.id, f.platform, f.arch, f.catalog))
      .find((artifact) => artifact && artifact.sha256 !== f.artifact.sha256 && getSummaryRuntimeArtifactForPlatform(f.platform, f.arch, f.catalog, artifact.modelId)?.id === f.runtime.id);
    const [file] = getSummaryArtifactFilePaths(f.userDataDir, other);
    const part = path.join(f.userDataDir, 'ai-addons', 'download-parts', `${file.sha256}-${sha256(file.downloadUrl).slice(0, 16)}.part`);
    if (isOtherPaused) {
      f.put(part, 'half');
      f.put(`${part}.meta.json`, JSON.stringify({ url: file.downloadUrl, etag: '"one"' }));
    }
    await removeSummaryModel({ userDataDir: f.userDataDir, platform: f.platform, arch: f.arch, modelId: f.modelId, catalog: f.catalog });
    assert.deepEqual([fs.existsSync(f.runtimeDir), fs.existsSync(part)], [isOtherPaused, isOtherPaused]);
  }
});

test('removing a model that was paused removes its parts', async (t) => {
  const f = createSummaryFixture(t);
  f.installRuntime();
  const url = f.modelFiles[0].downloadUrl;
  const server = await serveFiles(t, { [url]: f.weights[0] });
  await f.run({ options: { downloader: downloadKept, cancelSignal: server.pauseAt(url, 3) } });
  assert.equal(listParts(f.userDataDir).length, 2);
  await removeSummaryModel({ userDataDir: f.userDataDir, platform: f.platform, arch: f.arch, modelId: f.modelId, catalog: f.catalog });
  assert.deepEqual(listParts(f.userDataDir), []);
});
