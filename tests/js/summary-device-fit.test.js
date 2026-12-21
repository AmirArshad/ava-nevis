const test = require('node:test');
const assert = require('node:assert/strict');
const { getSummaryModelFit, parseNvidiaMemory } = require('../../src/ai-addon/summary-device-fit');
const { getKnownSummaryModelById, getModelById, getSummaryArtifactForPlatform, getSummaryRuntimeArtifactForPlatform, getSummaryAvailability } = require('../../src/ai-addon-state');

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

function fit(deviceMemory, memoryGuidance = { gpu: 12 }) {
  return getSummaryModelFit({
    model: { memoryGuidance },
    artifact: { estimatedSizeBytes: 7219673216, inference: { contextTokens: 32768 } },
    runtimeArtifact: {},
    availability: { supported: true },
    deviceMemory,
    platform: 'linux',
  });
}

test('nominal NVIDIA tiers tolerate reported VRAM below the advertised capacity', () => {
  for (const tier of [8, 12, 16, 24]) {
    const device = parseNvidiaMemory(`0, GPU-primary, ${tier * 1024 - 6}, ${tier * 1024 - 80}`, '');
    const estimate = fit(device, { gpu: tier });
    assert.equal(estimate.status, 'likely_fits');
    assert.equal(estimate.blocked, false);
    assert.equal(estimate.workingMemoryBytes, tier * GiB);
    assert.equal(fit(device, { gpu: tier, qualified: true }).status, 'fits');
  }
});

test('fit distinguishes unreadable, tight, transient low free VRAM, and insufficient total memory', () => {
  assert.equal(fit(null).status, 'unknown');
  const tight = fit({ totalBytes: 10 * GiB, availableBytes: 9 * GiB });
  assert.equal(tight.status, 'tight');
  assert.equal(tight.blocked, false);
  const transientLowFree = fit({ totalBytes: 12 * GiB, availableBytes: 0 });
  assert.equal(transientLowFree.status, 'tight');
  assert.equal(transientLowFree.blocked, false);
  assert.match(transientLowFree.reason, /other apps are using the GPU/i);
  for (const device of [
    { totalBytes: 7 * GiB },
    { totalBytes: 7 * GiB, availableBytes: 0, residentModelId: 'qwen' },
  ]) {
    const insufficient = fit(device);
    assert.equal(insufficient.status, 'needs_more_memory');
    assert.equal(insufficient.blocked, true);
  }
});

test('measured Linux CUDA allocations raise the estimated VRAM floor without hard-blocking transient low free VRAM', () => {
  const device = { totalBytes: 12282 * MiB, availableBytes: 9000 * MiB };
  assert.equal(fit(device).blocked, false);
  const assessment = fit(device, { gpu: 12, minLinuxCudaRuntimeBytes: 9306 * MiB });
  assert.equal(assessment.minimumRuntimeBytes, 9306 * MiB);
  assert.equal(assessment.status, 'tight');
  assert.equal(assessment.blocked, false);
  assert.equal(fit(device, { gpu: 12, minLinuxCudaRuntimeBytes: 1 }).minimumRuntimeBytes, fit(device).minimumRuntimeBytes);
  const smallerGpu = fit({ totalBytes: 9000 * MiB, availableBytes: 8500 * MiB }, { gpu: 12, minLinuxCudaRuntimeBytes: 9306 * MiB });
  assert.equal(smallerGpu.status, 'needs_more_memory');
  assert.equal(smallerGpu.blocked, true);
});

test('the 48 GiB Apple Silicon fit check admits the peers and Inkling', () => {
  const platform = 'darwin';
  const arch = 'arm64';
  for (const id of ['bonsai-2-9b-q2-0', 'bonsai-2.5-27b-q2-0', 'ministral-3-14b', 'gemma-4-26b-a4b', 'qwen3.8-27b', 'qwen4-35b-a3b', 'inkling-2-mini']) {
    const model = getKnownSummaryModelById(id);
    assert.ok(model, id);
    const assessment = getSummaryModelFit({
      model,
      artifact: getSummaryArtifactForPlatform(id, platform, arch),
      runtimeArtifact: getSummaryRuntimeArtifactForPlatform(platform, arch, undefined, id),
      availability: getSummaryAvailability(platform, arch),
      deviceMemory: { totalBytes: 48 * GiB },
      platform,
    });
    assert.equal(assessment.blocked, false, id);
  }
});

