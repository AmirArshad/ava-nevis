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
  parseWindowsProcessTable,
  resolvePackagedPaths,
  resolveBenchmarkTargets,
  parseNvidiaSmiMemoryMiB,
  parseCliArgs,
  classifyProcRole,
  summarizeE2e,
  benchWaitForQueueReady,
  benchWaitForElement,
} = require('../../scripts/benchmarks/v0_5_performance_baseline');
const { coldStartOutcome, exitCodeOf } = require('../../scripts/benchmarks/trial-outcome');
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
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(REPO_ROOT, symlinkIntoRepo, linkType);
    assert.throws(
      () => validateOutputDirOutsideRepo(path.join(symlinkIntoRepo, 'nested')),
      /Refusing --output-dir inside the git repository root/,
    );

    const danglingSymlinkIntoRepo = path.join(tmpBase, 'dangling-repo-link');
    fs.symlinkSync(path.join(REPO_ROOT, 'nonexistent-child'), danglingSymlinkIntoRepo, linkType);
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

test('validateOutputDirOutsideRepo refuses redirected Windows profiles and HF caches', () => {
  const root = path.join(os.tmpdir(), 'benchmark-output-guard-fixture');
  const redirected = {
    APPDATA: path.join(root, 'roaming'),
    LOCALAPPDATA: path.join(root, 'local'),
    HF_HOME: path.join(root, 'models'),
  };
  for (const protectedPath of [
    path.join(redirected.APPDATA, 'AvaNevis', 'child'),
    path.join(redirected.LOCALAPPDATA, 'AvaNevis'),
    redirected.HF_HOME,
  ]) {
    assert.throws(() => validateOutputDirOutsideRepo(protectedPath, { env: redirected }), /protected user directory/);
  }
});

test('resolvePackagedPaths uses each platform’s packaged runtime and build FFmpeg layout', () => {
  assert.deepEqual(resolvePackagedPaths('darwin', '/workspace/project'), {
    appPath: '/workspace/project/dist/mac-arm64/AvaNevis.app/Contents/MacOS/AvaNevis',
    resourcesDir: '/workspace/project/dist/mac-arm64/AvaNevis.app/Contents/Resources',
    pythonExe: '/workspace/project/dist/mac-arm64/AvaNevis.app/Contents/Resources/python/bin/python3',
    backendDir: '/workspace/project/dist/mac-arm64/AvaNevis.app/Contents/Resources/backend',
    packagedFfmpeg: '/workspace/project/dist/mac-arm64/AvaNevis.app/Contents/Resources/ffmpeg/ffmpeg',
    buildFfmpeg: '/workspace/project/build/resources/ffmpeg/ffmpeg',
  });
  assert.deepEqual(resolvePackagedPaths('linux', '/workspace/project'), {
    appPath: '/workspace/project/dist/linux-unpacked/avanevis',
    resourcesDir: '/workspace/project/dist/linux-unpacked/resources',
    pythonExe: '/workspace/project/dist/linux-unpacked/resources/python/bin/python3',
    backendDir: '/workspace/project/dist/linux-unpacked/resources/backend',
    packagedFfmpeg: '/workspace/project/dist/linux-unpacked/resources/ffmpeg/ffmpeg',
    buildFfmpeg: '/workspace/project/build/resources/ffmpeg/ffmpeg',
  });
  assert.deepEqual(resolvePackagedPaths('win32', String.raw`C:\Example Project`), {
    appPath: String.raw`C:\Example Project\dist\win-unpacked\AvaNevis.exe`,
    resourcesDir: String.raw`C:\Example Project\dist\win-unpacked\resources`,
    pythonExe: String.raw`C:\Example Project\dist\win-unpacked\resources\python\python.exe`,
    backendDir: String.raw`C:\Example Project\dist\win-unpacked\resources\backend`,
    packagedFfmpeg: String.raw`C:\Example Project\dist\win-unpacked\resources\ffmpeg\ffmpeg.exe`,
    buildFfmpeg: String.raw`C:\Example Project\build\resources\ffmpeg\ffmpeg.exe`,
  });
  assert.equal(
    resolvePackagedPaths('win32', String.raw`C:\Example Project`, String.raw`D:\Unpacked Build\AvaNevis.exe`).pythonExe,
    String.raw`D:\Unpacked Build\resources\python\python.exe`,
  );
});

