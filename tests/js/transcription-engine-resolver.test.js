'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const catalog = require('../../src/main/transcription-engine-catalog');
const resolver = require('../../src/main/transcription-engine-resolver');

const LINUX = { platform: 'linux', arch: 'x64', generateAttemptId: () => 'attempt-1' };

test('supported target matrix resolves CUDA, CPU, and Metal adapters', () => {
  assert.deepEqual(
    catalog.listSupportedTargets().map((target) => [target.platform, target.arch, target.adapterId, target.device]),
    [
      ['win32', 'x64', catalog.ADAPTERS.WINDOWS_CUDA, 'cuda'],
      ['win32', 'x64', catalog.ADAPTERS.WINDOWS_CPU, 'cpu'],
      ['linux', 'x64', catalog.ADAPTERS.LINUX_CUDA, 'cuda'],
      ['linux', 'x64', catalog.ADAPTERS.LINUX_CPU, 'cpu'],
      ['darwin', 'arm64', catalog.ADAPTERS.MACOS_METAL, 'metal'],
    ],
  );
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'linux', arch: 'arm64' }).ok, false);
  assert.match(catalog.resolveAdapterForTarget({ platform: 'darwin', arch: 'x64' }).message, /Apple Silicon/);
  assert.match(catalog.resolveAdapterForTarget({ platform: 'win32', arch: 'arm64' }).message, /Windows 10\/11 x64/);
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'darwin', arch: 'arm64', osRelease: '13.6' }).ok, false);
  assert.equal(catalog.resolveAdapterForTarget({ platform: 'darwin', arch: 'arm64', osRelease: '14.0' }).adapterId, catalog.ADAPTERS.MACOS_METAL);
});

test('Parakeet v3 requests keep supported chosen languages as labels (T2) and refuse other languages', () => {
  for (const unsupported of ['zh', 'ja', 'pa', 'hi', 'ko', 'fa']) {
    const rejected = resolver.resolveTranscriptionRequest({ engine: 'parakeet', language: unsupported }, LINUX);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'PARAKEET_UNSUPPORTED_LANGUAGE');
    assert.doesNotMatch(rejected.message, /Whisper is required/i);
  }

  for (const [inputLanguage, expectedLabel] of [
    [undefined, 'auto'],
    ['auto', 'auto'],
    ['en', 'en'],
    ['fr', 'fr'],
    ['pl', 'pl'],
    ['uk', 'uk'],
  ]) {
    const resolved = resolver.resolveTranscriptionRequest({ engine: 'parakeet', language: inputLanguage }, LINUX);
    assert.equal(resolved.ok, true);
    assert.equal(resolved.request.engine, 'parakeet');
    assert.equal(resolved.request.language, expectedLabel);
    assert.equal(resolved.request.modelId, catalog.PARAKEET_MODEL_ID);
    assert.equal(resolved.request.artifactRevision, catalog.ONNX_MODEL_REVISION);
    // H-1: no GPU runtime proved ready, so the CPU int8 base adapter.
    assert.equal(resolved.request.adapterId, catalog.ADAPTERS.LINUX_CPU);
    assert.equal(resolved.request.boundaryPolicy, catalog.BOUNDARY_POLICY);
    assert.equal(resolved.request.runtimeLockId, catalog.getAdapterSpec(catalog.ADAPTERS.LINUX_CPU).runtimeLockId);
    assert.equal(Object.hasOwn(resolved.request, 'modelSize'), false);
  }

  const cpuResolved = resolver.resolveTranscriptionRequest({ engine: 'parakeet', device: 'cpu' }, LINUX);
  assert.equal(cpuResolved.ok, true);
  assert.equal(cpuResolved.request.adapterId, catalog.ADAPTERS.LINUX_CPU);
  assert.equal(cpuResolved.request.language, 'auto');
});

