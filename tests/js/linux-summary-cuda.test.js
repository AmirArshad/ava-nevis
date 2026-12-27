'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  LINUX_SPEAKRS_MIN_COMPUTE_CAPABILITY,
  LINUX_SPEAKRS_MIN_DRIVER,
  LINUX_SUMMARY_CUDA13_MIN_DRIVER,
  LINUX_SUMMARY_CUDA13_MIN_COMPUTE_CAPABILITY,
  compareDriverVersions,
  evaluateLinuxSpeakrsGpuStatus,
  evaluateLinuxSummaryCudaStatus,
  inspectLinuxLlamaCudaMaps,
  parseMappedLibraryPaths,
  parseNvidiaSmiSummaryQuery,
  probeLinuxSummaryCudaStatus,
  verifyLinuxLlamaCudaMaps,
} = require('../../src/main-process/linux-summary-cuda');
const { getDiarizationAvailability } = require('../../src/ai-addon-state');
const { resolveFeatureGpuRuntime } = require('../../src/main-process/gpu-runtime-resolver');
const { isLinuxCudaStatusReadyForAdmission } = require('../../src/main-process/linux-cuda-runtime-helpers');

// /proc maps are POSIX on every host; fixed POSIX paths keep these tests
// meaningful on Windows CI as well.
const ROOT = '/home/user/.config/AvaNevis/ai-addons/runtimes/llama-cpp/llama-cpp-b13368-linux-x64-cuda-13.5/extract';
const CUDART_DIR = `${ROOT}/cudart-llama-b13368-bin-ubuntu-cuda-13.5-x64`;
const MANAGED_CUDA12 = '/home/user/.config/AvaNevis/ai-addons/cuda/python/nvidia';
const identity = (target) => target;

function mapsLine(index, file) {
  const start = (0x7f0000000000 + index * 0x2000).toString(16);
  const end = (0x7f0000000000 + index * 0x2000 + 0x1000).toString(16);
  return `${start}-${end} r-xp 00000000 103:02 ${1000 + index} ${file}`;
}

function buildMaps(files) {
  return [
    '55d0c0000000-55d0c0001000 r--p 00000000 103:02 77 /usr/bin/true',
    '7ffd00000000-7ffd00021000 rw-p 00000000 00:00 0 [stack]',
    ...files.map((file, index) => mapsLine(index, file)),
  ].join('\n');
}

const GOOD_MAPS_FILES = [
  `${ROOT}/llama-b13368/llama-server`,
  `${ROOT}/llama-b13368/libggml-cuda.so`,
  `${CUDART_DIR}/libcudart.so.13.2.75`,
  `${CUDART_DIR}/libcublas.so.13.4.0.1`,
  `${CUDART_DIR}/libcublasLt.so.13.4.0.1`,
  '/usr/lib/libcuda.so.620.85.02',
  '/usr/lib/libnvidia-ml.so.620.85.02',
  '/usr/lib/libstdc++.so.6.0.34',
];

test('driver versions compare numerically, not as strings', () => {
  assert.equal(compareDriverVersions('620.85.02', LINUX_SUMMARY_CUDA13_MIN_DRIVER), 1);
  assert.equal(compareDriverVersions('580.65.06', '580.65.06'), 0);
  assert.equal(compareDriverVersions('580.65.5', '580.65.06'), -1);
  assert.equal(compareDriverVersions('575.100', '580.1'), -1);
  assert.equal(compareDriverVersions('1000.1', '999.99.99'), 1);
});

test('nvidia-smi summary query parses names with commas and skips malformed rows', () => {
  assert.deepEqual(parseNvidiaSmiSummaryQuery('NVIDIA GeForce RTX 4070, 620.85.02, 8.9\n'), [
    { name: 'NVIDIA GeForce RTX 4070', driverVersion: '620.85.02', computeCapability: '8.9' },
  ]);
  assert.deepEqual(parseNvidiaSmiSummaryQuery('Quadro P1000, Rev 2, 535.104.05, 6.1\r\n\ngarbage\nNo devices, N/A, N/A\n'), [
    { name: 'Quadro P1000, Rev 2', driverVersion: '535.104.05', computeCapability: '6.1' },
  ]);
  assert.deepEqual(parseNvidiaSmiSummaryQuery(''), []);
});

