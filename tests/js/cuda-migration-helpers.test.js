'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hideLinks } = require('./fake-element-links');
const path = require('node:path');
const vm = require('node:vm');

const { ROOT, readUtf8 } = require('./source-scan-helpers');
const { readAppSource, readStyles } = require('./renderer-source-helpers');
const { loadRendererPage } = require('./renderer-page-helpers');
const { facts, factsOf, part, runtimePart, source } = require('./download-facts-fixtures');
const migrationHelpers = require('../../src/renderer/cuda-migration-helpers');
const engineHelpers = require('../../src/renderer/transcription-engine-helpers');
const {
  CUDA_MIGRATION_DOWNLOAD_ID,
  CUDA_MIGRATION_STEP_KINDS,
  detectCudaMigrationState,
  buildCudaMigrationPlan,
  getCudaMigrationPlanSignature,
  getCudaMigrationActivityBlocker,
  buildCudaMigrationCardView,
  createCudaMigrationRunnerState,
  runCudaMigrationPlan,
  buildCudaMigrationDownloadsEntry,
} = migrationHelpers;

// What main's handlers really return: setup-transcription-engine resolves with the engine status, and
// setup-summary-model with the whole add-on status, whether or not the setup worked.
function makeReadyParakeetResult({ adapterId, device } = {}) {
  return { ok: true, engine: 'parakeet', status: 'ready', adapterId, device, operationId: 'op-1' };
}

function makeAddonStatus(modelId, overrides = {}, setupOutcome = { state: 'ready', modelId, message: '' }) {
  return {
    features: { summary: { modelId: 'the-default-model', status: 'ready', setupComplete: true } },
    summaryLibrary: {
      defaultModelId: 'the-default-model',
      models: [
        { modelId: 'the-default-model', installed: true, setupComplete: true, status: 'ready', runtimeOutdated: false },
        { modelId, installed: true, setupComplete: true, status: 'ready', error: null, runtimeOutdated: false, ...overrides },
      ],
    },
    setupOutcome,
  };
}

const indexHtml = readUtf8(path.join(ROOT, 'src/renderer/index.html')).replace(/\r\n/g, '\n');
const stylesCss = readStyles();
const appSource = readAppSource();

// What main says a Repair would download: the runtime alone for a model whose files are kept, and for
// Parakeet the most it can be, since files that still match are kept.
const runtimeFacts = (bytes) => facts({ totalBytes: bytes, parts: [runtimePart({ bytes })] });
const repairFacts = (bytes) => factsOf(bytes, { upperBound: true });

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
    runtimeDownloadBytes: 620_000_000,
    downloadFacts: runtimeFacts(620_000_000),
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
    legacyCudaMajor: 12,
    downloadFacts: repairFacts(950_000_000),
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
  const sharedRuntimeBytes = 600_000_000;
  const parakeetBytes = 900_000_000;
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
            downloadFacts: runtimeFacts(sharedRuntimeBytes),
          }),
          makeLegacySummaryModel({
            modelId: 'bonsai2-9b-q2',
            modelName: 'Bonsai 2 9B',
            downloadFacts: runtimeFacts(sharedRuntimeBytes),
          }),
        ],
      },
    },
    parakeetCudaStatus: makeLegacyParakeetCuda({
      adapterId: 'parakeet-onnx-win-cuda-v1',
      downloadFacts: repairFacts(parakeetBytes),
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
      CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA,
      CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL,
      CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12,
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
// Plan accuracy: sizes, dedupe, refusals, signatures
// ============================================================================

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;
const DIRECT = { isStoreBuild: false, allowsRuntimeCodeDownload: true };

function makeDirectInput(overrides = {}) {
  return {
    platform: 'linux',
    distributionMode: DIRECT,
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ modelId: 'm1', modelName: 'Model One' }),
          makeLegacySummaryModel({ modelId: 'm2', modelName: 'Model Two' }),
        ],
      },
    },
    parakeetCudaStatus: makeLegacyParakeetCuda(),
    ...overrides,
  };
}

test('download rows are deduplicated and totalled, and name what Parakeet Repair really fetches', () => {
  const plan = buildCudaMigrationPlan(makeDirectInput(), { formatBytes: (n) => `${n / MB} MB` });
  assert.deepEqual(plan.downloads.map((item) => [item.id, item.sizeLabel]), [
    ['parakeet-cuda-runtime', 'up to 950 MB (950,000,000 bytes)'],
    ['summary-cuda13-runtime', '620 MB (620,000,000 bytes)'],
  ]);
  assert.deepEqual(plan.downloads.map((item) => item.facts), [repairFacts(950_000_000), runtimeFacts(620_000_000)]);
  assert.match(plan.downloads[0].label, /model and CUDA 13 runtime/);
  assert.match(plan.downloads[1].label, /shared by Model One, Model Two/);
  assert.equal(plan.totalDownloadBytes, 1_570_000_000);
  assert.equal(plan.totalDownloadLabel, 'up to 1.57 GB (1,570,000,000 bytes)');
  assert.deepEqual(plan.removals.map((item) => item.id), [
    'linux-managed-cuda12', 'parakeet-cuda12-runtime', 'summary-cuda12-runtime',
  ]);
});

test('Parakeet download facts fall back to the adapter list that a repair-required status carries', () => {
  const plan = buildCudaMigrationPlan(makeDirectInput({
    aiStatus: { summaryLibrary: { models: [] } },
    parakeetCudaStatus: makeLegacyParakeetCuda({
      downloadFacts: undefined,
      availableAdapters: [
        { adapterId: 'parakeet-onnx-linux-cpu-v1', device: 'cpu', downloadFacts: factsOf(1) },
        { adapterId: 'parakeet-onnx-linux-cuda-v1', device: 'cuda', downloadFacts: repairFacts(3 * GB) },
      ],
    }),
  }));
  assert.equal(plan.totalDownloadBytes, 3 * GB);
  assert.equal(plan.hasUnknownDownloadSize, false);
});

test('Parakeet storage covers models too, so it is never shown as the size of the removed runtime', () => {
  const plan = buildCudaMigrationPlan(makeDirectInput({ parakeetCudaStatus: makeLegacyParakeetCuda({ storageBytes: 5 * GB }) }));
  assert.equal(plan.removals.find((item) => item.id === 'parakeet-cuda12-runtime').bytes, null);
  assert.equal(plan.totalRemovalBytes, 0);
  assert.equal(plan.totalRemovalLabel, 'unknown');
});

test('the preview states the free disk space the upgrade needs before it can start', () => {
  const withSpace = (parakeetBytes) => makeDirectInput({
    aiStatus: { summaryLibrary: { models: [makeLegacySummaryModel({ storageFit: { ok: true, requiredBytes: 1200 * MB } })] } },
    parakeetCudaStatus: makeLegacyParakeetCuda({ requiredFreeBytes: parakeetBytes }),
  });
  const format = { formatBytes: (n) => `${n / MB} MB` };
  const input = withSpace(2000 * MB);
  const plan = buildCudaMigrationPlan(input, format);
  const view = buildCudaMigrationCardView({ detection: detectCudaMigrationState(input), plan });
  assert.equal(view.preview.downloadTotal, 'Total download: up to 1.57 GB (1,570,000,000 bytes). Requires about 3.36 GB free disk space.');
  assert.notEqual(getCudaMigrationPlanSignature(plan), getCudaMigrationPlanSignature(buildCudaMigrationPlan(withSpace(2100 * MB), format)));
  // Unknown needs are left out rather than shown as zero.
  assert.equal(buildCudaMigrationPlan(makeDirectInput(), format).requiredFreeLabel, '');
});

