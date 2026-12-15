'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { ROOT, readUtf8 } = require('./source-scan-helpers');
const migrationHelpers = require('../../src/renderer/cuda-migration-helpers');
const {
  CUDA_MIGRATION_DOWNLOAD_ID,
  CUDA_MIGRATION_STEP_KINDS,
  detectCudaMigrationState,
  buildCudaMigrationPlan,
  createCudaMigrationRunnerState,
  runCudaMigrationPlan,
  buildCudaMigrationDownloadsEntry,
} = migrationHelpers;

const indexHtml = readUtf8(path.join(ROOT, 'src/renderer/index.html')).replace(/\r\n/g, '\n');
const stylesCss = readUtf8(path.join(ROOT, 'src/renderer/styles.css')).replace(/\r\n/g, '\n');
const appSource = readUtf8(path.join(ROOT, 'src/renderer/app.js')).replace(/\r\n/g, '\n');

function makeLegacySummaryModel(overrides = {}) {
  return {
    modelId: 'qwen35-9b-q4km',
    modelName: 'Qwen3.5 9B',
    installed: true,
    removalPending: false,
    setupComplete: true,
    status: 'ready',
    runtimeOutdated: true,
    legacyCudaMajor: 12,
    runtimeDownloadBytes: 620 * 1024 * 1024,
    remainingModelDownloadBytes: 0,
    modelWeightsValid: true,
    repairAvailable: true,
    ...overrides,
  };
}

function makeLegacyParakeetCuda(overrides = {}) {
  return {
    engine: 'parakeet',
    adapterId: 'parakeet-onnx-linux-cuda-v1',
    device: 'cuda',
    status: 'repair-required',
    runtimeOutdated: true,
    downloadBytes: 950 * 1024 * 1024,
    storageBytes: 880 * 1024 * 1024,
    ...overrides,
  };
}

// ============================================================================
// Detection tests
// ============================================================================

test('macOS never shows the CUDA migration card even when mock data contains legacy flags', () => {
  const detection = detectCudaMigrationState({
    platform: 'darwin',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    cudaInfo: { managedRuntimePresent: true, installed: true },
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ runtimeOutdated: true, legacyCudaMajor: 12 }),
          makeLegacySummaryModel({ modelId: 'mac-legacy', runtimeOutdated: true, legacyCudaMajor: undefined }),
        ],
      },
    },
    parakeetCudaStatus: makeLegacyParakeetCuda(),
  });

  assert.equal(detection.visible, false);
  assert.equal(detection.mode, 'none');
  assert.equal(detection.hasLegacyItems, false);
  assert.equal(detection.canRunMigration, false);

  const plan = buildCudaMigrationPlan(detection);
  assert.equal(plan.visible, false);
  assert.equal(plan.canRunMigration, false);
  assert.deepEqual(plan.steps, []);
});

test('clean CUDA 13 / no-legacy installs on Windows and Linux stay hidden', () => {
  for (const platform of ['win32', 'linux']) {
    const detection = detectCudaMigrationState({
      platform,
      distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
      cudaInfo: { managedRuntimePresent: false, installed: false },
      aiStatus: {
        summaryLibrary: {
          models: [
            makeLegacySummaryModel({ runtimeOutdated: false, legacyCudaMajor: undefined }),
            makeLegacySummaryModel({ modelId: 'uninstalled', installed: false, runtimeOutdated: true, legacyCudaMajor: 12 }),
          ],
        },
      },
      parakeetCudaStatus: {
        engine: 'parakeet',
        adapterId: platform === 'win32' ? 'parakeet-onnx-win-cuda-v1' : 'parakeet-onnx-linux-cuda-v1',
        device: 'cuda',
        status: 'ready',
        runtimeOutdated: false,
      },
    });

    assert.equal(detection.visible, false, `${platform} clean install should be hidden`);
    assert.equal(detection.mode, 'none');
    assert.equal(detection.hasLegacyItems, false);
    assert.equal(detection.canRunMigration, false);
  }
});

test('Windows Direct detects legacy CUDA 12 Parakeet + multiple summary models and deduplicates shared llama.cpp runtime bytes', () => {
  const sharedRuntimeBytes = 600 * 1024 * 1024;
  const parakeetBytes = 900 * 1024 * 1024;
  const detection = detectCudaMigrationState({
    platform: 'win32',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    cudaInfo: { managedRuntimePresent: true }, // Windows must never treat Linux managed runtime as present
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({
            modelId: 'qwen35-9b-q4km',
            modelName: 'Qwen3.5 9B',
            runtimeDownloadBytes: sharedRuntimeBytes,
          }),
          makeLegacySummaryModel({
            modelId: 'bonsai2-9b-q2',
            modelName: 'Bonsai 2 9B',
            runtimeDownloadBytes: sharedRuntimeBytes,
          }),
        ],
      },
    },
    parakeetCudaStatus: makeLegacyParakeetCuda({
      adapterId: 'parakeet-onnx-win-cuda-v1',
      downloadBytes: parakeetBytes,
    }),
  });

  assert.equal(detection.visible, true);
  assert.equal(detection.mode, 'direct');
  assert.equal(detection.canRunMigration, true);
  assert.equal(detection.legacyManagedLinuxRuntime, null);
  assert.equal(detection.legacySummaryModels.length, 2);
  assert.equal(detection.parakeetCudaLegacy.adapterId, 'parakeet-onnx-win-cuda-v1');

  const plan = buildCudaMigrationPlan(detection);
  assert.equal(plan.canRunMigration, true);
  // Shared llama.cpp runtime counted ONCE, not twice!
  assert.equal(plan.totalDownloadBytes, parakeetBytes + sharedRuntimeBytes);
  assert.equal(plan.downloads.length, 2);
  assert.deepEqual(
    plan.steps.map((s) => s.kind),
    [
      CUDA_MIGRATION_STEP_KINDS.UNLOAD_MODEL,
      CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA,
      CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL,
      CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL,
    ],
  );
  assert.deepEqual(
    plan.steps.filter((s) => s.kind === CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL).map((s) => s.modelId),
    ['qwen35-9b-q4km', 'bonsai2-9b-q2'],
  );
});

