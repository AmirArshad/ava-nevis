'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { probeWindowsNvidiaDriver, detectWindowsSystemCuda } = require('../../src/main-process/system-cuda-detector');
const { resolveFeatureGpuRuntime } = require('../../src/main-process/gpu-runtime-resolver');
const { createGpuRuntimeService, detectSystemCudaInWorker } = require('../../src/main/gpu-runtime-service');

function makeHost(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-gpu-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const system32 = path.join(root, 'Windows', 'System32');
  fs.mkdirSync(system32, { recursive: true });
  fs.writeFileSync(path.join(system32, 'nvidia-smi.exe'), 'MZ');
  return { root, env: { SystemRoot: path.join(root, 'Windows'), ProgramFiles: path.join(root, 'Program Files') } };
}

const makeService = (detectSystemCuda, isStoreBuild = false) => createGpuRuntimeService({
  app: {}, fs, path, platform: 'win32', arch: 'x64', detectSystemCuda,
  distributionMode: { distributionMode: isStoreBuild ? 'store' : 'direct', isStoreBuild },
});

test('a slow nvidia-smi is a failed check, and the next question finds the GPU', async (t) => {
  const { env } = makeHost(t);
  for (const isStoreBuild of [false, true]) {
    let calls = 0;
    const limits = [];
    const execFileSyncFn = (_file, args, options) => {
      calls += 1;
      limits.push(options.timeout);
      if (calls === 1) throw Object.assign(new Error('spawnSync nvidia-smi.exe ETIMEDOUT'), { code: 'ETIMEDOUT' });
      return args[0]?.includes('name') ? 'NVIDIA GeForce RTX 4070, 585.10\n' : (args[0] ? '8.9\n' : 'CUDA Version: 13.1');
    };
    const service = makeService((options) => detectWindowsSystemCuda({ ...options, env, execFileSyncFn }), isStoreBuild);
    const first = await service.checkNvidiaGpuAvailability();
    assert.equal(first.hasGPU, false);
    assert.equal(first.probeError, 'nvidia-smi did not answer in time.');
    assert.equal(first.featureRuntimes.diarization?.status ?? 'not_checked', 'not_checked');
    assert.equal(await service.getSystemCudaStatus({ cachedOnly: true }), null, 'a failed check is not kept');
    assert.equal(service.getCachedCudaStatus({ allowStale: true }), null);
    assert.equal(limits[0], 10000);

    const second = await service.checkNvidiaGpuAvailability();
    assert.equal(second.hasGPU, true);
    assert.equal('probeError' in second, false);
    const before = calls;
    await service.checkNvidiaGpuAvailability();
    assert.equal(calls, before, 'a good answer is kept');
  }
});

test('nvidia-smi that names no device is an answer, and any other failure is not', (t) => {
  const { env } = makeHost(t);
  const probe = (error) => probeWindowsNvidiaDriver({ platform: 'win32', env, execFileSyncFn: () => { throw error; } });
  assert.equal('probeError' in probe(Object.assign(new Error('x'), { status: 6, stdout: 'No devices were found\r\n' })), false);
  assert.equal(probe(Object.assign(new Error('Command failed: C:\\Windows'), { status: 9, stdout: '' })).probeError, 'nvidia-smi failed with code 9.');
  fs.rmSync(path.join(env.SystemRoot, 'System32', 'nvidia-smi.exe'));
  assert.equal('probeError' in probe(new Error('not called')), false, 'no nvidia-smi means no driver');
});

test('the GPU answer of a feature says "not checked" after a failed check', () => {
  const answer = resolveFeatureGpuRuntime({
    platform: 'win32', arch: 'x64', feature: 'summaries', distributionMode: { distributionMode: 'direct', isStoreBuild: false, allowsRuntimeCodeDownload: true },
    systemCuda: detectWindowsSystemCuda({ platform: 'inactive' }) && { driver: { available: false, probeError: 'nvidia-smi failed.' }, backends: {} },
  });
  assert.equal(answer.ready, false);
  assert.equal(answer.status, 'not_checked');
  assert.equal(answer.action, 'recheck');
  assert.match(answer.reason, /could not be checked: nvidia-smi failed\./);
});

test('a scan that never ends is given up, and the next question starts a new one', async (t) => {
  const { root } = makeHost(t);
  const workerPath = path.join(root, 'worker.js');
  let scans = 0;
  const service = makeService((options) => {
    scans += 1;
    fs.writeFileSync(workerPath, scans === 1
      ? 'setInterval(() => {}, 1000);'
      : "require('node:worker_threads').parentPort.postMessage({ driver: { available: true, gpuName: 'RTX' }, backends: {} });");
    return detectSystemCudaInWorker({ platform: 'win32', env: options.env, workerPath, timeoutMs: scans === 1 ? 50 : 20000 });
  });
  const shared = await Promise.all([service.checkNvidiaGpuAvailability(), service.checkNvidiaGpuAvailability()]);
  assert.equal(scans, 1);
  for (const answer of shared) assert.match(answer.probeError, /did not end in time/);
  assert.equal((await service.checkNvidiaGpuAvailability()).gpuName, 'RTX');
  assert.equal(scans, 2);
});

test('a scan that ends without an answer is an error and not a wait', async (t) => {
  const { root } = makeHost(t);
  const workerPath = path.join(root, 'worker.js');
  fs.writeFileSync(workerPath, 'process.exit(3);');
  await assert.rejects(
    detectSystemCudaInWorker({ platform: 'win32', env: {}, workerPath, timeoutMs: 20000 }),
    /exited before returning a result \(3\)/,
  );
});

test('Re-check during a scan gets an answer that was read after it, shared by everybody who asks', async () => {
  const scans = [];
  const service = makeService(() => new Promise((resolve, reject) => scans.push({ resolve, reject })));
  const found = (gpuName) => ({ driver: { available: true, gpuName }, backends: {} });
  const first = service.getSystemCudaStatus();
  await new Promise(setImmediate);
  const rechecks = [service.recheckSystemCuda(), service.recheckSystemCuda()];
  assert.equal(scans.length, 1);
  scans[0].reject(new Error('the scan before the repair failed'));
  await assert.rejects(first);
  await new Promise(setImmediate);
  assert.equal(scans.length, 2);
  scans[1].resolve(found('after'));
  for (const answer of await Promise.all(rechecks)) assert.equal(answer.driver.gpuName, 'after');
  assert.equal((await service.getSystemCudaStatus()).driver.gpuName, 'after');
  assert.equal(scans.length, 2);
});