test('a download whose size main does not know has none, and the total is then no partial sum', () => {
  const summaryWith = (downloadFacts) => ({ summaryLibrary: { models: [makeLegacySummaryModel({ downloadFacts })] } });
  // A byte count beside missing facts is not a second source for the size.
  for (const unknown of [null, undefined, runtimeFacts(null)]) {
    const partly = buildCudaMigrationPlan(makeDirectInput({ aiStatus: summaryWith(unknown) }));
    assert.equal(partly.downloads[1].sizeLabel, 'Size unknown');
    assert.equal(partly.downloads[1].bytes, null);
    assert.equal(partly.hasUnknownDownloadSize, true);
    assert.equal(partly.totalDownloadLabel, 'unknown');
  }
  const none = buildCudaMigrationPlan(makeDirectInput({ aiStatus: summaryWith(null), parakeetCudaStatus: null }));
  assert.equal(none.totalDownloadLabel, 'unknown');
  assert.deepEqual(none.downloads.map((item) => [item.sizeLabel, item.facts]), [['Size unknown', null]]);
});

test('the card shows each download with its facts, in place of a second size beside the label', () => {
  const plan = buildCudaMigrationPlan(makeDirectInput());
  const { page, document } = loadRendererPage({ electronAPI: {} });
  const list = document.createElement('ul');
  page.renderCudaMigrationList(list, plan.downloads);
  const texts = (selector) => list.querySelectorAll(selector).map((node) => node.textContent);
  assert.deepEqual(texts('.download-facts-total'), [
    'Download up to 950 MB (950,000,000 bytes)', 'Download 620 MB (620,000,000 bytes)',
  ]);
  assert.deepEqual(texts('.download-facts-source'), ['huggingface.co · Apache 2.0', 'github.com · MIT']);
  assert.equal(list.querySelectorAll('.cuda-migration-list-size').length, 0);
  assert.equal(list.querySelectorAll('details').length, 2);
  // Without facts the row says that the size is unknown and has no block.
  page.renderCudaMigrationList(list, [{ id: 'x', label: 'Runtime', sizeLabel: 'Size unknown', facts: null }]);
  assert.deepEqual(texts('.cuda-migration-list-size'), ['Size unknown']);
  assert.equal(list.querySelectorAll('.download-facts').length, 0);
  assert.match(stylesCss, /\.cuda-migration-list \.download-facts\s*\{[^}]*flex-basis:\s*100%/);
});

test('models that Repair always refuses are blockers, and keep the Linux CUDA 12 runtime they still use', () => {
  const detection = detectCudaMigrationState(makeDirectInput({
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ modelId: 'm1', modelName: 'Retired', retired: true, replacedByModelName: 'New Model', modelWeightsValid: false }),
          makeLegacySummaryModel({ modelId: 'm2', modelName: 'Damaged', modelWeightsValid: false }),
          makeLegacySummaryModel({ modelId: 'm3', modelName: 'Fine' }),
        ],
      },
    },
  }));
  assert.deepEqual(detection.blockedItems.map((item) => item.label), ['Retired', 'Damaged']);
  assert.match(detection.blockedItems[0].reason, /replaced by New Model/);
  assert.match(detection.blockedItems[0].reason, /Remove it below and download New Model instead/);
  assert.match(detection.blockedItems[1].reason, /missing or damaged/);
  assert.equal(detection.keepsLinuxRuntimeForBlockedModels, true);
  const plan = buildCudaMigrationPlan(detection);
  assert.deepEqual(plan.steps.map((step) => step.id), ['unload-model', 'repair-parakeet-cuda', 'repair-summary-m3']);
  assert.ok(!plan.removals.some((item) => item.id === 'linux-managed-cuda12'));
  // The blockers box says why the shared runtime stays, so the notes do not repeat it.
  const view = buildCudaMigrationCardView({ detection, plan });
  assert.match(view.blockerNote, /shared CUDA 12 runtime stays installed/);
  assert.doesNotMatch(view.preview.notes.join(' '), /stays installed/);
});

test('a retired model with valid weights gets the runtime-only Repair step, like its library row', () => {
  const detection = detectCudaMigrationState(makeDirectInput({
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ modelId: 'retired-ok', modelName: 'Retired OK', retired: true, replacedByModelName: 'New Model' }),
          makeLegacySummaryModel({ modelId: 'retired-unknown', modelName: 'Retired Unknown', retired: true, replacedByModelName: 'New Model', modelWeightsValid: undefined }),
        ],
      },
    },
  }));
  assert.deepEqual(detection.blockedItems.map((item) => item.label), ['Retired Unknown']);
  assert.match(detection.blockedItems[0].reason, /cannot be downloaded again/);
  const plan = buildCudaMigrationPlan(detection);
  assert.ok(plan.steps.some((step) => step.id === 'repair-summary-retired-ok'));
  assert.ok(!plan.steps.some((step) => step.id === 'repair-summary-retired-unknown'));
});

test('a partly blocked plan names what this run upgrades, and completion claims only that', () => {
  const makeDetection = (overrides = {}) => detectCudaMigrationState(makeDirectInput({
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ modelId: 'm1', modelName: 'Damaged', modelWeightsValid: false }),
          makeLegacySummaryModel({ modelId: 'm2', modelName: 'Fine' }),
        ],
      },
    },
    ...overrides,
  }));
  const detection = makeDetection();
  const plan = buildCudaMigrationPlan(detection);
  const partial = buildCudaMigrationCardView({ detection, plan });
  assert.equal(partial.blockersTitle, 'Some components cannot be upgraded yet');
  assert.equal(partial.blockersTone, '');
  assert.equal(partial.preview.intro, 'This run upgrades only: Parakeet v3 (GPU), Fine.');
  assert.equal(partial.start.disabled, false);

  const blocked = detectCudaMigrationState(makeDirectInput({
    parakeetCudaStatus: null,
    aiStatus: { summaryLibrary: { models: [makeLegacySummaryModel({ modelName: 'Damaged', modelWeightsValid: false })] } },
  }));
  const blockedView = buildCudaMigrationCardView({ detection: blocked, plan: buildCudaMigrationPlan(blocked) });
  assert.equal(blockedView.blockersTitle, 'Cannot upgrade to CUDA 13 yet');
  assert.equal(blockedView.blockersTone, 'is-error');
  assert.equal(blockedView.start, null);

  const everything = detectCudaMigrationState(makeDirectInput());
  assert.equal(buildCudaMigrationCardView({ detection: everything, plan: buildCudaMigrationPlan(everything) }).preview.intro, '');

  const completed = plan.steps.map((step) => ({ ...step, status: 'completed' }));
  const outcome = { status: 'completed', steps: completed, completedSteps: completed };
  const left = buildCudaMigrationCardView({ detection: blocked, plan: buildCudaMigrationPlan(blocked), outcome });
  assert.match(left.feedback.text, /complete for Parakeet v3 \(GPU\), Fine\. The components listed below still use CUDA 12\./);
  const hidden = { ...detection, visible: false, mode: 'none' };
  const finished = buildCudaMigrationCardView({ detection: hidden, plan: buildCudaMigrationPlan(hidden), outcome });
  assert.equal(finished.summary, 'Upgraded: Parakeet v3 (GPU), Fine. AvaNevis no longer uses its CUDA 12 runtimes.');
  assert.doesNotMatch(finished.summary + finished.feedback.text, /all|every/i);
});