test('unknown engines are rejected, Whisper is retired and a missing engine means Parakeet v3', () => {
  const unknown = resolver.resolveTranscriptionRequest({ engine: 'nemo', language: 'en', modelSize: 'small' }, LINUX);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'UNKNOWN_ENGINE');

  for (const whisper of [
    { engine: 'whisper', language: 'en', modelSize: 'medium' },
    { engine: ' Whisper ', language: 'en', modelSize: 'small' },
    { engine: 'whisper', language: 'fa', modelSize: 'tiny' },
  ]) {
    const refused = resolver.resolveTranscriptionRequest(whisper, LINUX);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'WHISPER_RETIRED');
  }

  const legacy = resolver.resolveTranscriptionRequest({ language: 'de', modelSize: 'tiny' }, LINUX);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.legacy, false);
  assert.equal(legacy.request.engine, 'parakeet');
  assert.equal(legacy.request.language, 'de');
  assert.equal(legacy.request.adapterId, catalog.ADAPTERS.LINUX_CPU);
  assert.equal(Object.hasOwn(legacy.request, 'modelSize'), false);

  // Explicit GPU device or adapter without engine must never silently fall back to CPU.
  const explicitDeviceNoEngine = resolver.resolveTranscriptionRequest({ device: 'cuda', language: 'fr' }, LINUX);
  assert.equal(explicitDeviceNoEngine.ok, true);
  assert.equal(explicitDeviceNoEngine.request.adapterId, catalog.ADAPTERS.LINUX_CUDA);
  assert.equal(explicitDeviceNoEngine.request.language, 'fr');

  const explicitAdapterNoEngine = resolver.resolveTranscriptionRequest({ adapterId: catalog.ADAPTERS.LINUX_CUDA }, LINUX);
  assert.equal(explicitAdapterNoEngine.ok, true);
  assert.equal(explicitAdapterNoEngine.request.adapterId, catalog.ADAPTERS.LINUX_CUDA);

  const unknownDevice = resolver.resolveTranscriptionRequest({ engine: 'parakeet', device: 'gpu' }, LINUX);
  assert.equal(unknownDevice.ok, false);
  assert.equal(unknownDevice.code, 'PARAKEET_SELECTION_UNAVAILABLE');

  const authorityNoEngine = resolver.resolveTranscriptionRequest({ language: 'en', runtimePath: '/evil' }, LINUX);
  assert.equal(authorityNoEngine.ok, false);
  assert.equal(authorityNoEngine.code, 'PARAKEET_SELECTION_UNAVAILABLE');

  const legacyUnsupported = resolver.resolveTranscriptionRequest({ language: 'fa', modelSize: 'tiny' }, LINUX);
  assert.equal(legacyUnsupported.ok, false);
  assert.equal(legacyUnsupported.code, 'PARAKEET_UNSUPPORTED_LANGUAGE');
});

test('default adapter: GPU only when the caller proved its runtime ready, never over an explicit request', () => {
  const withGpu = { ...LINUX, defaultParakeetAdapterId: catalog.ADAPTERS.LINUX_CUDA };
  assert.equal(resolver.resolveTranscriptionRequest({ engine: 'parakeet' }, withGpu).request.adapterId, catalog.ADAPTERS.LINUX_CUDA);
  // An explicit device or adapter wins over the default in both directions.
  assert.equal(
    resolver.resolveTranscriptionRequest({ engine: 'parakeet', device: 'cpu' }, withGpu).request.adapterId,
    catalog.ADAPTERS.LINUX_CPU,
  );
  const withCpu = { ...LINUX, defaultParakeetAdapterId: catalog.ADAPTERS.LINUX_CPU };
  assert.equal(
    resolver.resolveTranscriptionRequest({ engine: 'parakeet', device: 'cuda' }, withCpu).request.adapterId,
    catalog.ADAPTERS.LINUX_CUDA,
  );
  assert.equal(
    resolver.resolveTranscriptionRequest({ engine: 'parakeet', adapterId: catalog.ADAPTERS.LINUX_CUDA }, withCpu).request.adapterId,
    catalog.ADAPTERS.LINUX_CUDA,
  );
  // A default from another platform is ignored, not trusted.
  const foreign = { ...LINUX, defaultParakeetAdapterId: catalog.ADAPTERS.WINDOWS_CUDA };
  assert.equal(resolver.resolveTranscriptionRequest({ engine: 'parakeet' }, foreign).request.adapterId, catalog.ADAPTERS.LINUX_CPU);
  // Every platform defaults to its base adapter.
  assert.equal(
    resolver.resolveTranscriptionRequest({ engine: 'parakeet' }, { platform: 'win32', arch: 'x64' }).request.adapterId,
    catalog.ADAPTERS.WINDOWS_CPU,
  );
  assert.equal(
    resolver.resolveTranscriptionRequest({ engine: 'parakeet' }, { platform: 'darwin', arch: 'arm64', osRelease: '24.0.0' }).request.adapterId,
    catalog.ADAPTERS.MACOS_METAL,
  );
});

