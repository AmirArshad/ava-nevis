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
  parsePsProcessTable,
  parseNvidiaSmiMemoryMiB,
  parseCliArgs,
  classifyProcRole,
  summarizeE2e,
  summarizeWhisper,
  benchWaitForQueueReady,
  benchWaitForElement,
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

test('validateOutputDirOutsideRepo refuses protected user config, HF cache, and macOS Application Support/Caches paths', () => {
  const homeDir = os.homedir();
  assert.throws(
    () => validateOutputDirOutsideRepo(path.join(homeDir, '.config', 'avanevis')),
    /protected user directory/,
  );
  assert.throws(
    () => validateOutputDirOutsideRepo(path.join(homeDir, '.cache', 'huggingface', 'hub')),
    /protected user directory/,
  );
  assert.throws(
    () => validateOutputDirOutsideRepo(path.join(homeDir, 'Library', 'Application Support', 'AvaNevis')),
    /protected user directory/,
  );
  assert.throws(
    () => validateOutputDirOutsideRepo(path.join(homeDir, 'Library', 'Caches', 'avanevis', 'mlx_models')),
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
    '--mlx-source', '/tmp/custom-mlx/whisper-small-mlx',
  ]);
  assert.equal(parsed.outputDir, '/tmp/avanevis-perf-test');
  assert.equal(parsed.trials, 3);
  assert.equal(parsed.suite, 'whisper');
  assert.equal(parsed.timeoutMs, 60000);
  assert.equal(parsed.mlxSource, path.resolve('/tmp/custom-mlx/whisper-small-mlx'));

  const helpOnly = parseCliArgs(['--help']);
  assert.equal(helpOnly.help, true);
  assert.equal(parsed.keepTrials, false);
  assert.equal(parsed.modes, null);

  const diagnostic = parseCliArgs(['--output-dir', '/tmp/out', '--modes', 'cpu,cpu', '--keep-trials']);
  assert.deepEqual(diagnostic.modes, ['cpu']);
  assert.equal(diagnostic.keepTrials, true);
  assert.throws(() => parseCliArgs(['--output-dir', '/tmp/out', '--modes', 'cpu,tpu']), /--modes must be/);
});

// Timers that never fire model a hidden Electron window, where Chromium throttles
// renderer timers by seconds to tens of seconds (L-4 E2E stall).
function createStalledTimers() {
  const scheduled = [];
  return {
    scheduled,
    setTimer: (fn, ms) => { scheduled.push({ fn, ms, cleared: false }); return scheduled.length - 1; },
    clearTimer: (id) => { if (scheduled[id]) scheduled[id].cleared = true; },
  };
}

test('benchWaitForQueueReady resolves from the queue-state event without any timer firing', async () => {
  const timers = createStalledTimers();
  const state = { queueReadyMs: null, error: null, onSettle: null };
  const waiting = benchWaitForQueueReady(state, 60000, timers.setTimer, timers.clearTimer);
  assert.equal(typeof state.onSettle, 'function');
  state.queueReadyMs = 1234;
  state.onSettle();
  assert.equal(await waiting, 1234);
  assert.equal(state.onSettle, null);
  assert.equal(timers.scheduled[0].cleared, true);

  const already = { queueReadyMs: 5, error: null, onSettle: null };
  assert.equal(await benchWaitForQueueReady(already, 60000, timers.setTimer, timers.clearTimer), 5);

  const failing = { queueReadyMs: null, error: null, onSettle: null };
  const failed = benchWaitForQueueReady(failing, 60000, timers.setTimer, timers.clearTimer);
  failing.error = 'Job ended with status: failed';
  failing.onSettle();
  await assert.rejects(failed, /Job ended with status: failed/);

  const timingOut = { queueReadyMs: null, error: null, onSettle: null };
  const timed = benchWaitForQueueReady(timingOut, 10, timers.setTimer, timers.clearTimer);
  timers.scheduled[timers.scheduled.length - 1].fn();
  await assert.rejects(timed, /Timed out waiting for transcription queue ready state/);
  assert.equal(timingOut.onSettle, null);
});

test('benchWaitForElement resolves on DOM mutation without any timer firing', async () => {
  const timers = createStalledTimers();
  let present = false;
  const root = { querySelector: () => (present ? {} : null) };
  const observers = [];
  class FakeObserver {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe(target, options) { this.target = target; this.options = options; }
    disconnect() { this.disconnected = true; }
  }

  const waiting = benchWaitForElement(root, '.seg', 60000, FakeObserver, timers.setTimer, timers.clearTimer);
  assert.deepEqual(observers[0].options, { childList: true, subtree: true });
  observers[0].callback();
  present = true;
  observers[0].callback();
  await waiting;
  assert.equal(observers[0].disconnected, true);
  assert.equal(timers.scheduled[0].cleared, true);

  await benchWaitForElement(root, '.seg', 60000, FakeObserver, timers.setTimer, timers.clearTimer);
  assert.equal(observers.length, 1, 'already-rendered element resolves without observing');

  present = false;
  const timed = benchWaitForElement(root, '.seg', 10, FakeObserver, timers.setTimer, timers.clearTimer);
  timers.scheduled[timers.scheduled.length - 1].fn();
  await assert.rejects(timed, /Timed out waiting for \.seg to render/);
});