test('the GPU check blocks Parakeet before any step runs, while an unknown GPU check does not', () => {
  const blockers = (platform, gpuInfo) => detectCudaMigrationState(makeDirectInput({
    platform, gpuInfo, cudaInfo: null, aiStatus: { summaryLibrary: { models: [] } },
  })).blockedItems.map((item) => item.reason).join(' ');

  assert.match(blockers('linux', { hasGPU: true, driverVersion: '575.64.03', computeCapability: '8.9' }), /575\.64\.03 is too old.*580\.65\.06/);
  assert.match(blockers('linux', { hasGPU: true, driverVersion: '590.10', computeCapability: '6.1' }), /Turing/);
  assert.match(blockers('win32', { hasGPU: false }), /No NVIDIA GPU/);
  assert.match(blockers('win32', {
    hasGPU: true, systemCuda: { backends: { parakeetGpu: { status: 'driver_too_old', guidance: 'Update your NVIDIA driver to 580.00 or newer.' } } },
  }), /580\.00/);
  assert.equal(blockers('linux', { hasGPU: true, driverVersion: '580.65.06', computeCapability: '7.5' }), '');
  assert.equal(blockers('linux', null), '');
});

test('plan signature changes with steps, sizes or models and is empty without a runnable plan', () => {
  const sign = (overrides) => getCudaMigrationPlanSignature(buildCudaMigrationPlan(makeDirectInput(overrides)));
  const base = sign();
  assert.ok(base);
  assert.equal(sign(), base);
  assert.notEqual(sign({ cudaInfo: { managedRuntimePresent: false } }), base);
  assert.notEqual(sign({ parakeetCudaStatus: makeLegacyParakeetCuda({ downloadFacts: repairFacts(951_000_000) }) }), base);
  // The same size from somewhere else is a different download, so it has to be read again.
  const moved = repairFacts(950_000_000);
  moved.parts[0].sources = [source({ host: 'example.org' })];
  assert.notEqual(sign({ parakeetCudaStatus: makeLegacyParakeetCuda({ downloadFacts: moved }) }), base);
  assert.notEqual(sign({ aiStatus: { summaryLibrary: { models: [makeLegacySummaryModel({ modelId: 'm1', modelName: 'Model One' })] } } }), base);
  assert.equal(sign({ distributionMode: { isStoreBuild: true, allowsRuntimeCodeDownload: false } }), '');
});

test('plan notes say that the Linux CUDA 12 runtime goes last, or what it means when it is already gone', () => {
  const notes = (overrides) => buildCudaMigrationPlan(makeDirectInput(overrides)).notes.join(' ');
  assert.match(notes(), /only after its CUDA 13 replacement passes.*shared CUDA 12 runtime is removed last.*keep working on CUDA 12/);
  assert.match(notes({ cudaInfo: { managedRuntimePresent: false } }), /only after its CUDA 13 replacement passes.*already gone/);
  assert.doesNotMatch(notes({ platform: 'win32' }), /shared CUDA 12 runtime/);
});

test('a direct plan waits until every installed item has been read; Store guidance does not', () => {
  assert.equal(detectCudaMigrationState(makeDirectInput({ installedStatusReady: false })).visible, false);
  assert.equal(detectCudaMigrationState(makeDirectInput({
    installedStatusReady: false, distributionMode: { isStoreBuild: true, allowsRuntimeCodeDownload: false },
  })).mode, 'store-guidance');
});

test('activity blockers name the work that has to finish first', () => {
  assert.equal(getCudaMigrationActivityBlocker({ recordingState: 'idle', modelStatus: 'loaded' }), null);
  for (const recordingState of ['countdown', 'starting', 'recording', 'stopping', 'cancelling']) {
    assert.equal(getCudaMigrationActivityBlocker({ recordingState }).code, 'recording');
  }
  assert.equal(getCudaMigrationActivityBlocker({ transcriptionBusy: true }).code, 'transcription');
  assert.equal(getCudaMigrationActivityBlocker({ summaryGenerating: true }).code, 'summary');
  assert.equal(getCudaMigrationActivityBlocker({ chatAnswering: true }).code, 'chat');
  assert.equal(getCudaMigrationActivityBlocker({ setupActive: true }).code, 'setup');
  assert.equal(getCudaMigrationActivityBlocker({ modelStatus: 'loading' }).code, 'model');
});