test('replacement requests for re-transcription and resume keep the language rule', () => {
  const replaced = resolver.resolveParakeetReplacementRequest({ language: ' DE ' }, LINUX);
  assert.equal(replaced.ok, true);
  assert.equal(replaced.request.engine, 'parakeet');
  assert.equal(replaced.request.adapterId, catalog.ADAPTERS.LINUX_CPU);
  assert.equal(resolver.resolveParakeetReplacementRequest({ language: '' }, LINUX).ok, true);
  assert.equal(resolver.resolveParakeetReplacementRequest({ language: 'auto' }, LINUX).ok, true);
  const refused = resolver.resolveParakeetReplacementRequest({ language: 'fa' }, LINUX);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'PARAKEET_UNSUPPORTED_LANGUAGE');
});

test('explicit foreign revisions are not replaced', () => {
  const drifted = resolver.resolveTranscriptionRequest({
    engine: 'parakeet',
    language: 'en',
    artifactRevision: 'ffffffffffffffffffffffffffffffffffffffff',
  }, LINUX);
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'PARAKEET_SELECTION_UNAVAILABLE');
});

test('adapter revisions are immutable and runtimes stay outside the managed CUDA 12 tree', () => {
  const spec = catalog.getAdapterSpec(catalog.ADAPTERS.LINUX_CUDA);
  assert.equal(spec.artifactRevision, catalog.ONNX_MODEL_REVISION);
  assert.equal(Object.isFrozen(spec.lock.model), true);
  assert.throws(() => {
    spec.lock.model.revision = 'changed';
  });
  assert.equal(spec.runtimeRelativeDir.startsWith('ai-addons/runtimes/parakeet/'), true);
  assert.equal(spec.runtimeRelativeDir.includes(catalog.MANAGED_CUDA12_ROOT), false);
  assert.equal(spec.modelRelativeDir, `ai-addons/models/transcription/parakeet/${catalog.ONNX_MODEL_REVISION}`);
});

test('stored Parakeet resume requires the exact adapter and lock without silent CPU/GPU substitution', () => {
  const current = resolver.resolveTranscriptionRequest({ engine: 'parakeet', language: 'auto', device: 'cuda' }, LINUX).request;
  assert.equal(resolver.validateStoredRequest(current, LINUX).ok, true);
  assert.equal(resolver.validateStoredRequest({ ...current, language: 'en' }, LINUX).ok, true);
  assert.equal(resolver.validateStoredRequest({ ...current, runtimeLockId: '0'.repeat(64) }, LINUX).code, 'PARAKEET_SELECTION_UNAVAILABLE');
  assert.equal(resolver.validateStoredRequest({ ...current, adapterId: catalog.ADAPTERS.MACOS_METAL }, LINUX).code, 'PARAKEET_SELECTION_UNAVAILABLE');
  assert.equal(resolver.validateStoredRequest({ ...current, adapterId: catalog.ADAPTERS.LINUX_CPU }, LINUX).code, 'PARAKEET_SELECTION_UNAVAILABLE');
});

test('admission enforces exact device and computeType for GPU and CPU int8', () => {
  const request = resolver.resolveTranscriptionRequest({ engine: 'parakeet', language: 'auto', device: 'cuda' }, LINUX).request;
  assert.equal(resolver.evaluateParakeetAdmission(request, { installed: false }).code, 'PARAKEET_NOT_INSTALLED');
  assert.equal(resolver.evaluateParakeetAdmission(request, {
    installed: true,
    artifactValid: true,
    runtimeValid: true,
    deviceAvailable: true,
    device: 'cpu',
  }).code, 'PARAKEET_GPU_UNAVAILABLE');
  assert.deepEqual(resolver.evaluateParakeetAdmission(request, {
    installed: true,
    artifactValid: true,
    runtimeValid: true,
    deviceAvailable: true,
    device: 'cuda',
  }), { ok: true, device: 'cuda', computeType: 'float32' });

  const cpuRequest = resolver.resolveTranscriptionRequest({ engine: 'parakeet', device: 'cpu' }, LINUX).request;
  assert.deepEqual(resolver.evaluateParakeetAdmission(cpuRequest, {
    installed: true,
    artifactValid: true,
    runtimeValid: true,
    deviceAvailable: true,
    device: 'cpu',
  }), { ok: true, device: 'cpu', computeType: 'int8' });
  assert.equal(resolver.evaluateParakeetAdmission(cpuRequest, {
    installed: true,
    artifactValid: true,
    runtimeValid: true,
    deviceAvailable: false,
    device: 'cpu',
  }).code, 'PARAKEET_RUNTIME_INVALID');

  const macRequest = resolver.resolveTranscriptionRequest(
    { engine: 'parakeet', language: 'auto' },
    { platform: 'darwin', arch: 'arm64', osRelease: '24.0.0' },
  ).request;
  assert.deepEqual(resolver.evaluateParakeetAdmission(macRequest, {
    installed: true,
    artifactValid: true,
    runtimeValid: true,
    deviceAvailable: true,
    device: 'metal',
  }), { ok: true, device: 'metal', computeType: 'bfloat16' });
});