test('E2E wait helpers are self-contained for renderer injection via toString()', () => {
  const vm = require('node:vm');
  for (const fn of [benchWaitForQueueReady, benchWaitForElement]) {
    const injected = vm.runInNewContext(`(${fn.toString()})`, {});
    assert.equal(typeof injected, 'function');
    assert.equal(injected.length, fn.length);
  }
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

test('parsePsProcessTable parses macOS ps output, filters to rootPid tree, and converts KiB RSS to bytes', () => {
  const psOutput = [
    '  100     1 120000 /Applications/AvaNevis.app/Contents/MacOS/AvaNevis --remote-debugging-port=0',
    '  101   100  80000 /Applications/AvaNevis.app/Contents/Frameworks/AvaNevis Helper (Renderer).app/Contents/MacOS/AvaNevis Helper (Renderer) --type=renderer',
    '  102   100  45000 /Applications/AvaNevis.app/Contents/Frameworks/AvaNevis Helper (GPU).app/Contents/MacOS/AvaNevis Helper (GPU) --type=gpu-process',
    '  103   100  15000 /Applications/AvaNevis.app/Contents/Frameworks/AvaNevis Helper.app/Contents/MacOS/AvaNevis Helper --type=utility',
    '  104   100 300000 /Applications/AvaNevis.app/Contents/Resources/python/bin/python3 -m transcription.mlx_whisper_transcriber',
    '  999     1 999999 /usr/sbin/unrelated-daemon --flag',
  ].join('\n');

  const tree = parsePsProcessTable(psOutput, 100);
  assert.equal(tree.pidCount, 5);
  assert.equal(tree.electronRssBytes, (120000 + 80000 + 45000 + 15000) * 1024);
  assert.equal(tree.pythonRssBytes, 300000 * 1024);
  assert.equal(tree.totalRssBytes, (120000 + 80000 + 45000 + 15000 + 300000) * 1024);
  assert.deepEqual(
    tree.processes.map((p) => p.role),
    ['main', 'renderer', 'gpu', 'utility', 'python'],
  );
  assert.equal(tree.processes[0].vmHwmBytes, null);
});

test('summarizeE2e and summarizeWhisper aggregate mps trials and omit missing modes', () => {
  const e2eSummary = summarizeE2e([
    {
      mode: 'mps',
      outcome: 'success',
      measurements_ms: {
        enqueue_ipc_ms: 10,
        time_to_python_spawn_ms: 20,
        time_to_transcriber_python_ms: 30,
        time_to_first_progress_ms: 40,
        time_to_queue_ready_ms: 500,
        time_to_transcript_visible_ms: 550,
      },
      resources: {
        peak_combined_rss_bytes: 1000,
        peak_electron_rss_bytes: 400,
        peak_python_rss_bytes: 600,
        peak_vram_mib: 'unavailable',
        delta_vram_mib: 'unavailable',
      },
    },
    {
      mode: 'mps',
      outcome: 'success',
      measurements_ms: {
        enqueue_ipc_ms: 20,
        time_to_python_spawn_ms: 40,
        time_to_transcriber_python_ms: 60,
        time_to_first_progress_ms: 80,
        time_to_queue_ready_ms: 700,
        time_to_transcript_visible_ms: 750,
      },
      resources: {
        peak_combined_rss_bytes: 2000,
        peak_electron_rss_bytes: 800,
        peak_python_rss_bytes: 1200,
        peak_vram_mib: 'unavailable',
        delta_vram_mib: 'unavailable',
      },
    },
  ]);

  assert.deepEqual(Object.keys(e2eSummary), ['mps']);
  assert.equal(e2eSummary.mps.trials, 2);
  assert.equal(e2eSummary.mps.time_to_queue_ready_ms.median, 600);
  assert.equal(e2eSummary.mps.peak_vram_mib, 'unavailable');

  const whisperSummary = summarizeWhisper([
    {
      fixture_id: '5m',
      mode: 'mps',
      outcome: 'success',
      measurements_ms: {
        import_ms: 100,
        model_load_ms: 200,
        decode_ms: 3000,
        worker_total_ms: 3300,
        fresh_process_wall_ms: 3500,
        cpu_time_ms: 1500,
      },
      metrics: {
        rtf: 0.01,
        decode_rtf: 0.009,
        realtime_x: 100,
      },
      resources: {
        peak_rss_bytes: 500000000,
        peak_vram_mib: 'unavailable',
        delta_vram_mib: 'unavailable',
      },
    },
  ]);

  assert.deepEqual(Object.keys(whisperSummary), ['5m_mps']);
  assert.equal(whisperSummary['5m_mps'].trials, 1);
  assert.equal(whisperSummary['5m_mps'].decode_ms.median, 3000);
  assert.equal(whisperSummary['5m_mps'].peak_rss_bytes.median, 500000000);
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

test('summarizePythonCmdline extracts backend subcommand even when recordings dir contains spaces', () => {
  const { summarizePythonCmdline } = require('../../scripts/benchmarks/v0_5_performance_baseline');
  assert.equal(
    summarizePythonCmdline(['/usr/bin/python3', '-m', 'meeting_manager', '--recordings-dir', '/tmp/my dir/recordings', 'list']),
    'meeting_manager list',
  );
  assert.equal(
    summarizePythonCmdline('/usr/bin/python3 -m meeting_manager --recordings-dir /tmp/rec get m1'),
    'meeting_manager get',
  );
});