test('card view never combines the preview with a running, settling, complete or Store state', () => {
  const detection = detectCudaMigrationState(makeDirectInput());
  const plan = buildCudaMigrationPlan(detection);
  const hidden = { ...detection, visible: false, mode: 'none' };
  const noPlan = buildCudaMigrationPlan(hidden);
  const steps = plan.steps.map((step) => ({ ...step, status: 'completed' }));
  const done = { status: 'completed', steps, completedSteps: steps };
  const failed = {
    status: 'failed', steps, completedSteps: steps.slice(0, 2), failedStep: { kind: 'repair-summary-model', label: 'Step three', modelName: 'Model One' }, errorMessage: 'Not enough free disk space for the summary model.',
  };
  const summarize = (input) => {
    const view = buildCudaMigrationCardView(input);
    return [view.state, Boolean(view.preview), Boolean(view.progress), view.start && view.start.label, Boolean(view.cancel), view.showDismiss];
  };

  assert.deepEqual(summarize({ detection, plan }), ['ready', true, false, 'Upgrade to CUDA 13', false, false]);
  assert.deepEqual(summarize({ detection, plan, busy: true, running: true, outcome: failed }), ['running', false, true, null, true, false]);
  assert.deepEqual(summarize({ detection, plan, busy: true, outcome: done }), ['settling', false, true, null, false, false]);
  assert.deepEqual(summarize({ detection: hidden, plan: noPlan, outcome: done }), ['complete', false, true, null, false, true]);
  assert.deepEqual(summarize({ detection, plan, outcome: failed }), ['failed', true, false, 'Retry upgrade to CUDA 13', false, false]);
  assert.deepEqual(summarize({ detection: hidden, plan: noPlan, outcome: failed }), ['nothing-left', false, false, null, false, true]);
  assert.deepEqual(summarize({ detection: hidden, plan: noPlan }), ['hidden', false, false, null, false, false]);

  const failedView = buildCudaMigrationCardView({ detection, plan, outcome: failed });
  assert.match(failedView.feedback.text, /Step three"\. Model One was not repaired\. There is not enough free space on this computer\. Free some space, then try again\. 2 of 5 steps finished\. .*keep working on CUDA 12\. You can retry/);
  assert.equal(failedView.feedback.details, 'Not enough free disk space for the summary model.');
  assert.match(failedView.preview.intro, /only the remaining steps/);

  const waiting = buildCudaMigrationCardView({ detection, plan, activityBlocker: { code: 'recording', message: 'Wait for it.' } });
  assert.equal(waiting.start.disabled, true);
  assert.equal(waiting.waitMessage, 'Wait for it.');
  assert.ok(waiting.preview);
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
    'start:parakeet:parakeet-onnx-linux-cuda-v1', 'end:parakeet:parakeet-onnx-linux-cuda-v1',
    'start:summary:model-a', 'end:summary:model-a',
    'start:summary:model-b', 'end:summary:model-b',
    'start:remove-cuda12', 'end:remove-cuda12',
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
      repairParakeetCuda: async () => {
        calls.push('parakeet-start');
        // User clicks Cancel while step 2 is in flight
        runnerState.cancelRequested = true;
        await new Promise((resolve) => setTimeout(resolve, 5));
        calls.push('parakeet-end');
        return { ok: true };
      },
      removeLegacyCudaRuntime: async () => {
        calls.push('remove');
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
  assert.deepEqual(calls, ['unload', 'parakeet-start', 'parakeet-end']);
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

test('failure on legacy CUDA 12 removal keeps every upgrade that already finished', async () => {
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
  assert.deepEqual(calls, ['unload', 'parakeet', 'summary', 'remove']);
  assert.equal(result.failedStep.kind, CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12);
  assert.match(result.errorMessage, /GPU_RUNTIME_COMPUTE_BUSY/);
  assert.equal(result.completedSteps.length, 3);
  assert.equal(result.skippedSteps.length, 0);
});

test('a failed or cancelled upgrade never removes the shared CUDA 12 runtime that other models still run on', async () => {
  const detection = detectCudaMigrationState(makeDirectInput());
  const plan = buildCudaMigrationPlan(detection);
  const repairs = plan.steps.filter((step) => step.kind.startsWith('repair-'));
  assert.equal(repairs.length, 3);
  for (const stopAt of repairs) {
    for (const stop of [
      () => { throw new Error('No space left on device.'); },
      () => ({ ok: false, cancelled: true, message: 'Setup was cancelled.' }),
    ]) {
      let removed = false;
      const run = async (step) => (step.id === stopAt.id ? stop() : { ok: true });
      const result = await runCudaMigrationPlan(plan, {
        unloadModel: run,
        repairParakeetCuda: run,
        repairSummaryModel: run,
        removeLegacyCudaRuntime: async () => { removed = true; return { ok: true }; },
      }, { state: createCudaMigrationRunnerState() });
      assert.equal(result.ok, false);
      assert.equal(removed, false, `${stopAt.id} stopped the upgrade, so the tree must stay`);

      const { feedback } = buildCudaMigrationCardView({ detection, plan, outcome: result });
      assert.match(feedback.text, /not upgraded keep working on CUDA 12/);
    }
  }

  // With the tree already gone before the run, that promise would be false.
  const gone = detectCudaMigrationState(makeDirectInput({ cudaInfo: { managedRuntimePresent: false } }));
  const { feedback } = buildCudaMigrationCardView({
    detection: gone, plan: buildCudaMigrationPlan(gone), outcome: { status: 'cancelled', steps: [], completedSteps: [] },
  });
  assert.doesNotMatch(feedback.text, /keep working/);
});

test('runner shows no Electron IPC wrapper and reads a cancellation from the message when the code is lost', async () => {
  const plan = buildCudaMigrationPlan(detectCudaMigrationState(makeDirectInput({ platform: 'win32' })));
  const runWith = (message) => runCudaMigrationPlan(plan, {
    unloadModel: async () => ({ ok: true }),
    repairParakeetCuda: async () => ({ ok: true }),
    repairSummaryModel: async () => { throw new Error(message); },
  }, { state: createCudaMigrationRunnerState() });

  const cancelled = await runWith("Error invoking remote method 'setup-summary-model': AbortError: Summaries & Chat setup was cancelled.");
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.errorMessage, null);

  const failed = await runWith("Error invoking remote method 'setup-summary-model': Error: Not enough free disk space.");
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorMessage, 'Not enough free disk space.');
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
  assert.equal(activeEntry.label, 'CUDA 13 upgrade');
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
  const cardHtml = indexHtml.slice(cardPos, addonListPos);
  // One button starts the upgrade and is described by the always-visible preview.
  assert.match(cardHtml, /id="cuda-migration-start-btn"[^>]*aria-describedby="[^"]*\bcuda-migration-preview\b/);
  // A single live region, outside every area that gets hidden, so that news is read from any of them and only once.
  assert.doesNotMatch(cardHtml, /aria-live=/);
  const afterAreas = indexHtml.slice(indexHtml.indexOf('id="open-legal-notices-btn"'));
  assert.match(afterAreas, /id="cuda-migration-live" role="status" aria-live="polite"/);
  for (const id of ['remove', 'download', 'notes']) {
    assert.match(cardHtml, new RegExp(`<h5 id="cuda-migration-${id}-title">`));
    assert.match(cardHtml, new RegExp(`<ul [^>]*aria-labelledby="cuda-migration-${id}-title"`));
  }
});

test('styles.css hides hidden upgrade buttons and honors prefers-reduced-motion', () => {
  // .btn sets display, so hidden buttons need an explicit rule to disappear.
  assert.match(stylesCss, /\.cuda-migration-actions \.btn\[hidden\] \{\s*display: none;/);
  assert.match(stylesCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.cuda-migration/);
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
    replaceChildren(...nodes) { this.children = [...nodes]; this.rebuilds = (this.rebuilds || 0) + 1; },
    contains(node) { return node === el || el.id === 'cuda-migration-card' && Boolean(node && node.inCard); },
    inCard: id.startsWith('cuda-migration-') && id !== 'cuda-migration-card',
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    click(detail = 1) {
      if (el.disabled || el.hidden) return;
      if (el.ownerDocument) el.ownerDocument.activeElement = el;
      for (const fn of listeners.get('click') || []) {
        fn({ target: el, detail, preventDefault() {} });
      }
    },
    focus() { if (el.ownerDocument) el.ownerDocument.activeElement = el; },
    scrollIntoView() { this.scrolledIntoView = true; },
  };
  return hideLinks(el);
}

function createCudaMigrationRendererHarness(overrides = {}) {
  const ids = [
    ...[...indexHtml.matchAll(/id="(cuda-migration-[^"]+)"/g)].map((match) => match[1]),
    'gpu-settings',
    'diarization-addon-card',
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, makeFakeElement('div', id)]));
  const fakeDocument = {
    activeElement: null,
    getElementById: (id) => elements[id] || null,
    createElement: (tag) => makeFakeElement(tag),
  };
  for (const element of Object.values(elements)) element.ownerDocument = fakeDocument;
  const clock = { now: 1_000_000 };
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
      return { unloaded: true, modelState: { status: 'unloaded', modelId: null } };
    },
    uninstallGPU: async () => {
      ipcCalls.push(['uninstallGPU']);
      if (overrides.onUninstall) return overrides.onUninstall();
      return { success: true };
    },
    setupTranscriptionEngine: async (opts) => {
      ipcCalls.push(['setupTranscriptionEngine', opts]);
      if (overrides.onRepairParakeet) return overrides.onRepairParakeet(opts);
      return makeReadyParakeetResult(opts);
    },
    setupSummaryModel: async (opts) => {
      ipcCalls.push(['setupSummaryModel', opts]);
      if (overrides.onRepairSummary) return overrides.onRepairSummary(opts, context);
      return makeAddonStatus(opts.modelId);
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
    document: fakeDocument,
    Date: { now: () => clock.now },
    CUDA_MIGRATION_REVIEW_MS: 700,
    recordingState: 'idle',
    transcriptionQueueState: { busyCount: 0 },
    summaryGenerationMeetingId: null,
    parakeetEngineSettingsBusy: false,
    qwenEngineSettingsBusy: false,
    getUntrackedParakeetSetup: () => null,
    parakeetEngineOperation: null,
    downloadsIndicatorState: { entries: {} },
    aiAddonDownloadState: { summary: {}, diarization: {} },
    window: {
      electronAPI,
      avanevisDownloadsIndicator,
    },
    // The Details of a sentence, as text: the real view has its own tests.
    setErrorDetailsAfter: (el, details) => { el.details = details || ''; },
    ...migrationHelpers,
    resolveAiAddonSetupOutcome: require('../../src/renderer/ai-addon-ui-helpers').resolveAiAddonSetupOutcome,
    formatBytes: (n) => `${Math.round(n / (1024 * 1024))} MB`,
    // The block itself has its own test; here a row only has to show that it got one.
    syncDownloadFacts: (row, { key, facts: rowFacts }) => {
      const block = makeFakeElement('div');
      block.textContent = `${key} ${rowFacts.totalBytes}`;
      row.appendChild(block);
    },
    openSettingsAtGpu: () => { elements['gpu-settings'].isOpened = true; },
    getAcceptedParakeetDownload: engineHelpers.getAcceptedParakeetDownload,
    getParakeetReplacementConsentMessage: engineHelpers.getParakeetReplacementConsentMessage,
    confirm: (text) => overrides.confirm(text),
    homePromptContext: { platform: overrides.platform || 'linux' },
    cachedDistributionMode: overrides.distributionMode || { isStoreBuild: false, allowsRuntimeCodeDownload: true },
    lastCudaCheckInfo: overrides.cudaInfo || null,
    lastGpuCheckInfo: overrides.gpuInfo || null,
    lastStoreSystemCudaStatus: overrides.systemCuda || null,
    aiAddonStatusSnapshot: overrides.aiStatus || { summaryLibrary: { models: [] } },
    parakeetEngineStatus: overrides.parakeetEngineStatus || null,
    parakeetCudaMigrationStatus: overrides.parakeetCudaStatus || null,
    cudaMigrationListenersBound: false,
    cudaMigrationUiState: {
      runnerState: migrationHelpers.createCudaMigrationRunnerState(),
      busy: false,
      cardVisible: false,
      parakeetChecked: true,
      activityKey: '',
      shownPlanSignature: '',
      shownPlanChangedAt: 0,
      notice: '',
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
      if (overrides.afterCheckGPU) overrides.afterCheckGPU(context, ipcCalls);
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
    'function getCurrentCudaMigrationActivityBlocker()',
    'function getUntrackedParakeetSetup()',
    'function isParakeetActionBlocked()',
    'function syncParakeetControlsWithCudaMigration()',
    'function getCudaMigrationActivityKey(blocker)',
    'function syncCudaMigrationActivity()',
    'function setCudaMigrationText(element, text)',
    'function renderCudaMigrationList(listEl, items)',
    'function renderCudaMigrationStepsList(listEl, steps)',
    'function renderCudaMigrationCard()',
    'function requestCudaMigrationCancel()',
    'async function startCudaMigration()',
    'function setupCudaMigrationListeners()',
    'async function requestParakeetSetup(options, { shownFacts = null, isCancelled = () => false, onRetry = () => {} } = {})',
  ];
  vm.runInContext(fns.map((sig) => extractBalancedFunction(appSource, sig)).join('\n'), context);

  const part = (name) => elements[`cuda-migration-${name}`];
  const rows = (name) => part(name).children.map((li) => li.children.map((child) => child.textContent));
  return {
    context,
    elements,
    part,
    rows,
    clock,
    document: fakeDocument,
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

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeFullLinuxHarness(overrides = {}) {
  const harness = createCudaMigrationRendererHarness({
    platform: 'linux',
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: {
      summaryLibrary: {
        models: [
          makeLegacySummaryModel({ modelId: 'm1', modelName: 'Model One' }),
          makeLegacySummaryModel({ modelId: 'm2', modelName: 'Model Two' }),
        ],
      },
    },
    parakeetCudaStatus: makeLegacyParakeetCuda(),
    // Like main's check-cuda: the tree is gone only once uninstall-gpu really ran.
    afterCheckGPU: (ctx, calls) => { ctx.lastCudaCheckInfo = { managedRuntimePresent: !calls.some(([name]) => name === 'uninstallGPU') }; },
    afterRefreshAi: (ctx) => { ctx.aiAddonStatusSnapshot = { summaryLibrary: { models: [] } }; },
    parakeetCudaQueryResult: { engine: 'parakeet', device: 'cuda', status: 'ready', runtimeOutdated: false },
    ...overrides,
  });
  harness.context.setupCudaMigrationListeners();
  harness.context.renderCudaMigrationCard();
  return harness;
}

const FULL_RUN = [
  'unloadHistoryQaModel', 'setupTranscriptionEngine', 'setupSummaryModel', 'setupSummaryModel', 'uninstallGPU',
];
const mutatingCalls = (harness) => harness.ipcCalls.map(([name]) => name).filter((name) => name !== 'getTranscriptionEngineStatus');

test('renderer behavioral: the preview is visible before any click and one click runs exactly that plan', async () => {
  const harness = makeFullLinuxHarness();

  assert.equal(harness.part('card').hidden, false);
  assert.equal(harness.part('preview').hidden, false);
  assert.equal(harness.part('start-btn').hidden, false);
  assert.equal(harness.part('start-btn').disabled, false);
  assert.deepEqual(harness.rows('remove-list'), [
    ['Shared CUDA 12 runtime installed by an older AvaNevis version'],
    ['Parakeet v3 (GPU) CUDA 12 runtime'],
    ['Summaries & Chat CUDA 12 runtime'],
  ]);
  assert.equal(harness.part('remove-total').textContent, 'Space to be freed: unknown');
  assert.deepEqual(harness.rows('download-list'), [
    ['Parakeet v3 (GPU) model and CUDA 13 runtime', 'cuda-parakeet-cuda-runtime 950000000'],
    ['Summaries & Chat CUDA 13 runtime, shared by Model One, Model Two', 'cuda-summary-cuda13-runtime 620000000'],
  ]);
  assert.equal(harness.part('download-total').textContent, 'Total download: up to 1.57 GB (1,570,000,000 bytes)');
  assert.equal(harness.ipcCalls.length, 0, 'showing the preview must not call main');

  harness.part('start-btn').click();
  assert.equal(harness.part('preview').hidden, true);
  assert.equal(harness.part('start-btn').hidden, true);
  assert.equal(harness.part('progress').hidden, false);
  assert.equal(harness.document.activeElement, harness.part('title'), 'focus stays in the card when the button disappears');
  while (harness.context.cudaMigrationUiState.busy) await flush();

  assert.deepEqual(JSON.parse(JSON.stringify(harness.ipcCalls.slice(0, 5))), [
    ['unloadHistoryQaModel'],
    ['setupTranscriptionEngine', { engine: 'parakeet', adapterId: 'parakeet-onnx-linux-cuda-v1', device: 'cuda', operation: 'repair',
      acceptedDownload: { model: 950_000_000 } }],
    ['setupSummaryModel', { modelId: 'm1', runtimeOnlyRepair: true, unloadLoadedModel: true }],
    ['setupSummaryModel', { modelId: 'm2', runtimeOnlyRepair: true, unloadLoadedModel: true }],
    ['uninstallGPU'],
  ]);

  assert.equal(harness.part('preview').hidden, true);
  assert.equal(harness.part('dismiss-btn').hidden, false);
  assert.match(harness.part('live').textContent, /complete/);
  harness.part('dismiss-btn').click();
  assert.equal(harness.part('card').hidden, true);
  assert.equal(harness.document.activeElement, harness.elements['diarization-addon-card']);

  // Task D downloads indicator has zero stale entries left
  const view = harness.getDownloadsView();
  assert.equal(view.visible, false);
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 0);
  assert.equal(view.totalCount, 0);
});

test('renderer behavioral: the upgrade asks before Parakeet files that its card did not show', async () => {
  const more = facts({ totalBytes: 960_000_000, parts: [part({ bytes: 950_000_000 }), part({ kind: 'vad', bytes: 10_000_000 })] });
  for (const answer of [true, false]) {
    const questions = [];
    const harness = makeFullLinuxHarness({
      confirm: (text) => { questions.push(text); return answer; },
      onRepairParakeet: (options) => (options.acceptedDownload.vad ? makeReadyParakeetResult(options)
        : { ok: false, code: 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED', message: 'More files.', downloadFacts: more }),
    });
    harness.part('start-btn').click();
    while (harness.context.cudaMigrationUiState.busy) await flush();
    assert.equal(questions.length, 1);
    assert.match(questions[0], /960 MB \(960,000,000 bytes\)/);
    const asked = harness.ipcCalls.filter(([name]) => name === 'setupTranscriptionEngine').map(([, options]) => ({ ...options.acceptedDownload }));
    assert.deepEqual(asked, [{ model: 950_000_000 }, ...(answer ? [{ model: 950_000_000, vad: 10_000_000 }] : [])]);
    assert.equal(harness.context.cudaMigrationUiState.lastOutcome.status, answer ? 'completed' : 'cancelled');
    assert.equal(mutatingCalls(harness).includes('uninstallGPU'), answer);
    assert.equal(harness.getDownloadsView().totalCount, 0);
  }
});

test('renderer behavioral: partial failure leaves clear step error and one pinned migration failure, then retry clears it', async () => {
  let diskFull = true;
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
      if (opts.modelId === 'm1' && diskFull) {
        throw new Error('Disk full while extracting CUDA 13 runtime.');
      }
      return makeAddonStatus(opts.modelId);
    },
  });

  harness.context.setupCudaMigrationListeners();
  harness.context.renderCudaMigrationCard();
  await harness.context.startCudaMigration();
  assert.equal(harness.part('progress').hidden, true);
  assert.equal(harness.part('preview').hidden, false);
  assert.equal(harness.part('start-btn').textContent, 'Retry upgrade to CUDA 13');

  // Only unload + m1 invoked; m2 skipped!
  assert.deepEqual(JSON.parse(JSON.stringify(harness.ipcCalls.slice(0, 2))), [
    ['unloadHistoryQaModel'],
    ['setupSummaryModel', { modelId: 'm1', runtimeOnlyRepair: true, unloadLoadedModel: true }],
  ]);
  assert.equal(harness.elements['cuda-migration-card'].hidden, false);
  assert.match(harness.elements['cuda-migration-feedback'].textContent, /Model One/);
  assert.equal(harness.elements['cuda-migration-feedback'].details, 'Disk full while extracting CUDA 13 runtime.');
  assert.doesNotMatch(harness.elements['cuda-migration-feedback'].textContent, /Disk full/);
  // Windows has no button that removes the older runtime.
  assert.match(harness.elements['cuda-migration-feedback'].textContent, /the separate Repair buttons in Settings/);

  // The failure stays pinned after every post-run refresh, as one entry naming the failed step.
  let view = harness.getDownloadsView();
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 1);
  assert.deepEqual(view.items.map((item) => item.id), [CUDA_MIGRATION_DOWNLOAD_ID]);
  assert.match(view.items[0].detailText, /Model One was not repaired\./);
  assert.equal(view.items[0].canCancel, false);

  diskFull = false;
  await harness.context.startCudaMigration();
  view = harness.getDownloadsView();
  assert.equal(view.totalCount, 0);
});