test('the CUDA 13 summary gate admits Turing+ on a CUDA 13 driver and refuses everything else', () => {
  const ready = evaluateLinuxSummaryCudaStatus({
    gpus: parseNvidiaSmiSummaryQuery('NVIDIA GeForce RTX 4070, 620.85.02, 8.9'),
    checkedAt: '2026-12-11T00:00:00.000Z',
  });
  assert.equal(ready.statusCode, 'ready');
  assert.equal(ready.profile, 'cuda13');
  assert.equal(ready.matchedProfile, 'cuda13');
  assert.equal(ready.runtimeLoadable, true);
  assert.equal(ready.gpuName, 'NVIDIA GeForce RTX 4070');
  assert.equal(isLinuxCudaStatusReadyForAdmission(ready, 'cuda13'), true);
  // The CUDA 13 summary status never satisfies the Speaker ID (managed CUDA 12) admission profile.
  assert.equal(isLinuxCudaStatusReadyForAdmission(ready, 'cuda12'), false);
  assert.equal(isLinuxCudaStatusReadyForAdmission(ready), false);

  const atMinimum = evaluateLinuxSummaryCudaStatus({ gpus: [{ name: 'T4', driverVersion: LINUX_SUMMARY_CUDA13_MIN_DRIVER, computeCapability: String(LINUX_SUMMARY_CUDA13_MIN_COMPUTE_CAPABILITY) }] });
  assert.equal(atMinimum.statusCode, 'ready');

  const oldDriver = evaluateLinuxSummaryCudaStatus({ gpus: [{ name: 'RTX 3060', driverVersion: '570.172.08', computeCapability: '8.6' }] });
  assert.equal(oldDriver.statusCode, 'driverTooOld');
  assert.equal(oldDriver.runtimeLoadable, false);
  assert.equal(oldDriver.matchedProfile, null);
  assert.match(oldDriver.error, /570\.172\.08[^]*580\.65\.06/);
  assert.equal(isLinuxCudaStatusReadyForAdmission(oldDriver, 'cuda13'), false);

  const pascal = evaluateLinuxSummaryCudaStatus({ gpus: [{ name: 'GTX 1080', driverVersion: '620.85.02', computeCapability: '6.1' }] });
  assert.equal(pascal.statusCode, 'unsupportedGpu');
  assert.equal(isLinuxCudaStatusReadyForAdmission(pascal, 'cuda13'), false);

  const volta = evaluateLinuxSummaryCudaStatus({ gpus: [{ name: 'Tesla V100', driverVersion: '620.85.02', computeCapability: '7.0' }] });
  assert.equal(volta.statusCode, 'unsupportedGpu');

  // Mixed: a supported GPU anywhere in the list is used.
  const mixed = evaluateLinuxSummaryCudaStatus({ gpus: [
    { name: 'GTX 1080', driverVersion: '620.85.02', computeCapability: '6.1' },
    { name: 'RTX 4070', driverVersion: '620.85.02', computeCapability: '8.9' },
  ] });
  assert.equal(mixed.statusCode, 'ready');
  assert.equal(mixed.gpuName, 'RTX 4070');

  for (const status of [
    evaluateLinuxSummaryCudaStatus({ gpus: [] }),
    evaluateLinuxSummaryCudaStatus({ probeError: 'nvidia-smi was not found.' }),
  ]) {
    assert.notEqual(status.statusCode, 'ready');
    assert.equal(isLinuxCudaStatusReadyForAdmission(status, 'cuda13'), false);
  }
});

function fakeSpawn({ stdout = '', code = 0, error = null, hang = false } = {}) {
  const calls = [];
  const spawnFn = (command, args, options) => {
    const proc = new EventEmitter();
    proc.pid = 5000 + calls.length;
    proc.stdout = new EventEmitter();
    proc.killed = null;
    proc.kill = (signal) => { proc.killed = signal; setImmediate(() => proc.emit('close', null)); };
    calls.push({ command, args, options, proc });
    if (!hang) {
      setImmediate(() => {
        if (error) {
          proc.emit('error', error);
          return;
        }
        if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
        proc.emit('close', code);
      });
    }
    return proc;
  };
  return { spawnFn, calls };
}