test('resolveBenchmarkTargets pins the requested platform and device to a Parakeet adapter', () => {
  for (const [platform, arch, expected] of [
    ['linux', 'x64', [['cpu', 'cpu', 'parakeet-onnx-linux-cpu-v1'], ['cuda', 'cuda', 'parakeet-onnx-linux-cuda-v1']]],
    ['win32', 'x64', [['cpu', 'cpu', 'parakeet-onnx-win-cpu-v1'], ['cuda', 'cuda', 'parakeet-onnx-win-cuda-v1']]],
    ['darwin', 'arm64', [['mps', 'metal', 'parakeet-mlx-metal-v1']]],
  ]) {
    assert.deepEqual(resolveBenchmarkTargets(platform, arch), expected.map(([mode, device, adapterId]) => ({
      mode,
      selection: { engine: 'parakeet', adapterId, device, language: 'auto' },
    })));
  }
  assert.deepEqual(resolveBenchmarkTargets('win32', 'x64', ['cuda']).map(({ mode }) => mode), ['cuda']);
  assert.throws(() => resolveBenchmarkTargets('linux', 'x64', ['cpu', 'mps']), /supported: cpu, cuda/);
  assert.throws(() => resolveBenchmarkTargets('darwin', 'x64'), /supported: none/);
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
    '--suite', 'e2e',
    '--timeout-ms', '60000',
  ]);
  assert.equal(parsed.outputDir, '/tmp/avanevis-perf-test');
  assert.equal(parsed.trials, 3);
  assert.equal(parsed.suite, 'e2e');
  assert.equal(parsed.timeoutMs, 60000);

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
    '  104   100 300000 /Applications/AvaNevis.app/Contents/Resources/python/bin/python3 -m transcription.parakeet_transcriber',
    '  105   100 2549504 (python3.14)',
    '  999     1 999999 /usr/sbin/unrelated-daemon --flag',
  ].join('\n');

  const tree = parsePsProcessTable(psOutput, 100);
  assert.equal(tree.pidCount, 6);
  assert.equal(tree.electronRssBytes, (120000 + 80000 + 45000 + 15000) * 1024);
  assert.equal(tree.pythonRssBytes, (300000 + 2549504) * 1024);
  assert.equal(tree.totalRssBytes, (120000 + 80000 + 45000 + 15000 + 300000 + 2549504) * 1024);
  assert.deepEqual(
    tree.processes.map((p) => p.role),
    ['main', 'renderer', 'gpu', 'utility', 'python', 'python'],
  );
  assert.equal(tree.processes[0].vmHwmBytes, null);
});

test('parseWindowsProcessTable uses the working set and peak units for the Electron tree', () => {
  const rows = [
    { ProcessId: 250, ParentProcessId: 1, Name: 'AvaNevis.exe', WorkingSetSize: '120000', PeakWorkingSetSize: 150, CreatedAt: 100 },
    { ProcessId: 251, ParentProcessId: 250, Name: 'AvaNevis.exe', WorkingSetSize: 66000, PeakWorkingSetSize: 80,
      CommandLine: '"C:\\Example Project\\AvaNevis.exe" --type=renderer', CreatedAt: 101 },
    { ProcessId: 252, ParentProcessId: 250, Name: 'PYTHON.EXE', WorkingSetSize: 300000, PeakWorkingSetSize: 400,
      CommandLine: '"C:\\Example Project\\python.exe" -m transcription.parakeet_bootstrap --run-module transcription.parakeet_transcriber',
      CreatedAt: 102 },
    { ProcessId: 253, ParentProcessId: 252, Name: 'ffmpeg.exe', WorkingSetSize: 20000, CreatedAt: 103 },
    { ProcessId: 254, ParentProcessId: 250, Name: 'python.exe', WorkingSetSize: 900000, CreatedAt: 99 },
    { ProcessId: 255, ParentProcessId: 1, Name: 'unrelated.exe', WorkingSetSize: 100000 },
    { ProcessId: 256, ParentProcessId: 250, Name: 'python.exe', WorkingSetSize: null, CommandLine: null },
  ];
  const tree = parseWindowsProcessTable(JSON.stringify(rows), 250);
  assert.equal(tree.pidCount, 5);
  assert.equal(tree.electronRssBytes, 206000);
  assert.equal(tree.pythonRssBytes, 300000);
  assert.equal(tree.totalRssBytes, 506000);
  assert.deepEqual(tree.processes.map(({ role, vmHwmBytes }) => [role, vmHwmBytes]), [
    ['main', 150 * 1024], ['renderer', 80 * 1024], ['python', 400 * 1024], ['python', null], ['other', null],
  ]);
  assert.equal(tree.processes[3].vmRssBytes, null);
  assert.equal(parseWindowsProcessTable(JSON.stringify(rows[0]), 250).pidCount, 1);
  assert.equal(parseWindowsProcessTable('invalid', 250).pidCount, 0);
  assert.equal(parseWindowsProcessTable(JSON.stringify(rows), 1).pidCount, 0);
});