test('Inkling fit depends on the CUDA device memory', () => {
  const id = 'inkling-2-mini';
  const platform = 'linux';
  const arch = 'x64';
  const options = {
    model: getModelById('summary', id),
    artifact: getSummaryArtifactForPlatform(id, platform, arch),
    runtimeArtifact: getSummaryRuntimeArtifactForPlatform(platform, arch, undefined, id),
    availability: { supported: true },
    platform,
  };
  const smaller = getSummaryModelFit({ ...options, deviceMemory: { totalBytes: 12 * GiB } });
  assert.equal(smaller.status, 'needs_more_memory');
  assert.equal(smaller.blocked, true);
  const larger = getSummaryModelFit({ ...options, deviceMemory: { totalBytes: 24 * GiB, availableBytes: 23 * GiB } });
  assert.equal(larger.blocked, false);
});

test('Qwen 4 35B-A3B hard-blocks 12 GB discrete GPUs and 16 GiB Macs while admitting 24-32+ GiB Macs and 24+ GiB CUDA GPUs', () => {
  const id = 'qwen4-35b-a3b';
  const model = getModelById('summary', id);

  for (const platform of ['win32', 'linux']) {
    const options = {
      model,
      artifact: getSummaryArtifactForPlatform(id, platform, 'x64'),
      runtimeArtifact: getSummaryRuntimeArtifactForPlatform(platform, 'x64', undefined, id),
      availability: { supported: true },
      platform,
    };
    const rtx4070 = getSummaryModelFit({ ...options, deviceMemory: { totalBytes: 12282 * MiB, availableBytes: 11800 * MiB } });
    assert.equal(rtx4070.status, 'needs_more_memory', `${platform} 12 GB GPU must hard-block`);
    assert.equal(rtx4070.blocked, true, `${platform} 12 GB GPU must hard-block`);

    const gpu16 = getSummaryModelFit({ ...options, deviceMemory: { totalBytes: 16376 * MiB, availableBytes: 15800 * MiB } });
    assert.equal(gpu16.status, 'tight');
    assert.equal(gpu16.blocked, false);

    const gpu24 = getSummaryModelFit({ ...options, deviceMemory: { totalBytes: 24570 * MiB, availableBytes: 23800 * MiB } });
    assert.equal(gpu24.status, 'likely_fits');
    assert.equal(gpu24.blocked, false);
  }

  const macOptions = {
    model,
    artifact: getSummaryArtifactForPlatform(id, 'darwin', 'arm64'),
    runtimeArtifact: getSummaryRuntimeArtifactForPlatform('darwin', 'arm64', undefined, id),
    availability: getSummaryAvailability('darwin', 'arm64'),
    platform: 'darwin',
  };
  const mac16 = getSummaryModelFit({ ...macOptions, deviceMemory: { totalBytes: 16 * GiB } });
  assert.equal(mac16.status, 'needs_more_memory');
  assert.equal(mac16.blocked, true);

  const mac24 = getSummaryModelFit({ ...macOptions, deviceMemory: { totalBytes: 24 * GiB } });
  assert.equal(mac24.status, 'tight');
  assert.equal(mac24.blocked, false);

  const mac32 = getSummaryModelFit({ ...macOptions, deviceMemory: { totalBytes: 32 * GiB } });
  assert.equal(mac32.status, 'likely_fits');
  assert.equal(mac32.blocked, false);

  const mac48 = getSummaryModelFit({ ...macOptions, deviceMemory: { totalBytes: 48 * GiB } });
  assert.equal(mac48.status, 'likely_fits');
  assert.equal(mac48.blocked, false);
});