test('renderer behavioral: Windows Store shows guidance-only card with a link to GPU Acceleration and no upgrade button', () => {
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
  assert.equal(harness.elements['cuda-migration-preview'].hidden, true);
  assert.equal(harness.part('download-list').children.length, 0);
  assert.equal(harness.elements['cuda-migration-gpu-link-btn'].hidden, false);
  assert.match(harness.elements['cuda-migration-summary'].textContent, /CUDA 13/);

  harness.elements['cuda-migration-gpu-link-btn'].click();
  assert.equal(harness.elements['gpu-settings'].isOpened, true);
  assert.equal(harness.ipcCalls.length, 0);
});

test('renderer behavioral: a plan that changed since it was shown re-renders instead of running', async () => {
  const harness = makeFullLinuxHarness();
  // Main reported something new without a render in between.
  harness.context.aiAddonStatusSnapshot = {
    summaryLibrary: { models: [makeLegacySummaryModel({ modelId: 'm3', modelName: 'Model Three', downloadFacts: runtimeFacts(700_000_000) })] },
  };

  harness.part('start-btn').click();
  harness.part('start-btn').click(2); // second half of a double-click must not accept the new list
  await flush();
  assert.equal(harness.ipcCalls.length, 0);
  assert.equal(harness.part('preview').hidden, false);
  assert.match(harness.rows('download-list')[1][0], /Model Three/);
  assert.match(harness.part('wait').textContent, /nothing was started/);
  assert.match(harness.part('live').textContent, /nothing was started/);
  assert.equal(harness.document.activeElement, harness.part('start-btn'));

  harness.clock.now += 1000;
  harness.part('start-btn').click();
  while (harness.context.cudaMigrationUiState.busy) await flush();
  assert.deepEqual(
    harness.ipcCalls.filter(([name]) => name === 'setupSummaryModel').map(([, opts]) => opts.modelId),
    ['m3'],
  );
});