test('summarizeE2e aggregates mps trials and omits missing modes', () => {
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
    summarizePythonCmdline(String.raw`"C:\Example Project\python.exe" -m meeting_manager --recordings-dir "C:\Example Project\recordings" get m1`),
    'meeting_manager get',
  );
});

test('buildIsolatedElectronEnv forwards Windows CUDA/cuDNN vars and isolates profile directories', () => {
  const { buildIsolatedElectronEnv, resolveNvidiaSmiExecutable } = require('../../scripts/benchmarks/v0_5_performance_baseline');
  const workspace = {
    trialHome: 'C:\\bench\\home',
    tempDir: 'C:\\bench\\tmp',
    xdgConfig: 'C:\\bench\\xdg-config',
    xdgCache: 'C:\\bench\\xdg-cache',
    xdgData: 'C:\\bench\\xdg-data',
    xdgState: 'C:\\bench\\xdg-state',
    hfHubDir: 'C:\\bench\\hf\\hub',
    hfHome: 'C:\\bench\\hf',
    appData: 'C:\\bench\\appdata',
    localAppData: 'C:\\bench\\localappdata',
  };
  const env = buildIsolatedElectronEnv(workspace, 'C:\\Users\\real', {
    platform: 'win32',
    baseEnv: {
      PATH: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      ProgramData: 'C:\\ProgramData',
      ProgramFiles: 'C:\\Program Files',
      CUDA_PATH: 'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v13.5',
      CUDA_PATH_V13_5: 'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v13.5',
      CUDNN_PATH: 'C:\\Program Files\\NVIDIA\\CUDNN\\v9.10',
      UNRELATED_SECRET: 'do-not-leak',
    },
  });
  assert.equal(env.USERPROFILE, workspace.trialHome);
  assert.equal(env.APPDATA, workspace.appData);
  assert.equal(env.CUDA_PATH, 'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v13.5');
  assert.equal(env.CUDA_PATH_V13_5, 'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v13.5');
  assert.equal(env.CUDNN_PATH, 'C:\\Program Files\\NVIDIA\\CUDNN\\v9.10');
  assert.equal(env.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(env.ProgramData, 'C:\\ProgramData');
  assert.equal(env.UNRELATED_SECRET, undefined);

  const nvsmi = resolveNvidiaSmiExecutable('win32', {
    ProgramFiles: 'C:\\Program Files',
    SystemRoot: 'C:\\Windows',
  }, {
    existsSync: (p) => p === 'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
  });
  assert.equal(nvsmi, 'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe');
});

test('terminateElectronTree skips PowerShell CIM when Windows models already exited and cleans macOS (python3.14) groups', async () => {
  const { terminateElectronTree } = require('../../scripts/benchmarks/v0_5_performance_baseline');

  // Windows: child exited cleanly, recorded model already dead -> zero CIM or taskkill calls.
  const cleanChild = Object.assign(new EventEmitter(), { pid: 100, exitCode: 0, signalCode: null });
  let cimCalls = 0;
  let killCalls = [];
  await terminateElectronTree(
    cleanChild,
    { close() {} },
    new Map([[200, { pid: 200, createdAt: 1000, cmdline: 'python.exe -m transcription.parakeet_bootstrap' }]]),
    {
      platform: 'win32',
      isPidAliveFn: () => false,
      queryWindowsProcessTableFn: async () => { cimCalls += 1; return '[]'; },
      taskkillTreeFn: async (pid) => { killCalls.push(pid); },
    },
  );
  assert.equal(cimCalls, 0);
  assert.deepEqual(killCalls, []);

  // Windows: child emits exit asynchronously right as taskkill fails -> succeeds without throwing.
  const racingChild = Object.assign(new EventEmitter(), { pid: 101, exitCode: null, signalCode: null });
  await terminateElectronTree(racingChild, null, new Map(), {
    platform: 'win32',
    taskkillTreeFn: async () => {
      setTimeout(() => {
        racingChild.exitCode = 0;
        racingChild.emit('exit', 0, null);
      }, 10);
      throw new Error('process vanished');
    },
  });

  // macOS: parenthesized "(python3.14)" accounting name still matches and gets SIGKILLed.
  const macChild = Object.assign(new EventEmitter(), { pid: 300, exitCode: 0, signalCode: null });
  const killedGroups = [];
  const aliveGroups = new Set([301]);
  await terminateElectronTree(
    macChild,
    null,
    new Map([[301, { pid: 301, role: 'python', cmdline: '(python3.14)' }]]),
    {
      platform: 'darwin',
      signalPosixGroupFn: (pid, sig) => {
        if (sig === 0) return aliveGroups.has(pid);
        killedGroups.push([pid, sig]);
        aliveGroups.delete(pid);
        return true;
      },
      readDarwinCommandFn: () => '/app/python3 -m transcription.parakeet_bootstrap',
    },
  );
  assert.deepEqual(killedGroups, [[300, 'SIGKILL'], [301, 'SIGKILL']]);
});

test('createBenchQueueTracker buffers pre-meetingId events, counts phase transitions once, and surfaces failures', () => {
  const { createBenchQueueTracker } = require('../../scripts/benchmarks/v0_5_performance_baseline');
  const tracker = createBenchQueueTracker();
  tracker.state.t0Perf = 100;

  // Event arrives before finalizeRecordingTranscription resolves with meetingId.
  tracker.onQueuePayload({ jobs: [{ meetingId: 'm1', status: 'active', phase: 'transcribing' }] }, 150);
  tracker.onQueuePayload({ jobs: [{ meetingId: 'm1', status: 'active', phase: 'transcribing' }] }, 170);
  tracker.onQueuePayload({ jobs: [{ meetingId: 'm1', status: 'active', phase: 'persisting' }] }, 250);
  tracker.onQueuePayload({ jobs: [{ meetingId: 'm1', status: 'ready', phase: 'done' }] }, 300);

  tracker.state.meetingId = 'm1';
  tracker.applyJob(tracker.state.latestJobsById.get('m1'));
  assert.equal(tracker.state.firstProgressMs, 50);
  assert.equal(tracker.state.progressEvents, 2);
  assert.equal(tracker.state.queueReadyMs, 200);
  assert.equal(tracker.state.error, null);

  const failTracker = createBenchQueueTracker();
  failTracker.state.t0Perf = 10;
  failTracker.state.meetingId = 'm2';
  failTracker.onQueuePayload({ jobs: [{ meetingId: 'm2', status: 'failed', phase: 'transcribing' }] }, 50);
  assert.match(failTracker.state.error, /Job ended in failed \(transcribing\)/);
});

test('a start that never finished has no time and fails its trial and the run', () => {
  const page = { domOk: true, hasRecordBtn: true };
  const finished = coldStartOutcome(page, { initDone: true, initDoneEpochMs: 1500 }, 1000);
  assert.deepEqual(finished, { outcome: 'success', appInitCompleteMs: 500 });
  const hung = coldStartOutcome(page, { initDone: false, initDoneEpochMs: 31000 }, 1000);
  assert.deepEqual(hung, { outcome: 'failed', appInitCompleteMs: null });
  assert.equal(coldStartOutcome({ ...page, hasRecordBtn: false }, { initDone: true, initDoneEpochMs: 1500 }, 1000).outcome, 'failed');
  assert.equal(exitCodeOf([finished, finished]), 0);
  assert.equal(exitCodeOf([finished, hung]), 1);
});