test('saved v0.5.0 CPU requests move to the current ONNX model while unknown revisions fail closed', () => {
  for (const [platform, adapterId, runtimeLockId] of [
    ['win32', catalog.ADAPTERS.WINDOWS_CPU, 'bef26e4c2a92bc5dcbfa6b2710438504bf2287e8ce1cf270b6e8fb6059b10ebc'],
    ['linux', catalog.ADAPTERS.LINUX_CPU, 'f3132fb200157aa8049aef2dca0c4d32803b45b5f294239891031a214e5fb290'],
  ]) {
    const target = { platform, arch: 'x64' };
    const spec = catalog.getAdapterSpec(adapterId);
    const saved = {
      schemaVersion: 1, attemptId: 'attempt-v050', engine: 'parakeet', modelId: spec.modelId,
      artifactRevision: catalog.PREVIOUS_ONNX_MODEL_REVISION, adapterId, runtimeLockId,
      language: 'auto', boundaryPolicy: spec.boundaryPolicy,
    };
    for (const result of [
      resolver.validateStoredRequest(saved, target),
      resolver.resolveTranscriptionRequest(saved, target),
    ]) {
      assert.equal(result.ok, true);
      assert.equal(result.request.artifactRevision, catalog.ONNX_MODEL_REVISION);
      assert.equal(result.request.runtimeLockId, spec.runtimeLockId);
    }
    assert.equal(resolver.validateStoredRequest({ ...saved, artifactRevision: 'a'.repeat(40) }, target).ok, false);
  }
});

test('M2: saved v0.5.0 macOS MLX lockDigest resolves and resumes onto active bfloat16 lock while rejecting foreign digests', () => {
  const MAC = { platform: 'darwin', arch: 'arm64', osRelease: '24.0.0' };
  const v050LockId = 'f80912e27d21f83167a1dce222fed0612c61d48cdefe8f15829b0480c86207b7';
  const activeSpec = catalog.getAdapterSpec(catalog.ADAPTERS.MACOS_METAL);
  assert.notEqual(v050LockId, activeSpec.runtimeLockId);

  const savedV050Request = {
    schemaVersion: 1,
    attemptId: 'attempt-v050-upgrade',
    engine: 'parakeet',
    modelId: activeSpec.modelId,
    artifactRevision: activeSpec.artifactRevision,
    adapterId: catalog.ADAPTERS.MACOS_METAL,
    runtimeLockId: v050LockId,
    language: 'auto',
    boundaryPolicy: activeSpec.boundaryPolicy,
  };

  // Stored pending/failed/recovery request from v0.5.0 validates and normalizes to active bfloat16 lock.
  const resumed = resolver.validateStoredRequest(savedV050Request, MAC);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.request.runtimeLockId, activeSpec.runtimeLockId);
  assert.equal(resumed.request.attemptId, 'attempt-v050-upgrade');

  // Explicit resolution carrying the v0.5.0 lockDigest also normalizes onto the active lock.
  const resolved = resolver.resolveTranscriptionRequest(savedV050Request, MAC);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.request.runtimeLockId, activeSpec.runtimeLockId);

  // So does a request saved with the lock of v0.5.1 to v0.5.4.
  const v051LockId = '5e9c1506d671a51c33efffbd1876065bbc58c3b0b349c6653e6ed93a01838c95';
  assert.notEqual(v051LockId, activeSpec.runtimeLockId);
  const resumedV051 = resolver.validateStoredRequest({ ...savedV050Request, runtimeLockId: v051LockId }, MAC);
  assert.equal(resumedV051.request?.runtimeLockId, activeSpec.runtimeLockId);
  for (const [adapterId, lockId, target] of [
    [catalog.ADAPTERS.WINDOWS_CUDA, 'e0a81f95ed6073c00eb68a0e41a646b09a2fdfc93cfc703f856b144261cbaa35', { platform: 'win32', arch: 'x64' }],
    [catalog.ADAPTERS.LINUX_CUDA, '810110f2dd6b3eed1aba2dba39aa62d5e1bd8efc2095445ba44cafd3ce0208c0', LINUX],
  ]) {
    const { modelId, artifactRevision, runtimeLockId, boundaryPolicy } = catalog.getAdapterSpec(adapterId);
    assert.notEqual(lockId, runtimeLockId);
    const saved = { ...savedV050Request, modelId, artifactRevision, boundaryPolicy, adapterId, runtimeLockId: lockId };
    assert.equal(resolver.validateStoredRequest(saved, target).request?.runtimeLockId, runtimeLockId, adapterId);
  }

  // Unknown or foreign digests still fail closed on macOS and on Linux/Windows.
  const foreignMac = resolver.validateStoredRequest({ ...savedV050Request, runtimeLockId: 'a'.repeat(64) }, MAC);
  assert.equal(foreignMac.ok, false);
  assert.equal(foreignMac.code, 'PARAKEET_SELECTION_UNAVAILABLE');

  const linuxSpec = catalog.getAdapterSpec(catalog.ADAPTERS.LINUX_CUDA);
  const crossPlatformAlias = resolver.validateStoredRequest({
    ...savedV050Request,
    modelId: linuxSpec.modelId,
    artifactRevision: linuxSpec.artifactRevision,
    adapterId: catalog.ADAPTERS.LINUX_CUDA,
    runtimeLockId: v050LockId,
  }, LINUX);
  assert.equal(crossPlatformAlias.ok, false);
  assert.equal(crossPlatformAlias.code, 'PARAKEET_SELECTION_UNAVAILABLE');
});