test('renderer behavioral: a click that lands just after a background refresh changed the list does not start', async () => {
  const harness = makeFullLinuxHarness();
  harness.context.parakeetCudaMigrationStatus = { engine: 'parakeet', device: 'cuda', status: 'ready' };
  harness.context.renderCudaMigrationCard();
  harness.clock.now += 100;
  harness.part('start-btn').click();
  await flush();
  assert.equal(harness.ipcCalls.length, 0);
  assert.match(harness.part('wait').textContent, /nothing was started/);
});

test('renderer behavioral: double click and calls during the closing refresh start only one upgrade', async () => {
  let releaseRefresh;
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });
  const harness = makeFullLinuxHarness();
  const refresh = harness.context.checkGPUStatus;
  harness.context.checkGPUStatus = async () => { await refreshGate; await refresh(); };

  const first = harness.context.startCudaMigration();
  void harness.context.startCudaMigration();
  harness.part('cancel-btn').click(2);
  assert.equal(harness.context.cudaMigrationUiState.runnerState.cancelRequested, false, 'a double-click must not cancel');
  while (harness.context.cudaMigrationUiState.runnerState.running) await flush();

  // Steps are done but the statuses on screen are still the old ones.
  harness.context.renderCudaMigrationCard();
  assert.equal(harness.part('badge').textContent, 'Checking…');
  assert.equal(harness.part('start-btn').hidden, true);
  assert.equal(harness.part('preview').hidden, true);
  await harness.context.startCudaMigration();

  releaseRefresh();
  await first;
  assert.deepEqual(mutatingCalls(harness), FULL_RUN);
  assert.equal(harness.part('badge').textContent, 'Upgraded');
});