test('the Speaker Identification gate reads the same nvidia-smi status: Turing+ and a CUDA 12 driver, no CPU fallback (H-7)', () => {
  assert.equal(LINUX_SPEAKRS_MIN_COMPUTE_CAPABILITY, 7.5);
  assert.equal(LINUX_SPEAKRS_MIN_DRIVER, '525.60.13');
  const fromQuery = (row) => evaluateLinuxSummaryCudaStatus({ gpus: parseNvidiaSmiSummaryQuery(row), checkedAt: 'now' });

  const host = evaluateLinuxSpeakrsGpuStatus(fromQuery('NVIDIA GeForce RTX 4070, 620.85.02, 8.9'));
  assert.equal(host.statusCode, 'ready');
  assert.equal(host.feature, 'diarization');
  assert.equal(host.profile, 'driver');
  assert.equal(host.error, null);
  assert.equal(host.gpuName, 'NVIDIA GeForce RTX 4070');
  assert.equal(host.checkedAt, 'now');

  // A driver too old for Summaries (CUDA 13) can still run Speaker ID.
  const summaryTooOld = fromQuery('NVIDIA GeForce RTX 3060, 570.172.08, 8.6');
  assert.equal(summaryTooOld.statusCode, 'driverTooOld');
  assert.equal(evaluateLinuxSpeakrsGpuStatus(summaryTooOld).statusCode, 'ready');
  assert.equal(evaluateLinuxSpeakrsGpuStatus(fromQuery(`Tesla T4, ${LINUX_SPEAKRS_MIN_DRIVER}, 7.5`)).statusCode, 'ready');

  const driverTooOld = evaluateLinuxSpeakrsGpuStatus(fromQuery('NVIDIA GeForce RTX 3060, 515.105.01, 8.6'));
  assert.equal(driverTooOld.statusCode, 'driverTooOld');
  assert.match(driverTooOld.error, /515\.105\.01 is too old for Speaker Identification[^]*525\.60\.13/);

  for (const row of ['NVIDIA GeForce GTX 1080, 620.85.02, 6.1', 'Tesla V100, 620.85.02, 7.0']) {
    const old = evaluateLinuxSpeakrsGpuStatus(fromQuery(row));
    assert.equal(old.statusCode, 'unsupportedGpu');
    assert.match(old.error, /older than Speaker Identification supports/);
  }

  assert.equal(evaluateLinuxSpeakrsGpuStatus(fromQuery('')).statusCode, 'noDevice');
  assert.equal(evaluateLinuxSpeakrsGpuStatus(evaluateLinuxSummaryCudaStatus({ probeError: 'nvidia-smi timed out' })).statusCode, 'probeError');
  for (const missing of [null, undefined, {}, { statusCode: 'ready', deviceAvailable: false }, { statusCode: 'weird', deviceAvailable: true }]) {
    const verdict = evaluateLinuxSpeakrsGpuStatus(missing);
    assert.equal(verdict.statusCode, 'notChecked');
    assert.ok(verdict.error);
  }
  // A ready managed CUDA 12 runtime status is not a GPU reading.
  assert.notEqual(evaluateLinuxSpeakrsGpuStatus({
    statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true, missingLibraries: [], matchedProfile: 'cuda12',
  }).statusCode, 'ready');
});