test('Bonsai 2.5 27B uses measured 9,550 MiB Linux CUDA floor on nominal 12 GiB NVIDIA CUDA and measured 9.62 GiB floor on Apple Silicon', () => {
  const model = getModelById('summary', 'bonsai-2.5-27b-q2-0');
  assert.equal(model.memoryGuidance.minLinuxCudaRuntimeBytes, 9550 * MiB);
  assert.equal(model.memoryGuidance.minRuntimeBytes, 10332700672);

  const linuxFit = getSummaryModelFit({
    model,
    artifact: getSummaryArtifactForPlatform('bonsai-2.5-27b-q2-0', 'linux', 'x64'),
    runtimeArtifact: getSummaryRuntimeArtifactForPlatform('linux', 'x64', undefined, 'bonsai-2.5-27b-q2-0'),
    availability: { supported: true },
    deviceMemory: { totalBytes: 12282 * MiB, availableBytes: 11800 * MiB },
    platform: 'linux',
  });
  assert.equal(linuxFit.blocked, false);
  assert.equal(linuxFit.status, 'likely_fits');

  const linuxSmallFit = getSummaryModelFit({
    model,
    artifact: getSummaryArtifactForPlatform('bonsai-2.5-27b-q2-0', 'linux', 'x64'),
    runtimeArtifact: getSummaryRuntimeArtifactForPlatform('linux', 'x64', undefined, 'bonsai-2.5-27b-q2-0'),
    availability: { supported: true },
    deviceMemory: { totalBytes: 8 * GiB, availableBytes: 7600 * MiB },
    platform: 'linux',
  });
  assert.equal(linuxSmallFit.blocked, true);
  assert.equal(linuxSmallFit.status, 'needs_more_memory');

  const macFit = getSummaryModelFit({
    model,
    artifact: getSummaryArtifactForPlatform('bonsai-2.5-27b-q2-0', 'darwin', 'arm64'),
    runtimeArtifact: getSummaryRuntimeArtifactForPlatform('darwin', 'arm64', undefined, 'bonsai-2.5-27b-q2-0'),
    availability: getSummaryAvailability('darwin', 'arm64'),
    deviceMemory: { totalBytes: 48 * GiB },
    platform: 'darwin',
  });
  assert.equal(macFit.blocked, false);

  const qwen4 = getModelById('summary', 'qwen4-35b-a3b');
  const qwen4UnknownFit = getSummaryModelFit({
    model: qwen4,
    artifact: getSummaryArtifactForPlatform('qwen4-35b-a3b', 'darwin', 'arm64'),
    runtimeArtifact: getSummaryRuntimeArtifactForPlatform('darwin', 'arm64', undefined, 'qwen4-35b-a3b'),
    availability: getSummaryAvailability('darwin', 'arm64'),
    deviceMemory: null,
    platform: 'darwin',
  });
  assert.equal(qwen4UnknownFit.status, 'unknown');
  assert.equal(qwen4UnknownFit.blocked, false);
});

test('a resident model makes low free VRAM conditional on unloading', () => {
  const assessment = fit({
    totalBytes: 12282 * MiB,
    availableBytes: 4 * GiB,
    residentModelId: 'qwen3.5-9b-q4-k-m',
    residentModelName: 'Qwen3.5 9B',
  }, { gpu: 12, qualified: true });
  assert.equal(assessment.status, 'likely_fits');
  assert.equal(assessment.blocked, false);
  assert.equal(assessment.residentModelId, 'qwen3.5-9b-q4-k-m');
  assert.equal(assessment.residentModelName, 'Qwen3.5 9B');
  assert.match(assessment.reason, /unload.*check again/i);
});

test('NVIDIA parsing skips noise and selects one valid adapter', () => {
  const output = [
    '',
    'Driver warning: GPU wake took longer than expected',
    '0, GPU-small, 8190, 8000',
    '1, GPU-large, 12282, 12000',
    '2, GPU-invalid, 90000, 90001',
    '',
  ].join('\r\n');
  const small = { totalBytes: 8190 * MiB, availableBytes: 8000 * MiB, multiGpu: true };
  const large = { totalBytes: 12282 * MiB, availableBytes: 12000 * MiB, multiGpu: true };
  assert.deepEqual(parseNvidiaMemory(output), large);
  assert.deepEqual(parseNvidiaMemory(output, ''), large);
  assert.deepEqual(parseNvidiaMemory(output, '0'), small);
  assert.deepEqual(parseNvidiaMemory(output, 'GPU-small'), small);
  assert.deepEqual(parseNvidiaMemory(output, '0,1'), large);
  assert.deepEqual(parseNvidiaMemory(output, '1,0'), large);
  assert.deepEqual(parseNvidiaMemory(output, '0, 0'), small);
  assert.equal(parseNvidiaMemory(output, '-1'), null);
  assert.deepEqual(parseNvidiaMemory(output, '0,-1,1'), small);
  assert.deepEqual(parseNvidiaMemory(output, '0,NoDevFiles,1'), small);
  assert.deepEqual(parseNvidiaMemory(output, '1'), large);
  assert.equal(parseNvidiaMemory(output, '2'), null);
  assert.equal(parseNvidiaMemory('Failed to initialize NVML'), null);
  assert.deepEqual(parseNvidiaMemory('0, GPU-only, 8190, 8000'), {
    totalBytes: 8190 * MiB,
    availableBytes: 8000 * MiB,
  });

  const uuidPrefixOutput = [
    '0, GPU-aaa111, 8190, 8000',
    '1, GPU-bbb222, 12282, 12000',
  ].join('\n');
  assert.deepEqual(parseNvidiaMemory(uuidPrefixOutput, 'GPU-a,GPU-b'), large);
  assert.deepEqual(parseNvidiaMemory('0, GPU-wddm, 12282, [N/A]'), {
    totalBytes: 12282 * MiB,
    availableBytes: null,
  });
  assert.deepEqual(parseNvidiaMemory('0, GPU-wddm, 12282, [Not Supported]'), {
    totalBytes: 12282 * MiB,
    availableBytes: null,
  });
});