test('renderer behavioral: work in progress disables the button, is rechecked at click time and clears by itself', async () => {
  const harness = makeFullLinuxHarness();
  harness.part('start-btn').focus();

  // Recording starts without a render: the click itself must notice.
  harness.context.recordingState = 'recording';
  harness.part('start-btn').click();
  await flush();
  assert.equal(harness.ipcCalls.length, 0);
  assert.equal(harness.part('start-btn').disabled, true);
  assert.match(harness.part('wait').textContent, /recording ends/);
  assert.equal(harness.part('preview').hidden, false);
  assert.equal(harness.document.activeElement, harness.part('title'));

  harness.context.recordingState = 'idle';
  harness.context.transcriptionQueueState = { busyCount: 1 };
  harness.context.syncCudaMigrationActivity();
  assert.match(harness.part('wait').textContent, /transcription finishes/);

  harness.context.transcriptionQueueState = { busyCount: 0 };
  harness.context.syncCudaMigrationActivity();
  assert.equal(harness.part('start-btn').disabled, false);
  assert.equal(harness.part('wait').hidden, true);
});

test('renderer behavioral: removal-only plan shows no download section', () => {
  const harness = createCudaMigrationRendererHarness({ platform: 'linux', cudaInfo: { managedRuntimePresent: true } });
  harness.context.renderCudaMigrationCard();
  assert.equal(harness.part('remove-section').hidden, false);
  assert.equal(harness.part('download-section').hidden, true);
  assert.equal(harness.part('start-btn').hidden, false);
});

test('renderer behavioral: blocked hardware shows the reason with no button and no preview', () => {
  const harness = createCudaMigrationRendererHarness({
    platform: 'linux',
    cudaInfo: { managedRuntimePresent: true },
    aiStatus: { summaryLibrary: { models: [makeLegacySummaryModel({ repairAvailable: false, repairBlockedReason: 'NVIDIA driver 580.65.06 or newer is required.' })] } },
  });
  harness.context.renderCudaMigrationCard();
  assert.match(harness.rows('blockers-list')[0][0], /Qwen3\.5 9B: NVIDIA driver 580\.65\.06/);
  assert.equal(harness.part('blockers-note').hidden, false);
  assert.equal(harness.part('start-btn').hidden, true);
  assert.equal(harness.part('preview').hidden, true);
  assert.equal(harness.part('actions').hidden, true);
});

test('renderer behavioral: failure keeps completed work, then Retry previews and runs only what is left', async () => {
  let failParakeet = true;
  const harness = makeFullLinuxHarness({
    onRepairParakeet: () => (failParakeet ? { ok: false, code: 'INSUFFICIENT_DISK_SPACE', message: 'Not enough disk space.' } : makeReadyParakeetResult()),
    afterRefreshAi: (ctx) => { if (!failParakeet) ctx.aiAddonStatusSnapshot = { summaryLibrary: { models: [] } }; },
    parakeetCudaQueryResult: makeLegacyParakeetCuda(),
  });
  await harness.context.startCudaMigration();

  assert.equal(harness.part('badge').textContent, 'Upgrade stopped');
  assert.match(harness.part('feedback').textContent, /Parakeet v3 was not repaired\. .*restart AvaNevis\. 1 of 5 steps finished/);
  assert.match(harness.part('feedback').textContent, /separate Repair and "Uninstall GPU libraries" buttons/);
  assert.equal(harness.part('live').textContent, harness.part('feedback').textContent);
  assert.equal(harness.part('preview-intro').hidden, false);
  assert.deepEqual(harness.rows('remove-list').map(([label]) => label), [
    'Shared CUDA 12 runtime installed by an older AvaNevis version', 'Parakeet v3 (GPU) CUDA 12 runtime', 'Summaries & Chat CUDA 12 runtime',
  ]);
  assert.ok(!mutatingCalls(harness).includes('uninstallGPU'), 'the shared runtime stays while Summaries & Chat still needs it');

  failParakeet = false;
  harness.ipcCalls.length = 0;
  await harness.context.startCudaMigration();
  assert.deepEqual(mutatingCalls(harness), FULL_RUN);
});

test('renderer behavioral: leftovers repaired elsewhere after a failure leave a dismissible note, not a stale retry', async () => {
  const harness = makeFullLinuxHarness({
    onUnload: () => ({ unloaded: false, busy: true, reason: 'summary_active' }),
    afterCheckGPU: () => {},
    afterRefreshAi: () => {},
    parakeetCudaQueryResult: makeLegacyParakeetCuda(),
  });
  await harness.context.startCudaMigration();
  assert.deepEqual(mutatingCalls(harness), ['unloadHistoryQaModel'], 'a model still in use must stop the upgrade before anything is removed');
  assert.match(harness.part('feedback').textContent, /The local model could not be taken out of memory\. Other work with a local model is still running\./);

  harness.context.lastCudaCheckInfo = { managedRuntimePresent: false };
  harness.context.aiAddonStatusSnapshot = { summaryLibrary: { models: [] } };
  harness.context.parakeetCudaMigrationStatus = { status: 'ready', device: 'cuda' };
  harness.context.renderCudaMigrationCard();
  assert.equal(harness.part('start-btn').hidden, true);
  assert.equal(harness.part('feedback').hidden, true);
  assert.equal(harness.part('dismiss-btn').hidden, false);
  harness.part('dismiss-btn').click();
  assert.equal(harness.part('card').hidden, true);
});

test('renderer behavioral: cancel after the current step keeps focus and offers the remaining plan', async () => {
  let releaseParakeet;
  const harness = makeFullLinuxHarness({
    onRepairParakeet: () => new Promise((resolve) => { releaseParakeet = () => resolve(makeReadyParakeetResult()); }),
    afterRefreshAi: () => {},
  });
  const run = harness.context.startCudaMigration();
  while (!releaseParakeet) await flush();

  harness.part('cancel-btn').click();
  assert.equal(harness.part('cancel-btn').getAttribute('aria-disabled'), 'true');
  assert.equal(harness.document.activeElement, harness.part('cancel-btn'));
  assert.equal(harness.getDownloadsView().items[0].canCancel, false);
  releaseParakeet();
  await run;

  assert.equal(harness.part('badge').textContent, 'Cancelled');
  assert.match(harness.part('feedback').textContent, /2 of 5 steps finished\. Summaries & Chat models that are not upgraded keep working on CUDA 12/);
  assert.deepEqual(harness.rows('remove-list').map(([label]) => label), [
    'Shared CUDA 12 runtime installed by an older AvaNevis version', 'Summaries & Chat CUDA 12 runtime',
  ]);
  assert.equal(harness.document.activeElement, harness.part('title'));
  assert.equal(harness.getDownloadsView().totalCount, 0);
});