test('the CUDA 13 summary probe runs nvidia-smi without a shell and fails closed on every error', async () => {
  const ok = fakeSpawn({ stdout: 'NVIDIA GeForce RTX 4070, 620.85.02, 8.9\n' });
  const registered = [];
  const status = await probeLinuxSummaryCudaStatus({
    spawnFn: ok.spawnFn,
    registerProcess: (proc) => { registered.push(proc); return proc; },
    now: () => 'now',
  });
  assert.equal(status.statusCode, 'ready');
  assert.equal(status.checkedAt, 'now');
  assert.equal(ok.calls[0].command, 'nvidia-smi');
  assert.deepEqual(ok.calls[0].args, ['--query-gpu=name,driver_version,compute_cap', '--format=csv,noheader']);
  assert.equal(ok.calls[0].options.shell, false);
  assert.equal(ok.calls[0].options.detached, true, 'nvidia-smi must own a process group so quit reaches descendants');
  assert.equal(registered[0].avanevisProcessGroup, true);
  assert.deepEqual(Object.keys(ok.calls[0].options.env).sort(), ['LC_ALL', 'PATH']);
  assert.equal(registered.length, 1);

  const missing = fakeSpawn({ error: Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' }) });
  const missingStatus = await probeLinuxSummaryCudaStatus({ spawnFn: missing.spawnFn });
  assert.equal(missingStatus.statusCode, 'probeError');
  assert.match(missingStatus.error, /not found/);

  const failing = fakeSpawn({ code: 9 });
  assert.equal((await probeLinuxSummaryCudaStatus({ spawnFn: failing.spawnFn })).statusCode, 'probeError');

  const throwing = await probeLinuxSummaryCudaStatus({ spawnFn: () => { throw new Error('EACCES'); } });
  assert.equal(throwing.statusCode, 'probeError');

  const hanging = fakeSpawn({ hang: true });
  const groupSignals = [];
  const timedOut = await probeLinuxSummaryCudaStatus({
    spawnFn: hanging.spawnFn,
    timeoutMs: 5,
    killProcess: (pid, signal) => groupSignals.push({ pid, signal }),
  });
  assert.equal(timedOut.statusCode, 'probeError');
  assert.deepEqual(groupSignals, [{ pid: -hanging.calls[0].proc.pid, signal: 'SIGKILL' }]);
});

test('an nvidia-smi that does not know compute_cap still tells an old driver', async () => {
  const answers = (rows, code = 0) => {
    const calls = [];
    return { calls, spawnFn: (command, args, options) => {
      const withCapability = args[0].includes('compute_cap');
      const { spawnFn } = withCapability
        ? fakeSpawn({ stdout: 'Field "compute_cap" is not a valid field to query.\n', code: 2 })
        : fakeSpawn({ stdout: rows, code });
      calls.push(args[0]);
      return spawnFn(command, args, options);
    } };
  };
  const old = answers('NVIDIA GeForce RTX 3060, 470.10\n');
  const status = await probeLinuxSummaryCudaStatus({ spawnFn: old.spawnFn });
  assert.deepEqual(old.calls, ['--query-gpu=name,driver_version,compute_cap', '--query-gpu=name,driver_version']);
  assert.equal(status.statusCode, 'driverTooOld');
  assert.equal(status.driverVersion, '470.10');
  assert.match(status.error, /470\.10 does not support CUDA 13\. Update it to 580\.65\.06/);
  const speaker = evaluateLinuxSpeakrsGpuStatus(status);
  assert.equal(speaker.statusCode, 'driverTooOld');
  assert.match(speaker.error, /Update it to 525\.60\.13/);

  // A driver that is new enough: the capability stays unknown, so nothing is claimed about the GPU.
  for (const second of [answers('NVIDIA GeForce RTX 3060, 590.10\n'), answers('', 9)]) {
    const unknown = await probeLinuxSummaryCudaStatus({ spawnFn: second.spawnFn });
    assert.equal(unknown.statusCode, 'probeError');
    assert.equal(unknown.error, 'nvidia-smi exited with code 2.');
  }

  // Too old for CUDA 13, new enough for Speaker Identification: only the GPU itself is not known, so nothing starts.
  const between = await probeLinuxSummaryCudaStatus({ spawnFn: answers('NVIDIA GeForce RTX 3060, 550.54\n').spawnFn });
  assert.equal(between.statusCode, 'driverTooOld');
  const verdict = evaluateLinuxSpeakrsGpuStatus(between);
  assert.equal(verdict.statusCode, 'notChecked');
  assert.match(verdict.error, /could not be checked/);
  assert.doesNotMatch(verdict.error, /older than|too old/);
  const runtime = resolveFeatureGpuRuntime({ platform: 'linux', arch: 'x64', feature: 'diarization', linuxGpuStatus: between });
  assert.deepEqual([runtime.ready, runtime.status, runtime.action], [false, 'not_checked', 'recheck']);
  const availability = getDiarizationAvailability('linux', 'x64', { summaryCudaStatus: between });
  assert.equal(availability.supported, false, 'set-up stays closed');
  assert.match(availability.reason, /could not be checked/);

  // An nvidia-smi that answers with an empty field instead.
  for (const feature of ['diarization', 'summaries']) {
    const blank = evaluateLinuxSummaryCudaStatus({ gpus: parseNvidiaSmiSummaryQuery('NVIDIA GeForce RTX 3060, 590.10, [N/A]') });
    const answer = resolveFeatureGpuRuntime({ platform: 'linux', arch: 'x64', feature, linuxGpuStatus: blank });
    assert.deepEqual([answer.ready, answer.status], [false, 'not_checked'], feature);
  }

  const none = fakeSpawn({ stdout: 'No devices were found\n', code: 6 });
  assert.equal((await probeLinuxSummaryCudaStatus({ spawnFn: none.spawnFn })).statusCode, 'noDevice');
  assert.equal(none.calls.length, 1);
});

test('the CUDA 13 summary probe stops nvidia-smi on cancel', async () => {
  const hanging = fakeSpawn({ hang: true });
  const controller = new AbortController();
  const groupSignals = [];
  const pending = probeLinuxSummaryCudaStatus({
    spawnFn: hanging.spawnFn,
    cancelSignal: controller.signal,
    killProcess: (pid, signal) => { groupSignals.push({ pid, signal }); throw new Error('ESRCH'); },
  });
  controller.abort();
  await assert.rejects(pending, { code: 'GPU_RUNTIME_ACTION_CANCELLED' });
  assert.deepEqual(groupSignals, [{ pid: -hanging.calls[0].proc.pid, signal: 'SIGKILL' }]);
  // A vanished group falls back to the direct child.
  assert.equal(hanging.calls[0].proc.killed, 'SIGKILL');

  const already = new AbortController();
  already.abort();
  const neverSpawned = fakeSpawn();
  await assert.rejects(probeLinuxSummaryCudaStatus({ spawnFn: neverSpawned.spawnFn, cancelSignal: already.signal }), { code: 'GPU_RUNTIME_ACTION_CANCELLED' });
  assert.equal(neverSpawned.calls.length, 0);
});

test('maps parsing keeps absolute file mappings once and strips the deleted marker', () => {
  const text = [
    mapsLine(0, `${CUDART_DIR}/libcudart.so.13.2.75`),
    mapsLine(1, `${CUDART_DIR}/libcudart.so.13.2.75`),
    mapsLine(2, '/tmp/path with space/libfoo.so (deleted)'),
    '7ffd00000000-7ffd00021000 rw-p 00000000 00:00 0 [heap]',
    '7ffd00000000-7ffd00021000 rw-p 00000000 00:00 0',
  ].join('\n');
  assert.deepEqual(parseMappedLibraryPaths(text), [`${CUDART_DIR}/libcudart.so.13.2.75`, '/tmp/path with space/libfoo.so']);
});

test('a llama.cpp child that maps CUDA 13 only from its pinned runtime passes the one-source check', () => {
  const result = inspectLinuxLlamaCudaMaps({ mapsText: buildMaps(GOOD_MAPS_FILES), allowedRoot: ROOT, expectedMajor: 13, realpathFn: identity });
  assert.deepEqual(result.violations, []);
  assert.equal(result.cudartLoaded, true);
  assert.equal(result.driverLoaded, true);
  assert.deepEqual(result.cudaLibraries, [
    `${CUDART_DIR}/libcudart.so.13.2.75`,
    `${CUDART_DIR}/libcublas.so.13.4.0.1`,
    `${CUDART_DIR}/libcublasLt.so.13.4.0.1`,
    '/usr/lib/libcuda.so.620.85.02',
  ]);
  const verified = verifyLinuxLlamaCudaMaps({
    pid: 4242,
    allowedRoot: ROOT,
    readFileFn: (target) => {
      assert.equal(target, '/proc/4242/maps');
      return buildMaps(GOOD_MAPS_FILES);
    },
    realpathFn: identity,
  });
  assert.equal(verified.cudartLoaded, true);
});

test('a second CUDA source, a CUDA 12 library, or a symlink out of the root fails closed', () => {
  const cases = [
    // Speaker ID's managed CUDA 12 tree leaking in.
    [...GOOD_MAPS_FILES, `${MANAGED_CUDA12}/cublas/lib/libcublas.so.12`],
    // A system toolkit library with the right major but from a second source.
    [...GOOD_MAPS_FILES, '/opt/cuda/lib64/libcublasLt.so.13.0.0'],
    // A CUDA 12 runtime inside the pinned root is still the wrong major.
    [...GOOD_MAPS_FILES, `${CUDART_DIR}/libcudart.so.12.8.90`],
    // Parakeet's CUDA 13 tree is a separate source for this child.
    [...GOOD_MAPS_FILES, '/home/user/.config/AvaNevis/ai-addons/gpu/parakeet-cuda13/nvidia/cu13/lib/libcudnn.so.9'],
  ];
  for (const files of cases) {
    const result = inspectLinuxLlamaCudaMaps({ mapsText: buildMaps(files), allowedRoot: ROOT, expectedMajor: 13, realpathFn: identity });
    assert.equal(result.violations.length, 1, files.at(-1));
    assert.equal(result.violations[0], files.at(-1));
    assert.throws(
      () => verifyLinuxLlamaCudaMaps({ pid: 7, allowedRoot: ROOT, readFileFn: () => buildMaps(files), realpathFn: identity }),
      (error) => error.code === 'SUMMARY_CUDA_LIBRARY_SOURCE_INVALID' && error.violations[0] === files.at(-1),
    );
  }

  // A path that looks inside the root but resolves elsewhere is outside.
  const symlinked = `${CUDART_DIR}/libcublas.so.13.4.0.1`;
  const escape = inspectLinuxLlamaCudaMaps({
    mapsText: buildMaps(GOOD_MAPS_FILES),
    allowedRoot: ROOT,
    realpathFn: (target) => (target === symlinked ? '/usr/local/cuda/lib64/libcublas.so.13.4.0.1' : target),
  });
  assert.deepEqual(escape.violations, [symlinked]);

  // A sibling directory that only shares the root's prefix is outside.
  const sibling = inspectLinuxLlamaCudaMaps({
    mapsText: buildMaps([...GOOD_MAPS_FILES, `${ROOT}-evil/libcublas.so.13`]),
    allowedRoot: ROOT,
    realpathFn: identity,
  });
  assert.deepEqual(sibling.violations, [`${ROOT}-evil/libcublas.so.13`]);
});

test('a llama.cpp child that did not load the CUDA 13 runtime or the driver fails closed (no CPU fallback)', () => {
  const noCuda = GOOD_MAPS_FILES.filter((file) => !/libcudart|libcublas|libcuda\./.test(file));
  assert.throws(
    () => verifyLinuxLlamaCudaMaps({ pid: 7, allowedRoot: ROOT, readFileFn: () => buildMaps(noCuda), realpathFn: identity }),
    { code: 'SUMMARY_CUDA_NOT_LOADED' },
  );
  const noDriver = GOOD_MAPS_FILES.filter((file) => !/libcuda\.so/.test(file));
  assert.throws(
    () => verifyLinuxLlamaCudaMaps({ pid: 7, allowedRoot: ROOT, readFileFn: () => buildMaps(noDriver), realpathFn: identity }),
    { code: 'SUMMARY_CUDA_NOT_LOADED' },
  );
  assert.throws(() => verifyLinuxLlamaCudaMaps({ pid: 0, allowedRoot: ROOT }), /could not check/);
  assert.throws(
    () => verifyLinuxLlamaCudaMaps({ pid: 7, allowedRoot: ROOT, readFileFn: () => { throw new Error('ENOENT'); } }),
    /memory map: ENOENT/,
  );
});

test('parseMappedLibraryPaths preserves consecutive spaces and tabs in mapped paths', () => {
  const spacedRoot = '/home/alice/My  Data/AvaNevis/ai-addons/runtimes/llama-cpp/cuda-13.5/extract';
  const files = [
    `${spacedRoot}/llama-b13368/llama-server`,
    `${spacedRoot}/cudart/libcudart.so.13.2.75`,
    `${spacedRoot}/cudart/libcublas.so.13.4.0.1`,
    '/usr/lib/libcuda.so.1',
  ];
  const parsed = parseMappedLibraryPaths(buildMaps(files));
  assert.deepEqual(parsed, ['/usr/bin/true', ...files]);
  const inspected = inspectLinuxLlamaCudaMaps({
    mapsText: buildMaps(files),
    allowedRoot: spacedRoot,
    expectedMajor: 13,
    realpathFn: identity,
  });
  assert.deepEqual(inspected.violations, []);
  assert.equal(inspected.cudartLoaded, true);
  assert.equal(inspected.driverLoaded, true);
});

test('probeLinuxSummaryCuda rethrows abort/cancel errors from registerProcess instead of masking them as probeError', async () => {
  const cancelError = new Error('canceled');
  cancelError.name = 'AbortError';
  cancelError.code = 'GPU_RUNTIME_ACTION_CANCELLED';
  let killed = false;
  await assert.rejects(
    () => probeLinuxSummaryCudaStatus({
      spawnFn: () => {
        const proc = new EventEmitter();
        proc.pid = 4242;
        proc.stdout = new EventEmitter();
        proc.kill = () => { killed = true; };
        return proc;
      },
      killProcess: () => { killed = true; },
      registerProcess: () => { throw cancelError; },
    }),
    (error) => error === cancelError,
  );
  assert.equal(killed, true);
});