test('Qwen3-ASR requests resolve model variants, languages (including fa), contextTerms, device, and reject client authority', () => {
  const WIN = { platform: 'win32', arch: 'x64', cpuSupportsAvx2: false, generateAttemptId: () => 'attempt-qwen-1' };

  const defaultResolved = resolver.resolveTranscriptionRequest({
    engine: 'qwen3-asr',
    language: 'fa',
    contextTerms: '  Metformin\nAtorvastatin\x00  ',
  }, WIN);
  assert.equal(defaultResolved.ok, true);
  assert.equal(defaultResolved.request.engine, 'qwen3-asr');
  assert.equal(defaultResolved.request.modelId, 'qwen3-asr-0.6b');
  assert.equal(defaultResolved.request.variant, '0.6b');
  assert.equal(defaultResolved.request.language, 'fa');
  assert.equal(defaultResolved.request.device, 'cpu');
  assert.equal(defaultResolved.request.runtimeId, 'crispasr-win-x64-cpu-legacy-v0.8.61');
  assert.equal(defaultResolved.request.contextTerms, 'Metformin Atorvastatin');
  assert.equal(defaultResolved.request.boundaryPolicy, 'qwen3-asr-boundaries-v1');

  const largeCuda = resolver.resolveTranscriptionRequest({
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-1.7b',
    language: 'auto',
    device: 'cuda',
  }, WIN);
  assert.equal(largeCuda.ok, true);
  assert.equal(largeCuda.request.modelId, 'qwen3-asr-1.7b');
  assert.equal(largeCuda.request.device, 'cuda');
  assert.equal(largeCuda.request.runtimeId, 'crispasr-win-x64-cuda13-v0.8.61');

  const unsupportedLang = resolver.resolveTranscriptionRequest({
    engine: 'qwen3-asr',
    language: 'xx',
  }, WIN);
  assert.equal(unsupportedLang.ok, false);
  assert.equal(unsupportedLang.code, 'QWEN3_ASR_UNSUPPORTED_LANGUAGE');

  const clientAuthority = resolver.resolveTranscriptionRequest({
    engine: 'qwen3-asr',
    language: 'fa',
    modelPath: '/evil/model.gguf',
  }, WIN);
  assert.equal(clientAuthority.ok, false);
  assert.equal(clientAuthority.code, 'QWEN3_ASR_SELECTION_UNAVAILABLE');

  // validateStoredRequest accepts exact stored Qwen3-ASR request and rejects drifted revision/runtime.
  const storedOk = resolver.validateStoredRequest(defaultResolved.request, WIN);
  assert.equal(storedOk.ok, true);
  assert.equal(storedOk.request.modelId, 'qwen3-asr-0.6b');
  assert.equal(storedOk.request.language, 'fa');

  // A request saved before an app update names that app's runtime version. It continues on the current one.
  const olderRuntime = (runtimeId) => resolver.validateStoredRequest({ ...defaultResolved.request, runtimeId }, WIN);
  const storedOlder = olderRuntime('crispasr-win-x64-cpu-legacy-v0.8.60');
  assert.equal(storedOlder.ok, true);
  assert.equal(storedOlder.request.runtimeId, 'crispasr-win-x64-cpu-legacy-v0.8.61');
  for (const other of ['crispasr-win-x64-cuda13-v0.8.60', 'crispasr-linux-x64-cpu-legacy-v0.8.60', 'crispasr-win-x64-cpu-legacy']) {
    assert.equal(olderRuntime(other).code, 'QWEN3_ASR_SELECTION_UNAVAILABLE', other);
  }

  const storedBadRev = resolver.validateStoredRequest({
    ...defaultResolved.request,
    artifactRevision: '0'.repeat(40),
  }, WIN);
  assert.equal(storedBadRev.ok, false);
  assert.equal(storedBadRev.code, 'QWEN3_ASR_SELECTION_UNAVAILABLE');
});