test('Linux Direct detects legacy managed CUDA 12 runtime, Parakeet CUDA 12, and single legacy summary model in exact step order', () => {
  const detection = detectCudaMigrationState({
    platform: 'linux',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    cudaInfo: { managedRuntimePresent: true, storageBytes: 2.1 * 1024 * 1024 * 1024 },
    aiStatus: {
      summaryLibrary: {
        models: [makeLegacySummaryModel()],
      },
    },
    parakeetCudaStatus: makeLegacyParakeetCuda(),
  });

  assert.equal(detection.visible, true);
  assert.equal(detection.mode, 'direct');
  assert.equal(detection.canRunMigration, true);
  assert.ok(detection.legacyManagedLinuxRuntime && detection.legacyManagedLinuxRuntime.present);

  const plan = buildCudaMigrationPlan(detection);
  assert.ok(plan.removals.some((item) => item.kind === 'linux-managed-cuda12'));
  assert.deepEqual(
    plan.steps.map((s) => s.kind),
    [
      CUDA_MIGRATION_STEP_KINDS.UNLOAD_MODEL,
      CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12,
      CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA,
      CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL,
    ],
  );
});

test('Linux Direct with only legacy managed CUDA 12 runtime still offers cleanup migration', () => {
  const detection = detectCudaMigrationState({
    platform: 'linux',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: { summaryLibrary: { models: [] } },
    parakeetCudaStatus: { status: 'not-installed', device: 'cuda' },
  });

  assert.equal(detection.visible, true);
  assert.equal(detection.mode, 'direct');
  assert.equal(detection.canRunMigration, true);

  const plan = buildCudaMigrationPlan(detection);
  assert.deepEqual(plan.steps.map((s) => s.kind), [
    CUDA_MIGRATION_STEP_KINDS.UNLOAD_MODEL,
    CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12,
  ]);
  assert.equal(plan.downloads.length, 0);
  assert.equal(plan.totalDownloadBytes, 0);
});

test('falls back to aiStatus.features.summary when summaryLibrary is absent', () => {
  const detection = detectCudaMigrationState({
    platform: 'win32',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    aiStatus: {
      features: {
        summary: {
          status: 'ready',
          modelId: 'qwen35-9b-q4km',
          modelName: 'Qwen3.5 9B',
          runtimeOutdated: true,
          runtimeCache: { runtimeOutdated: true, legacyCudaMajor: 12 },
          repairAvailable: true,
        },
      },
    },
  });

  assert.equal(detection.visible, true);
  assert.equal(detection.legacySummaryModels.length, 1);
  assert.equal(detection.legacySummaryModels[0].modelId, 'qwen35-9b-q4km');
});

test('Windows Store mode shows guidance-only card with no runtime download action for CUDA 12 system toolkit or legacy items', async () => {
  const detection = detectCudaMigrationState({
    platform: 'win32',
    distributionMode: { isStoreBuild: true, storeChannel: 'microsoft-store', allowsRuntimeCodeDownload: false },
    cudaInfo: {
      systemCuda: {
        driver: { available: true, driverVersion: '585.10' },
        cuda12: { version: '12.8' },
        cuda13: null,
        cudnn9: { found: true, version: '9.8', cudaMajor: 12 },
        backends: {
          parakeetGpu: { ready: false, status: 'incompatible_cuda_major', code: 'CUDA_13_REQUIRED' },
          llamaCpp: { ready: false, status: 'incompatible_cuda_major', code: 'CUDA_13_REQUIRED' },
        },
      },
    },
    aiStatus: { summaryLibrary: { models: [] } },
  });

  assert.equal(detection.visible, true);
  assert.equal(detection.mode, 'store-guidance');
  assert.equal(detection.canRunMigration, false);
  assert.equal(detection.showGpuSettingsLink, true);
  assert.match(detection.guidanceBody, /CUDA 13/i);
  assert.match(detection.guidanceBody, /cuDNN 9/i);

  const plan = buildCudaMigrationPlan(detection);
  assert.equal(plan.canRunMigration, false);
  assert.deepEqual(plan.steps, []);

  // Attempting to run a store-guidance plan must never invoke any executor
  let invoked = 0;
  const result = await runCudaMigrationPlan(plan, {
    unloadModel: async () => { invoked += 1; },
    removeLegacyCudaRuntime: async () => { invoked += 1; },
    repairParakeetCuda: async () => { invoked += 1; },
    repairSummaryModel: async () => { invoked += 1; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'not-applicable');
  assert.equal(invoked, 0);
});

test('Linux Store mode (Flathub) with legacy CUDA 12 items shows guidance-only card with zero runtime download or uninstall actions', () => {
  const detection = detectCudaMigrationState({
    platform: 'linux',
    distributionMode: { isStoreBuild: true, storeChannel: 'flathub', allowsRuntimeCodeDownload: false },
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: {
      summaryLibrary: {
        models: [makeLegacySummaryModel()],
      },
    },
  });

  assert.equal(detection.visible, true);
  assert.equal(detection.mode, 'store-guidance');
  assert.equal(detection.canRunMigration, false);
  assert.equal(detection.showGpuSettingsLink, false);
  assert.equal(buildCudaMigrationPlan(detection).steps.length, 0);
});

test('blocked repair (repairAvailable === false) surfaces blocker and never falls back to CPU', () => {
  const detection = detectCudaMigrationState({
    platform: 'linux',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({
            repairAvailable: false,
            repairBlockedReason: 'NVIDIA driver 580.65.06 or newer is required for CUDA 13.',
          }),
        ],
      },
    },
  });

  assert.equal(detection.visible, true);
  assert.equal(detection.blockedItems.length, 1);
  assert.match(detection.blockedItems[0].reason, /580\.65\.06/);
  // Must not auto-remove Linux managed CUDA 12 runtime while a blocked legacy summary model still depends on it
  assert.equal(detection.canRunMigration, false);
  const plan = buildCudaMigrationPlan(detection);
  assert.equal(plan.canRunMigration, false);
  assert.deepEqual(plan.steps, []);
});

