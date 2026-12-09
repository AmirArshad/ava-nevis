'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  REPO_ROOT,
  validateOutputDirOutsideRepo,
  computeSummaryStats,
  computeRtf,
  computeRealtimeX,
  parseProcStatusMemory,
  parseNvidiaSmiMemoryMiB,
  parseCliArgs,
  classifyProcRole,
} = require('../../scripts/benchmarks/v0_5_performance_baseline');
const { createSummaryProcessSlot } = require('../../src/main/summary-process-slot');

test('validateOutputDirOutsideRepo refuses repo root, nested repo paths, and symlinks into repo', () => {
  assert.throws(
    () => validateOutputDirOutsideRepo(REPO_ROOT),
    /Refusing --output-dir inside the git repository root/,
  );
  assert.throws(
    () => validateOutputDirOutsideRepo(path.join(REPO_ROOT, 'dist', 'perf-out')),
    /Refusing --output-dir inside the git repository root/,
  );
  assert.throws(
    () => validateOutputDirOutsideRepo(''),
    /--output-dir is required/,
  );

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-guard-test-'));
  try {
    const symlinkIntoRepo = path.join(tmpBase, 'repo-link');
    fs.symlinkSync(REPO_ROOT, symlinkIntoRepo, 'dir');
    assert.throws(
      () => validateOutputDirOutsideRepo(path.join(symlinkIntoRepo, 'nested')),
      /Refusing --output-dir inside the git repository root/,
    );

    const danglingSymlinkIntoRepo = path.join(tmpBase, 'dangling-repo-link');
    fs.symlinkSync(path.join(REPO_ROOT, 'nonexistent-child'), danglingSymlinkIntoRepo, 'dir');
    assert.throws(
      () => validateOutputDirOutsideRepo(path.join(danglingSymlinkIntoRepo, 'nested')),
      /Refusing --output-dir inside the git repository root/,
    );

    assert.throws(
      () => validateOutputDirOutsideRepo(path.dirname(REPO_ROOT)),
      /Refusing --output-dir containing the git repository root/,
    );

    const allowedOut = path.join(tmpBase, 'external-perf-out');
    const resolved = validateOutputDirOutsideRepo(allowedOut);
    const realpathSync = fs.realpathSync.native || fs.realpathSync;
    assert.equal(resolved, path.resolve(realpathSync(tmpBase), 'external-perf-out'));
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('validateOutputDirOutsideRepo refuses protected user config and HF cache paths', () => {
  const homeDir = os.homedir();
  assert.throws(
    () => validateOutputDirOutsideRepo(path.join(homeDir, '.config', 'avanevis')),
    /protected user directory/,
  );
  assert.throws(
    () => validateOutputDirOutsideRepo(path.join(homeDir, '.cache', 'huggingface', 'hub')),
    /protected user directory/,
  );
});

test('computeSummaryStats, computeRtf, and computeRealtimeX handle odd, even, empty, and invalid inputs', () => {
  assert.equal(computeSummaryStats([]), 'unavailable');
  assert.equal(computeSummaryStats([null, undefined, NaN]), 'unavailable');

  assert.deepEqual(computeSummaryStats([300, 100, 200]), {
    count: 3,
    median: 200,
    min: 100,
    max: 300,
    range: [100, 300],
  });
  assert.deepEqual(computeSummaryStats([40, 10, 30, 20]), {
    count: 4,
    median: 25,
    min: 10,
    max: 40,
    range: [10, 40],
  });

  assert.equal(computeRtf(150000, 300), 0.5);
  assert.equal(computeRealtimeX(150000, 300), 2);
  assert.equal(computeRtf(-1, 300), null);
  assert.equal(computeRtf(1000, 0), null);
  assert.equal(computeRealtimeX(0, 300), null);
  assert.equal(computeRealtimeX(1000, 0), null);
});

test('parseCliArgs validates flags, trial counts, suites, and required --output-dir', () => {
  assert.throws(() => parseCliArgs([]), /--output-dir is required/);
  assert.throws(() => parseCliArgs(['--output-dir', '/tmp/out', '--trials', '0']), /--trials must be a positive integer/);
  assert.throws(() => parseCliArgs(['--output-dir', '/tmp/out', '--suite', 'bogus']), /--suite must be one of/);
  assert.throws(() => parseCliArgs(['--output-dir', '/tmp/out', '--unknown']), /Unknown CLI option/);
  assert.throws(() => parseCliArgs(['--output-dir']), /Missing value for --output-dir/);

  const parsed = parseCliArgs([
    '--output-dir', '/tmp/avanevis-perf-test',
    '--trials', '3',
    '--suite', 'whisper',
    '--timeout-ms', '60000',
  ]);
  assert.equal(parsed.outputDir, '/tmp/avanevis-perf-test');
  assert.equal(parsed.trials, 3);
  assert.equal(parsed.suite, 'whisper');
  assert.equal(parsed.timeoutMs, 60000);

  const helpOnly = parseCliArgs(['--help']);
  assert.equal(helpOnly.help, true);
});

test('parseProcStatusMemory, parseNvidiaSmiMemoryMiB, and classifyProcRole parse proc/GPU metrics', () => {
  const statusSample = [
    'Name:\tpython3',
    'VmHWM:\t  123456 kB',
    'VmRSS:\t  100000 kB',
  ].join('\n');
  assert.deepEqual(parseProcStatusMemory(statusSample), {
    vmRssBytes: 100000 * 1024,
    vmHwmBytes: 123456 * 1024,
  });

  assert.equal(parseNvidiaSmiMemoryMiB('1629\n2450\n'), 2450);
  assert.equal(parseNvidiaSmiMemoryMiB(''), null);

  assert.equal(classifyProcRole(100, 100, '/opt/avanevis'), 'main');
  assert.equal(classifyProcRole(101, 100, '/opt/avanevis --type=renderer'), 'renderer');
  assert.equal(classifyProcRole(102, 100, '/opt/avanevis --type=gpu-process'), 'gpu');
  assert.equal(classifyProcRole(103, 100, '/opt/resources/python/bin/python3 -m transcription'), 'python');
});

test('summary-process-slot strictly enforces single-model-at-a-time invariant', async () => {
  let groupAlive = true;
  const slot = createSummaryProcessSlot({
    platform: 'linux',
    releaseTimeoutMs: 5,
    pollMs: 1,
    kill: (pid) => {
      assert.equal(pid, -700);
      if (!groupAlive) {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
    },
  });

  const first = Object.assign(new EventEmitter(), { pid: 700, avanevisProcessGroup: true });
  slot.spawnModel(() => first);
  assert.equal(slot.hasOutstandingProcess(), true);
  assert.equal(slot.hasActiveNonClosedProcess(), true);

  assert.throws(
    () => slot.spawnModel(() => assert.fail('must reject concurrent summary model')),
    { code: 'SUMMARY_MODEL_EXIT_UNCONFIRMED' },
  );

  first.emit('close', 0);
  await assert.rejects(slot.ensureExited(), { code: 'SUMMARY_MODEL_EXIT_UNCONFIRMED' });
  assert.throws(
    () => slot.spawnModel(() => assert.fail('must not release slot before process group exits')),
    { code: 'SUMMARY_MODEL_EXIT_UNCONFIRMED' },
  );

  groupAlive = false;
  await slot.ensureExited();
  assert.equal(slot.hasOutstandingProcess(), false);

  const second = Object.assign(new EventEmitter(), { pid: 701, avanevisProcessGroup: true });
  assert.equal(slot.spawnModel(() => second), second);
});