test('H1: omitted Qwen3-ASR device resolves consistently with installed/preferred CUDA, Metal, or CPU without overriding explicit device', () => {
  const winCudaDefault = resolver.resolveTranscriptionRequest(
    { engine: 'qwen3-asr', language: 'fa' },
    { platform: 'win32', arch: 'x64', hasCuda13: true, defaultQwen3AsrDevice: 'cuda', cpuSupportsAvx2: true },
  );
  assert.equal(winCudaDefault.ok, true);
  assert.equal(winCudaDefault.request.device, 'cuda');
  assert.equal(winCudaDefault.request.runtimeId, 'crispasr-win-x64-cuda13-v0.8.61');

  const winHasCudaOnly = resolver.resolveTranscriptionRequest(
    { engine: 'qwen3-asr', language: 'fa' },
    { platform: 'win32', arch: 'x64', hasCuda13: true, cpuSupportsAvx2: true },
  );
  assert.equal(winHasCudaOnly.ok, true);
  assert.equal(winHasCudaOnly.request.device, 'cuda');
  assert.equal(winHasCudaOnly.request.runtimeId, 'crispasr-win-x64-cuda13-v0.8.61');

  // Explicit device: 'cuda' ALWAYS resolves to CUDA even when defaultQwen3AsrDevice is 'cpu'.
  const explicitCuda = resolver.resolveTranscriptionRequest(
    { engine: 'qwen3-asr', language: 'fa', device: 'cuda' },
    { platform: 'win32', arch: 'x64', hasCuda13: false, defaultQwen3AsrDevice: 'cpu', cpuSupportsAvx2: true },
  );
  assert.equal(explicitCuda.ok, true);
  assert.equal(explicitCuda.request.device, 'cuda');
  assert.equal(explicitCuda.request.runtimeId, 'crispasr-win-x64-cuda13-v0.8.61');

  // Explicit device: 'cpu' wins over defaultQwen3AsrDevice: 'cuda'.
  const explicitCpu = resolver.resolveTranscriptionRequest(
    { engine: 'qwen3-asr', language: 'fa', device: 'cpu' },
    { platform: 'win32', arch: 'x64', hasCuda13: true, defaultQwen3AsrDevice: 'cuda', cpuSupportsAvx2: true },
  );
  assert.equal(explicitCpu.ok, true);
  assert.equal(explicitCpu.request.device, 'cpu');
  assert.equal(explicitCpu.request.runtimeId, 'crispasr-win-x64-cpu-avx2-v0.8.61');

  // macOS arm64 always resolves Metal even if a foreign default is passed.
  const macMetal = resolver.resolveTranscriptionRequest(
    { engine: 'qwen3-asr', language: 'fa' },
    { platform: 'darwin', arch: 'arm64', defaultQwen3AsrDevice: 'cuda' },
  );
  assert.equal(macMetal.ok, true);
  assert.equal(macMetal.request.device, 'metal');
  assert.equal(macMetal.request.runtimeId, 'crispasr-macos-arm64-metal-v0.8.61');
});