test('summary model blocked ONLY by Avanevis own loaded model remains upgradeable because Step 1 unloads it', () => {
  const detection = detectCudaMigrationState({
    platform: 'win32',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    loadedModelState: { status: 'loaded', modelId: 'other-model', modelName: 'Other' },
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({
            repairAvailable: false,
            repairFit: {
              status: 'needs_more_memory',
              blocked: true,
              memoryType: 'VRAM',
              minimumRuntimeBytes: 6e9,
              totalMemoryBytes: 12e9,
              availableMemoryBytes: 2e9,
              reason: 'Free VRAM is currently low while another model is loaded.',
            },
          }),
        ],
      },
    },
  });

  assert.equal(detection.visible, true);
  assert.equal(detection.canRunMigration, true);
  assert.equal(detection.blockedItems.length, 0);
  const plan = buildCudaMigrationPlan(detection);
  assert.deepEqual(plan.steps.map((s) => s.kind), [
    CUDA_MIGRATION_STEP_KINDS.UNLOAD_MODEL,
    CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL,
  ]);
});

// ============================================================================
// Sequential execution, re-entrancy, cancel, and partial-failure tests
// ============================================================================

test('runCudaMigrationPlan executes strictly sequentially in exact order with never more than 1 concurrent step', async () => {
  const detection = detectCudaMigrationState({
    platform: 'linux',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ modelId: 'model-a', modelName: 'Model A' }),
          makeLegacySummaryModel({ modelId: 'model-b', modelName: 'Model B' }),
        ],
      },
    },
    parakeetCudaStatus: makeLegacyParakeetCuda(),
  });
  const plan = buildCudaMigrationPlan(detection);

  const trace = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const track = (tag) => async () => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    trace.push(`start:${tag}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    trace.push(`end:${tag}`);
    inFlight -= 1;
    return { ok: true };
  };

  const progressEvents = [];
  const result = await runCudaMigrationPlan(
    plan,
    {
      unloadModel: track('unload'),
      removeLegacyCudaRuntime: track('remove-cuda12'),
      repairParakeetCuda: (step) => track(`parakeet:${step.adapterId}`)(),
      repairSummaryModel: (step) => track(`summary:${step.modelId}`)(),
    },
    {
      state: createCudaMigrationRunnerState(),
      onProgress: (snap) => progressEvents.push(snap),
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(maxConcurrent, 1, 'steps must never run concurrently');
  assert.deepEqual(trace, [
    'start:unload', 'end:unload',
    'start:remove-cuda12', 'end:remove-cuda12',
    'start:parakeet:parakeet-onnx-linux-cuda-v1', 'end:parakeet:parakeet-onnx-linux-cuda-v1',
    'start:summary:model-a', 'end:summary:model-a',
    'start:summary:model-b', 'end:summary:model-b',
  ]);
  assert.equal(result.completedSteps.length, 5);
  assert.equal(result.skippedSteps.length, 0);
  assert.equal(result.failedStep, null);
  assert.equal(progressEvents[progressEvents.length - 1].status, 'completed');
  assert.equal(progressEvents[progressEvents.length - 1].percent, 100);
});

test('re-entrancy guard rejects concurrent runCudaMigrationPlan calls', async () => {
  const detection = detectCudaMigrationState({
    platform: 'win32',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    aiStatus: { summaryLibrary: { models: [makeLegacySummaryModel()] } },
  });
  const plan = buildCudaMigrationPlan(detection);
  const sharedState = createCudaMigrationRunnerState();

  let releaseUnload;
  let unloadCalls = 0;
  let summaryCalls = 0;

  const firstRun = runCudaMigrationPlan(
    plan,
    {
      unloadModel: () => new Promise((resolve) => {
        unloadCalls += 1;
        releaseUnload = () => resolve({ ok: true });
      }),
      repairSummaryModel: async () => {
        summaryCalls += 1;
        return { ok: true };
      },
    },
    { state: sharedState },
  );

  // Concurrent second call must fail immediately without calling executors
  const secondResult = await runCudaMigrationPlan(
    plan,
    {
      unloadModel: async () => { unloadCalls += 1; return { ok: true }; },
      repairSummaryModel: async () => { summaryCalls += 1; return { ok: true }; },
    },
    { state: sharedState },
  );

  assert.equal(secondResult.ok, false);
  assert.equal(secondResult.status, 'already-running');
  assert.equal(secondResult.code, 'CUDA_MIGRATION_ALREADY_RUNNING');
  assert.equal(unloadCalls, 1);

  releaseUnload();
  const firstResult = await firstRun;
  assert.equal(firstResult.ok, true);
  assert.equal(unloadCalls, 1);
  assert.equal(summaryCalls, 1);
  assert.equal(sharedState.running, false);
});

test('cancel before step 1 skips all steps and makes zero executor calls', async () => {
  const detection = detectCudaMigrationState({
    platform: 'linux',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: { summaryLibrary: { models: [makeLegacySummaryModel()] } },
  });
  const plan = buildCudaMigrationPlan(detection);

  const calls = [];
  const result = await runCudaMigrationPlan(
    plan,
    {
      unloadModel: async () => { calls.push('unload'); return { ok: true }; },
      removeLegacyCudaRuntime: async () => { calls.push('remove'); return { ok: true }; },
      repairSummaryModel: async () => { calls.push('summary'); return { ok: true }; },
    },
    {
      state: createCudaMigrationRunnerState(),
      isCancelled: () => true,
    },
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.cancelled, true);
  assert.deepEqual(calls, []);
  assert.equal(result.completedSteps.length, 0);
  assert.equal(result.skippedSteps.length, 3);
});

test('cancel during step 2 finishes step 2 cleanly and skips steps 3+ with no further IPC calls', async () => {
  const detection = detectCudaMigrationState({
    platform: 'linux',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ modelId: 'model-a', modelName: 'Model A' }),
          makeLegacySummaryModel({ modelId: 'model-b', modelName: 'Model B' }),
        ],
      },
    },
    parakeetCudaStatus: makeLegacyParakeetCuda(),
  });
  const plan = buildCudaMigrationPlan(detection);
  const runnerState = createCudaMigrationRunnerState();

  const calls = [];
  const result = await runCudaMigrationPlan(
    plan,
    {
      unloadModel: async () => {
        calls.push('unload');
        return { ok: true };
      },
      removeLegacyCudaRuntime: async () => {
        calls.push('remove-start');
        // User clicks Cancel while step 2 is in flight
        runnerState.cancelRequested = true;
        await new Promise((resolve) => setTimeout(resolve, 5));
        calls.push('remove-end');
        return { ok: true };
      },
      repairParakeetCuda: async () => {
        calls.push('parakeet');
        return { ok: true };
      },
      repairSummaryModel: async (step) => {
        calls.push(`summary:${step.modelId}`);
        return { ok: true };
      },
    },
    { state: runnerState },
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.cancelled, true);
  assert.deepEqual(calls, ['unload', 'remove-start', 'remove-end']);
  assert.equal(result.completedSteps.length, 2);
  assert.equal(result.skippedSteps.length, 3);
  assert.equal(result.steps[0].status, 'completed');
  assert.equal(result.steps[1].status, 'completed');
  assert.equal(result.steps[2].status, 'skipped');
  assert.equal(result.steps[3].status, 'skipped');
  assert.equal(result.steps[4].status, 'skipped');
});

test('failure on unload stops immediately and never proceeds to remove or repair', async () => {
  const detection = detectCudaMigrationState({
    platform: 'linux',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: { summaryLibrary: { models: [makeLegacySummaryModel()] } },
  });
  const plan = buildCudaMigrationPlan(detection);

  const calls = [];
  const result = await runCudaMigrationPlan(
    plan,
    {
      unloadModel: async () => {
        calls.push('unload');
        throw new Error('Active model process refused to exit.');
      },
      removeLegacyCudaRuntime: async () => { calls.push('remove'); return { ok: true }; },
      repairSummaryModel: async () => { calls.push('summary'); return { ok: true }; },
    },
    { state: createCudaMigrationRunnerState() },
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.deepEqual(calls, ['unload']);
  assert.equal(result.failedStep.kind, CUDA_MIGRATION_STEP_KINDS.UNLOAD_MODEL);
  assert.match(result.failedStep.error, /refused to exit/i);
  assert.equal(result.completedSteps.length, 0);
  assert.equal(result.skippedSteps.length, 2);
});

test('failure on legacy CUDA 12 removal stops immediately and never proceeds to repair', async () => {
  const detection = detectCudaMigrationState({
    platform: 'linux',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: { summaryLibrary: { models: [makeLegacySummaryModel()] } },
    parakeetCudaStatus: makeLegacyParakeetCuda(),
  });
  const plan = buildCudaMigrationPlan(detection);

  const calls = [];
  const result = await runCudaMigrationPlan(
    plan,
    {
      unloadModel: async () => { calls.push('unload'); return { ok: true }; },
      removeLegacyCudaRuntime: async () => {
        calls.push('remove');
        return { ok: false, message: 'GPU_RUNTIME_COMPUTE_BUSY: Local AI work is running.' };
      },
      repairParakeetCuda: async () => { calls.push('parakeet'); return { ok: true }; },
      repairSummaryModel: async () => { calls.push('summary'); return { ok: true }; },
    },
    { state: createCudaMigrationRunnerState() },
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.deepEqual(calls, ['unload', 'remove']);
  assert.equal(result.failedStep.kind, CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12);
  assert.match(result.errorMessage, /GPU_RUNTIME_COMPUTE_BUSY/);
  assert.equal(result.completedSteps.length, 1);
  assert.equal(result.skippedSteps.length, 2);
});

test('partial failure on summary model 1 of 2 stops, names failed model, and skips model 2', async () => {
  const detection = detectCudaMigrationState({
    platform: 'win32',
    distributionMode: { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ modelId: 'model-1', modelName: 'Qwen3.5 9B' }),
          makeLegacySummaryModel({ modelId: 'model-2', modelName: 'Bonsai 2 9B' }),
        ],
      },
    },
  });
  const plan = buildCudaMigrationPlan(detection);

  const calls = [];
  const result = await runCudaMigrationPlan(
    plan,
    {
      unloadModel: async () => { calls.push('unload'); return { ok: true }; },
      repairSummaryModel: async (step) => {
        calls.push(step.modelId);
        if (step.modelId === 'model-1') {
          throw new Error('Checksum verification failed for CUDA 13 archive.');
        }
        return { ok: true };
      },
    },
    { state: createCudaMigrationRunnerState() },
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.deepEqual(calls, ['unload', 'model-1']);
  assert.equal(result.failedStep.modelId, 'model-1');
  assert.match(result.failedStep.label, /Qwen3\.5 9B/);
  assert.match(result.failedStep.error, /Checksum verification failed/);
  assert.equal(result.completedSteps.length, 1);
  assert.equal(result.skippedSteps.length, 1);
  assert.equal(result.skippedSteps[0].modelId, 'model-2');
});

test('buildCudaMigrationDownloadsEntry feeds Task D with expected id, source, settingsTarget, and cancel state', () => {
  const activeEntry = buildCudaMigrationDownloadsEntry({
    status: 'running',
    cancelRequested: false,
    stepIndex: 1,
    totalSteps: 3,
    percent: 33,
    step: { kind: CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA, label: 'Upgrade Parakeet v3 (GPU) to CUDA 13' },
    message: 'Step 2 of 3: Upgrade Parakeet v3 (GPU) to CUDA 13',
  });
  assert.equal(activeEntry.id, CUDA_MIGRATION_DOWNLOAD_ID);
  assert.equal(activeEntry.source, 'migration');
  assert.equal(activeEntry.label, 'CUDA 12 → 13 upgrade');
  assert.equal(activeEntry.settingsTarget, 'ai-addons');
  assert.equal(activeEntry.status, 'active');
  assert.equal(activeEntry.cancellable, true);
  assert.equal(activeEntry.percent, 33);

  const cancellingEntry = buildCudaMigrationDownloadsEntry({
    status: 'running',
    cancelRequested: true,
    stepIndex: 1,
    totalSteps: 3,
    percent: 33,
    step: { kind: CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA, label: 'Upgrade Parakeet v3 (GPU) to CUDA 13' },
  });
  assert.equal(cancellingEntry.status, 'cancelling');
  assert.equal(cancellingEntry.cancellable, false);
  assert.match(cancellingEntry.message, /Cancelling after the current step finishes/i);
});

// ============================================================================
// HTML / CSS / app.js structural & behavioral checks
// ============================================================================

test('index.html loads cuda-migration-helpers.js and places #cuda-migration-card at top of #ai-addons-settings with aria-live', () => {
  const helperScriptPos = indexHtml.indexOf('<script src="cuda-migration-helpers.js" defer></script>');
  const appScriptPos = indexHtml.indexOf('<script src="app.js" defer></script>');
  assert.ok(helperScriptPos !== -1, 'cuda-migration-helpers.js script tag missing');
  assert.ok(helperScriptPos < appScriptPos, 'cuda-migration-helpers.js must load before app.js');

  const aiSectionPos = indexHtml.indexOf('id="ai-addons-settings"');
  const cardPos = indexHtml.indexOf('id="cuda-migration-card"');
  const addonListPos = indexHtml.indexOf('class="ai-addon-list"');
  assert.ok(aiSectionPos !== -1 && cardPos !== -1 && addonListPos !== -1);
  assert.ok(aiSectionPos < cardPos && cardPos < addonListPos, '#cuda-migration-card must sit at the top of #ai-addons-settings before .ai-addon-list');

  // Card hidden by default
  assert.match(indexHtml, /id="cuda-migration-card"[^>]*\bhidden\b/);
  // Explicit consent controls and aria-live="polite" present
  assert.ok(indexHtml.includes('id="cuda-migration-consent"'));
  assert.ok(indexHtml.includes('id="cuda-migration-confirm-btn"'));
  assert.ok(indexHtml.includes('id="cuda-migration-consent-cancel-btn"'));
  assert.ok(indexHtml.includes('id="cuda-migration-start-btn"'));
  assert.ok(indexHtml.includes('id="cuda-migration-cancel-btn"'));
  assert.ok(indexHtml.includes('id="cuda-migration-progress-text"'));
  assert.match(indexHtml, /id="cuda-migration-progress-text"[^>]*aria-live="polite"/);
  assert.match(indexHtml, /id="cuda-migration-feedback"[^>]*aria-live="polite"/);
});

test('styles.css styles .cuda-migration-card and honors prefers-reduced-motion', () => {
  assert.match(stylesCss, /\.cuda-migration-card\b/);
  assert.match(stylesCss, /\.cuda-migration-consent\b/);
  assert.match(stylesCss, /\.cuda-migration-steps\b/);
  assert.match(stylesCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.cuda-migration/);
});

test('app.js wires passive Parakeet CUDA status, explicit consent, existing Repair/Uninstall IPCs, and Task D indicator cleanup', () => {
  assert.match(appSource, /window\.cudaMigrationHelpers/);
  assert.match(appSource, /parakeetCudaMigrationStatus/);
  assert.match(appSource, /getTranscriptionEngineStatus\(\{\s*engine:\s*'parakeet',\s*device:\s*'cuda',\s*includeStorage:\s*false\s*,?\s*\}\)/);
  assert.match(appSource, /window\.electronAPI\.unloadHistoryQaModel/);
  assert.match(appSource, /window\.electronAPI\.uninstallGPU/);
  assert.match(appSource, /runtimeOnlyRepair:\s*true/);
  assert.match(appSource, /unloadLoadedModel:\s*true/);
  assert.match(appSource, /operation:\s*'repair'/);
  assert.match(appSource, /avanevisDownloadsIndicator\.upsertEntry/);
  assert.match(appSource, /avanevisDownloadsIndicator\.removeEntry/);
});

// ============================================================================
// Behavioral renderer VM harness tests against src/renderer/app.js
// ============================================================================

function extractBalancedFunction(source, signaturePrefix) {
  const start = source.indexOf(signaturePrefix);
  assert.notEqual(start, -1, `missing function: ${signaturePrefix}`);
  const sigEnd = source.indexOf(') {', start);
  assert.notEqual(sigEnd, -1, `missing opening brace: ${signaturePrefix}`);
  const open = sigEnd + 2;
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail(`unbalanced braces for ${signaturePrefix}`);
  return '';
}

function makeFakeElement(tagName = 'div', id = '') {
  const classes = new Set();
  const listeners = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    hidden: id === 'cuda-migration-card',
    disabled: false,
    textContent: '',
    style: {},
    dataset: {},
    attributes: {},
    children: [],
    focused: false,
    scrolledIntoView: false,
    get className() {
      return [...classes].join(' ');
    },
    set className(val) {
      classes.clear();
      for (const token of String(val || '').split(/\s+/).filter(Boolean)) {
        classes.add(token);
      }
    },
    classList: {
      add(...tokens) { tokens.forEach((t) => classes.add(t)); },
      remove(...tokens) { tokens.forEach((t) => classes.delete(t)); },
      contains(t) { return classes.has(t); },
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    appendChild(node) { this.children.push(node); return node; },
    replaceChildren(...nodes) { this.children = [...nodes]; },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    click() {
      for (const fn of listeners.get('click') || []) {
        fn({ target: el, preventDefault() {} });
      }
    },
    focus() { this.focused = true; },
    scrollIntoView() { this.scrolledIntoView = true; },
  };
  return el;
}

function createCudaMigrationRendererHarness(overrides = {}) {
  const ids = [
    'cuda-migration-card',
    'cuda-migration-title',
    'cuda-migration-summary',
    'cuda-migration-badge',
    'cuda-migration-blockers',
    'cuda-migration-consent',
    'cuda-migration-remove-section',
    'cuda-migration-remove-list',
    'cuda-migration-download-section',
    'cuda-migration-download-list',
    'cuda-migration-download-total',
    'cuda-migration-progress',
    'cuda-migration-progress-track',
    'cuda-migration-progress-bar',
    'cuda-migration-progress-text',
    'cuda-migration-steps',
    'cuda-migration-feedback',
    'cuda-migration-actions',
    'cuda-migration-start-btn',
    'cuda-migration-cancel-btn',
    'cuda-migration-gpu-link-btn',
    'cuda-migration-dismiss-btn',
    'cuda-migration-confirm-btn',
    'cuda-migration-consent-cancel-btn',
    'gpu-settings',
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, makeFakeElement('div', id)]));
  const ipcCalls = [];
  const downloadsHelpers = require('../../src/renderer/downloads-indicator-helpers');
  let downloadsState = downloadsHelpers.createDownloadsIndicatorState();
  let customCancelHandler = null;

  const electronAPI = {
    getPlatform: async () => overrides.platform || 'linux',
    getTranscriptionEngineStatus: async (opts) => {
      ipcCalls.push(['getTranscriptionEngineStatus', opts]);
      return overrides.parakeetCudaQueryResult || { engine: 'parakeet', device: 'cuda', status: 'not-installed' };
    },
    unloadHistoryQaModel: async () => {
      ipcCalls.push(['unloadHistoryQaModel']);
      if (overrides.onUnload) return overrides.onUnload();
      return { ok: true };
    },
    uninstallGPU: async () => {
      ipcCalls.push(['uninstallGPU']);
      if (overrides.onUninstall) return overrides.onUninstall();
      return { ok: true };
    },
    setupTranscriptionEngine: async (opts) => {
      ipcCalls.push(['setupTranscriptionEngine', opts]);
      if (overrides.onRepairParakeet) return overrides.onRepairParakeet(opts);
      return { ok: true, status: 'ready' };
    },
    setupSummaryModel: async (opts) => {
      ipcCalls.push(['setupSummaryModel', opts]);
      if (overrides.onRepairSummary) return overrides.onRepairSummary(opts);
      return { ok: true, status: 'ready' };
    },
  };

  const avanevisDownloadsIndicator = {
    upsertEntry(entry, opts = {}) {
      if (typeof opts.onCancel === 'function') customCancelHandler = opts.onCancel;
      downloadsState = downloadsHelpers.upsertCustomDownloadEntry(downloadsState, entry);
    },
    removeEntry(id) {
      downloadsState = downloadsHelpers.removeCustomDownloadEntry(downloadsState, id);
    },
  };

  const context = {
    console: { error() {}, warn() {}, log() {} },
    document: {
      getElementById: (id) => elements[id] || null,
      createElement: (tag) => makeFakeElement(tag),
    },
    window: {
      electronAPI,
      avanevisDownloadsIndicator,
    },
    ...migrationHelpers,
    formatBytes: (n) => `${Math.round(n / (1024 * 1024))} MB`,
    getPreferredScrollBehavior: () => 'auto',
    homePromptContext: { platform: overrides.platform || 'linux' },
    cachedDistributionMode: overrides.distributionMode || { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    lastCudaCheckInfo: overrides.cudaInfo || null,
    lastGpuCheckInfo: overrides.gpuInfo || null,
    lastStoreSystemCudaStatus: overrides.systemCuda || null,
    aiAddonStatusSnapshot: overrides.aiStatus || null,
    parakeetEngineStatus: overrides.parakeetEngineStatus || null,
    parakeetCudaMigrationStatus: overrides.parakeetCudaStatus || null,
    cudaMigrationListenersBound: false,
    cudaMigrationUiState: {
      runnerState: migrationHelpers.createCudaMigrationRunnerState(),
      consentOpen: false,
      activePlan: null,
      lastProgress: null,
      lastOutcome: null,
      ranParakeetStep: false,
      ranSummaryStep: false,
    },
    chatState: { modelState: overrides.loadedModelState || { status: 'unloaded' } },
    clearDownloadsIndicatorEntry(id) {
      downloadsState = downloadsHelpers.clearDownloadEntry(downloadsState, id);
    },
    checkGPUStatus: async () => {
      if (overrides.afterCheckGPU) overrides.afterCheckGPU(context);
    },
    refreshTranscriptionEngineStatus: async () => {
      if (overrides.afterRefreshParakeet) overrides.afterRefreshParakeet(context);
    },
    refreshAiAddonSettings: async () => {
      if (overrides.afterRefreshAi) overrides.afterRefreshAi(context);
    },
    refreshChatEligibility: async () => {},
  };

  vm.createContext(context);
  const fns = [
    'async function refreshParakeetCudaMigrationStatus()',
    'function getCudaMigrationDetectionAndPlan()',
    'function formatCudaMigrationStepStatusLabel(step)',
    'function renderCudaMigrationList(listEl, items)',
    'function renderCudaMigrationStepsList(listEl, steps)',
    'function renderCudaMigrationCard()',
    'function requestCudaMigrationCancel()',
    'async function startCudaMigration()',
    'function setupCudaMigrationListeners()',
  ];
  vm.runInContext(fns.map((sig) => extractBalancedFunction(appSource, sig)).join('\n'), context);

  return {
    context,
    elements,
    ipcCalls,
    getDownloadsView: () => downloadsHelpers.buildDownloadsIndicatorView(downloadsState),
    getCustomCancelHandler: () => customCancelHandler,
  };
}

test('renderer behavioral: passive CUDA check never overwrites CPU parakeetEngineStatus', async () => {
  const cpuStatus = { engine: 'parakeet', adapterId: 'parakeet-onnx-linux-cpu-v1', device: 'cpu', status: 'ready' };
  const cudaOutdated = makeLegacyParakeetCuda();
  const harness = createCudaMigrationRendererHarness({
    platform: 'linux',
    parakeetEngineStatus: cpuStatus,
    parakeetCudaQueryResult: cudaOutdated,
  });

  await harness.context.refreshParakeetCudaMigrationStatus();
  assert.deepEqual(harness.context.parakeetEngineStatus, cpuStatus);
  assert.deepEqual(harness.context.parakeetCudaMigrationStatus, cudaOutdated);
  assert.equal(harness.ipcCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(harness.ipcCalls[0])), [
    'getTranscriptionEngineStatus',
    { engine: 'parakeet', device: 'cuda', includeStorage: false },
  ]);
});

test('renderer behavioral: explicit consent is required before any IPC executes, then Task D returns to 0 on completion', async () => {
  const harness = createCudaMigrationRendererHarness({
    platform: 'linux',
    cudaInfo: { managedRuntimePresent: true, storageBytes: 2 * 1024 * 1024 * 1024 },
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ modelId: 'm1', modelName: 'Model One' }),
          makeLegacySummaryModel({ modelId: 'm2', modelName: 'Model Two' }),
        ],
      },
    },
    parakeetCudaStatus: makeLegacyParakeetCuda(),
    afterCheckGPU: (ctx) => { ctx.lastCudaCheckInfo = { managedRuntimePresent: false }; },
    afterRefreshAi: (ctx) => { ctx.aiAddonStatusSnapshot = { summaryLibrary: { models: [] } }; },
    parakeetCudaQueryResult: { engine: 'parakeet', device: 'cuda', status: 'ready', runtimeOutdated: false },
  });

  harness.context.setupCudaMigrationListeners();
  harness.context.renderCudaMigrationCard();

  assert.equal(harness.elements['cuda-migration-card'].hidden, false);
  assert.equal(harness.elements['cuda-migration-consent'].hidden, true);
  assert.equal(harness.elements['cuda-migration-start-btn'].hidden, false);

  // Clicking "Upgrade to CUDA 13" opens consent ONLY — zero IPC calls!
  harness.elements['cuda-migration-start-btn'].click();
  assert.equal(harness.elements['cuda-migration-consent'].hidden, false);
  assert.equal(harness.elements['cuda-migration-start-btn'].hidden, true);
  assert.equal(harness.ipcCalls.length, 0);

  // Cancelling consent closes review with zero IPC calls
  harness.elements['cuda-migration-consent-cancel-btn'].click();
  assert.equal(harness.elements['cuda-migration-consent'].hidden, true);
  assert.equal(harness.elements['cuda-migration-start-btn'].hidden, false);
  assert.equal(harness.ipcCalls.length, 0);

  // Re-open consent and confirm
  harness.elements['cuda-migration-start-btn'].click();
  await harness.context.startCudaMigration();

  assert.deepEqual(JSON.parse(JSON.stringify(harness.ipcCalls.slice(0, 5))), [
    ['unloadHistoryQaModel'],
    ['uninstallGPU'],
    ['setupTranscriptionEngine', { engine: 'parakeet', adapterId: 'parakeet-onnx-linux-cuda-v1', device: 'cuda', operation: 'repair' }],
    ['setupSummaryModel', { modelId: 'm1', runtimeOnlyRepair: true, unloadLoadedModel: true }],
    ['setupSummaryModel', { modelId: 'm2', runtimeOnlyRepair: true, unloadLoadedModel: true }],
  ]);

  // Task D downloads indicator has zero stale entries left
  const view = harness.getDownloadsView();
  assert.equal(view.visible, false);
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 0);
  assert.equal(view.totalCount, 0);
});

test('renderer behavioral: partial failure leaves clear step error and clears Task D counts to 0', async () => {
  const harness = createCudaMigrationRendererHarness({
    platform: 'win32',
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ modelId: 'm1', modelName: 'Model One' }),
          makeLegacySummaryModel({ modelId: 'm2', modelName: 'Model Two' }),
        ],
      },
    },
    onRepairSummary: async (opts) => {
      if (opts.modelId === 'm1') {
        throw new Error('Disk full while extracting CUDA 13 runtime.');
      }
      return { ok: true };
    },
  });

  harness.context.setupCudaMigrationListeners();
  harness.context.renderCudaMigrationCard();
  await harness.context.startCudaMigration();

  // Only unload + m1 invoked; m2 skipped!
  assert.deepEqual(JSON.parse(JSON.stringify(harness.ipcCalls.slice(0, 2))), [
    ['unloadHistoryQaModel'],
    ['setupSummaryModel', { modelId: 'm1', runtimeOnlyRepair: true, unloadLoadedModel: true }],
  ]);
  assert.equal(harness.elements['cuda-migration-card'].hidden, false);
  assert.match(harness.elements['cuda-migration-feedback'].textContent, /Model One/);
  assert.match(harness.elements['cuda-migration-feedback'].textContent, /Disk full/);
  assert.match(harness.elements['cuda-migration-feedback'].textContent, /Repair and Uninstall/i);

  const view = harness.getDownloadsView();
  assert.equal(view.totalCount, 0);
  assert.equal(view.activeCount, 0);
});

test('renderer behavioral: Windows Store shows guidance-only card with GPU Acceleration scroll link and no upgrade button', () => {
  const harness = createCudaMigrationRendererHarness({
    platform: 'win32',
    distributionMode: { isStoreBuild: true, storeChannel: 'microsoft-store', allowsRuntimeCodeDownload: false },
    systemCuda: {
      cuda12: { version: '12.8' },
      cuda13: null,
      backends: { parakeetGpu: { status: 'incompatible_cuda_major' } },
    },
  });

  harness.context.setupCudaMigrationListeners();
  harness.context.renderCudaMigrationCard();

  assert.equal(harness.elements['cuda-migration-card'].hidden, false);
  assert.equal(harness.elements['cuda-migration-start-btn'].hidden, true);
  assert.equal(harness.elements['cuda-migration-consent'].hidden, true);
  assert.equal(harness.elements['cuda-migration-gpu-link-btn'].hidden, false);
  assert.match(harness.elements['cuda-migration-summary'].textContent, /CUDA 13/);

  harness.elements['cuda-migration-gpu-link-btn'].click();
  assert.equal(harness.elements['gpu-settings'].scrolledIntoView, true);
  assert.equal(harness.ipcCalls.length, 0);
});