test('renderer behavioral: re-rendering unchanged state does not rebuild lists', async () => {
  const harness = makeFullLinuxHarness();
  const before = ['remove-list', 'download-list', 'notes'].map((name) => harness.part(name).rebuilds);
  for (let i = 0; i < 5; i += 1) harness.context.renderCudaMigrationCard();
  assert.deepEqual(['remove-list', 'download-list', 'notes'].map((name) => harness.part(name).rebuilds), before);

  await harness.context.startCudaMigration();
  assert.equal(harness.part('steps').rebuilds, 1, 'step rows are updated in place');
});

test('renderer behavioral: macOS and an unknown distribution mode never show the card or start anything', async () => {
  for (const setup of [
    (ctx) => { ctx.homePromptContext = { platform: 'darwin' }; },
    (ctx) => { ctx.cachedDistributionMode = null; },
    (ctx) => { ctx.cudaMigrationUiState.parakeetChecked = false; },
  ]) {
    const harness = makeFullLinuxHarness();
    setup(harness.context);
    await harness.context.startCudaMigration();
    assert.equal(harness.part('card').hidden, true);
    assert.equal(harness.ipcCalls.length, 0);
  }
});

test('renderer behavioral: switching to a Store build between render and click starts nothing', async () => {
  const harness = makeFullLinuxHarness();
  harness.context.cachedDistributionMode = { isStoreBuild: true, allowsRuntimeCodeDownload: false };
  harness.part('start-btn').click();
  await flush();
  assert.equal(harness.ipcCalls.length, 0);
  assert.equal(harness.part('preview').hidden, true);
  assert.equal(harness.part('start-btn').hidden, true);
});

// A failed or cancelled Repair leaves the old install working, so main resolves with a status that is
// still 'ready' and still on CUDA 12.
const stillOnCuda12 = { runtimeOutdated: true, legacyCudaMajor: 12, setupComplete: true, status: 'ready' };

test('renderer behavioral: a Summaries Repair that main resolves as failed stops the upgrade and pins what it said', async () => {
  const message = 'Repair failed: Download failed with status 503. The model keeps using CUDA 12.';
  const cases = {
    'reported outcome': (opts) => makeAddonStatus(opts.modelId, { ...stillOnCuda12, error: message }, { state: 'error', modelId: opts.modelId, message }),
    'status only': (opts) => ({ ...makeAddonStatus(opts.modelId, { ...stillOnCuda12, error: message }), setupOutcome: undefined }),
  };
  for (const [name, onRepairSummary] of Object.entries(cases)) {
    const harness = makeFullLinuxHarness({
      onRepairSummary,
      parakeetCudaQueryResult: makeReadyParakeetResult(),
      afterRefreshAi: () => {},
    });
    await harness.context.startCudaMigration();

    assert.deepEqual(mutatingCalls(harness), ['unloadHistoryQaModel', 'setupTranscriptionEngine', 'setupSummaryModel'], name);
    assert.equal(harness.part('badge').textContent, 'Upgrade stopped', name);
    assert.match(harness.part('feedback').textContent, /Model One to CUDA 13"\. Model One was not repaired\. The repair did not succeed, so the model keeps using CUDA 12\./, name);
    assert.equal(harness.part('feedback').details, message, name);
    const view = harness.getDownloadsView();
    assert.equal(view.totalCount, 1, name);
    assert.equal(view.items[0].isError, true, name);
    assert.match(view.items[0].detailText, /^Stopped at step 3 \(Upgrade Model One to CUDA 13\)\. Model One was not repaired\. .*keeps using CUDA 12/, name);
    assert.equal(view.items[0].errorDetails, message, name);
  }
});

test('renderer behavioral: cancelling the Summaries step from its own Cancel ends as cancelled, never as a failure', async () => {
  const message = 'Repair was cancelled. The model keeps using CUDA 12 until Repair finishes.';
  const cases = {
    'resolved by main': async (opts) => makeAddonStatus(opts.modelId, stillOnCuda12, { state: 'cancelled', modelId: opts.modelId, message }),
    'rejected without a code': async () => { throw new Error("Error invoking remote method 'setup-summary-model': AbortError: Summaries & Chat setup was cancelled."); },
  };
  for (const [name, onRepairSummary] of Object.entries(cases)) {
    const harness = makeFullLinuxHarness({ onRepairSummary, parakeetCudaQueryResult: makeReadyParakeetResult(), afterRefreshAi: () => {} });
    await harness.context.startCudaMigration();
    assert.equal(harness.part('badge').textContent, 'Cancelled', name);
    assert.doesNotMatch(harness.part('feedback').textContent, /remote method|stopped/i, name);
    assert.ok(!mutatingCalls(harness).includes('uninstallGPU'), name);
    assert.equal(harness.getDownloadsView().totalCount, 0, name);
  }
});

test('renderer behavioral: steps only count as done when main reports the result they need', async () => {
  const stopsAt = async (overrides) => {
    const harness = makeFullLinuxHarness({ afterCheckGPU: () => {}, afterRefreshAi: () => {}, ...overrides });
    await harness.context.startCudaMigration();
    return harness.context.cudaMigrationUiState.lastOutcome.failedStep?.kind;
  };
  assert.equal(await stopsAt({ onUnload: () => ({ unloaded: false }) }), CUDA_MIGRATION_STEP_KINDS.UNLOAD_MODEL);
  assert.equal(await stopsAt({ onRepairParakeet: () => ({ ok: true, engine: 'parakeet', status: 'repair-required', runtimeOutdated: true }) }), CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA);
  assert.equal(await stopsAt({ onUninstall: () => ({ success: false }) }), CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12);
  assert.equal(await stopsAt({}), undefined);
});

test('renderer behavioral: Parakeet actions elsewhere stay blocked from the first step until the upgrade has settled', async () => {
  let releaseParakeet;
  const renders = [];
  const harness = makeFullLinuxHarness({
    onRepairParakeet: () => new Promise((resolve) => { releaseParakeet = () => resolve(makeReadyParakeetResult()); }),
  });
  const { context } = harness;
  context.renderTranscriptionEngineSettings = () => renders.push(context.isParakeetActionBlocked());
  assert.equal(context.isParakeetActionBlocked(), false);

  const run = context.startCudaMigration();
  while (!releaseParakeet) await flush();
  assert.equal(context.isParakeetActionBlocked(), true);
  releaseParakeet();
  await run;
  assert.equal(context.isParakeetActionBlocked(), false);
  assert.deepEqual(renders, [true, false], 'Settings is redrawn when the block starts and ends');
  for (const name of ['setupParakeetEngine', 'validateParakeetEngine', 'removeParakeetEngine']) {
    assert.match(appSource, new RegExp(`async function ${name}\\([^\\n]*\\{\\n  if \\(isParakeetActionBlocked\\(\\)\\) return( 'blocked')?;`));
  }
});
