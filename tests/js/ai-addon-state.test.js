const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  AI_ADDON_STATUS_STATES,
  AI_MODEL_CATALOG,
  B12631_SUMMARY_RUNTIME_ARTIFACTS,
  B13023_LLAMA_CPP_RUNTIME,
  B13368_LLAMA_CPP_RUNTIME,
  B13171_SUMMARY_RUNTIME_ARTIFACTS,
  CURRENT_SUMMARY_RUNTIME_ARTIFACTS,
  B13023_SUMMARY_RUNTIME_ARTIFACTS,
  CURATED_AI_MODELS,
  DEFAULT_DIARIZATION_MODEL_ID,
  SPEAKRS_DIARIZATION_MODEL_ID,
  DEFAULT_SUMMARY_MODEL_ID,
  DEFAULT_SUMMARY_PROFILE,
  LEGACY_SUMMARY_RUNTIME_IDS,
  PINNED_LLAMA_CPP_RUNTIME,
  SUMMARY_PROFILES,
  SUMMARY_RUNTIME_ARTIFACTS,
  SUMMARY_RUNTIME_CUDA13_ARTIFACTS,
  UNIFIED_LLAMA_CPP_RUNTIME,
  buildAiAddonStatus,
  getCompatibleLegacySummaryRuntimes,
  getDefaultModelId,
  getAiAddonPaths,
  getAiAddonStatus,
  getDiarizationAvailability,
  getDiarizationModelRef,
  getKnownSummaryModelById,
  getRetiredSummaryModelList,
  getSpeakrsSetupArtifactsForPlatform,
  getModelById,
  getSummaryArtifactForPlatform,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeArtifactsForPlatform,
  getSummaryRuntimeById,
  getSummaryRuntimeCudaMajor,
  isLegacyCuda12SummaryRuntime,
  normalizeAiAddonManifest,
  resolveModelId,
} = require('../../src/ai-addon-state');

test('Gemma uses its platform runtimes and Inkling uses the shared b13368 runtime', () => {
  assert.equal(UNIFIED_LLAMA_CPP_RUNTIME, B13368_LLAMA_CPP_RUNTIME);
  assert.equal(B13368_LLAMA_CPP_RUNTIME.version, 'b13368');
  assert.equal(B13368_LLAMA_CPP_RUNTIME.commit, '7b923e60af99239b876f33c192b736623ab573cf');
  assert.equal(B13023_LLAMA_CPP_RUNTIME.commit, '7258196bf3df9cd7d78e8a00111f5412cf8c55da');
  for (const [platform, arch, version] of [['darwin', 'arm64', 'b13368'], ['win32', 'x64', 'b13368'], ['linux', 'x64', 'b13368']]) {
    const e4b = getSummaryArtifactForPlatform('gemma-4-e4b', platform, arch);
    const twelve = getSummaryArtifactForPlatform('gemma-4-12b', platform, arch);
    assert.equal(e4b.inference.contextTokens, 32768);
    assert.equal(e4b.source.sizeBytes, 4590807392);
    assert.equal(twelve.source.sizeBytes, 7219673216);
    const runtime = getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, e4b.modelId);
    assert.equal(runtime.version, version);
    assert.equal(e4b.llamaCpp.version, version);
    assert.equal(e4b.llamaCpp.commit, runtime.commit);
    assert.deepEqual(twelve.llamaCpp, e4b.llamaCpp);
    assert.equal(runtime.repository, 'ggml-org/llama.cpp');
    assert.equal(runtime.id, getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, twelve.modelId).id);
    if (platform === 'darwin') {
      // Every macOS catalog model (including default Qwen3.5) shares b13368 Metal;
      // b9173 remains resolvable as legacy-install continuity.
      assert.equal(runtime.id, getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, DEFAULT_SUMMARY_MODEL_ID).id);
      assert.equal(runtime.id, 'llama-cpp-b13368-darwin-arm64-metal');
    } else {
      // Decision C1 (H-6): every Windows/Linux model, the default Qwen3.5
      // included, resolves to the one pinned CUDA 13.5 build.
      assert.equal(runtime.id, getSummaryRuntimeArtifactForPlatform(platform, arch).id);
      assert.equal(runtime.id, getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, DEFAULT_SUMMARY_MODEL_ID).id);
      assert.equal(runtime.cudaMajor, 13);
    }
    if (platform === 'linux') {
      assert.equal(runtime.id, 'llama-cpp-b13368-linux-x64-cuda-13.5');
      assert.ok(runtime.artifacts[0].requiredFiles.some((file) => file.path === 'llama-b13368/llama-server'));
      assert.ok(runtime.artifacts[1].requiredFiles.some((file) => file.path.endsWith('/libcudart.so.13')));
      assert.equal(runtime.requiredDynamicLibraries.some((lib) => lib.fileName === 'libnccl.so.2'), false);
      assert.equal(runtime.requiredDynamicLibraries.some((lib) => lib.source === 'managed-cuda12'), false);
      assert.equal(runtime.requiredDynamicLibraries.some((lib) => /\.so\.12$/.test(lib.fileName)), false);
    }
    const inklingArtifact = getSummaryArtifactForPlatform('inkling-2-mini', platform, arch);
    const inklingRuntime = getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, 'inkling-2-mini');
    assert.equal(inklingRuntime.version, 'b13368');
    assert.deepEqual(runtime, inklingRuntime);
    assert.equal(inklingArtifact.llamaCpp.commit, inklingRuntime.commit);
  }
  const qwenWindows = getSummaryArtifactForPlatform(DEFAULT_SUMMARY_MODEL_ID, 'win32', 'x64');
  assert.equal(qwenWindows.llamaCpp.version, 'b13368');
  assert.equal(getSummaryArtifactForPlatform(DEFAULT_SUMMARY_MODEL_ID, 'darwin', 'arm64').llamaCpp.version, 'b13368');
  const inkling = getModelById('summary', 'inkling-2-mini');
  assert.equal(inkling.runtimeCatalog, 'b13023');
  assert.equal(inkling.artifact.llamaCpp.version, 'b13368');
  assert.equal(inkling.artifact.llamaCpp.commit, '7b923e60af99239b876f33c192b736623ab573cf');
  assert.equal(inkling.inference.disableThinking, false);
  assert.equal(inkling.inference.reasoningEffort, 'minimal');
  assert.equal(inkling.inference.reasoningBudget, 256);
  assert.equal(inkling.inference.singleTurnOnly, true);
});

test('new Windows and Linux installs resolve to CUDA 13.5; CUDA 12 builds stay only as legacy-install continuity', () => {
  const winCu13 = getSummaryRuntimeArtifactForPlatform('win32', 'x64', AI_MODEL_CATALOG, 'gemma-4-e4b');
  assert.equal(winCu13.id, 'llama-cpp-b13368-win32-x64-cuda-13.5');
  assert.equal(winCu13.version, 'b13368');
  assert.equal(winCu13.cudaMajor, 13);
  assert.deepEqual(winCu13.artifacts.map((a) => a.fileName), [
    'llama-b13368-bin-win-cuda-13.5-x64.zip',
    'cudart-llama-bin-win-cuda-13.5-x64.zip',
  ]);
  assert.deepEqual(winCu13, CURRENT_SUMMARY_RUNTIME_ARTIFACTS['win32-x64']);

  const linuxCu13 = getSummaryRuntimeArtifactForPlatform('linux', 'x64', AI_MODEL_CATALOG, 'gemma-4-e4b');
  assert.equal(linuxCu13.id, 'llama-cpp-b13368-linux-x64-cuda-13.5');
  assert.equal(linuxCu13.version, 'b13368');
  assert.equal(linuxCu13.cudaMajor, 13);
  assert.deepEqual(linuxCu13, CURRENT_SUMMARY_RUNTIME_ARTIFACTS['linux-x64']);

  // Every catalog model and the no-model default: CUDA 13.5 only, never CUDA 12.
  for (const [platform, arch] of [['win32', 'x64'], ['linux', 'x64']]) {
    const ids = [undefined, ...AI_MODEL_CATALOG.summary.models.map((model) => model.id)];
    for (const modelId of ids) {
      const runtime = getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, modelId);
      assert.equal(runtime.id, CURRENT_SUMMARY_RUNTIME_ARTIFACTS[`${platform}-${arch}`].id, `${platform} ${modelId}`);
      assert.equal(getSummaryRuntimeCudaMajor(runtime), 13);
      assert.equal(isLegacyCuda12SummaryRuntime(runtime), false);
      assert.deepEqual(getSummaryRuntimeArtifactsForPlatform(platform, arch, AI_MODEL_CATALOG, modelId).map((r) => r.id), [runtime.id]);
    }
  }
  assert.deepEqual(
    getSummaryRuntimeArtifactsForPlatform('darwin', 'arm64', AI_MODEL_CATALOG, 'bonsai-2.5-27b-q2-0').map((r) => r.id),
    ['llama-cpp-b13368-darwin-arm64-metal'],
  );
  assert.equal(getSummaryRuntimeCudaMajor(getSummaryRuntimeArtifactForPlatform('darwin', 'arm64')), null);

  // Legacy runtime IDs (b9173, v0.3.0, b12631) remain resolvable by ID for zero-redownload continuity.
  assert.deepEqual(LEGACY_SUMMARY_RUNTIME_IDS, [
    'llama-cpp-b13171-win32-x64-cuda-13.5',
    'llama-cpp-b13171-darwin-arm64-metal',
    'llama-cpp-b13171-linux-x64-cuda-13.5',
    'llama-cpp-b13023-win32-x64-cuda-13.5',
    'llama-cpp-b13023-darwin-arm64-metal',
    'llama-cpp-b13023-linux-x64-cuda-13.5',
    'llama-cpp-b9173-win32-x64-cuda-12.4',
    'llama-cpp-b9173-darwin-arm64-metal',
    'llama-cpp-v0.3.0-linux-x64-cuda-12.8',
    'llama-cpp-b12631-win32-x64-cuda-12.4',
    'llama-cpp-b12631-darwin-arm64-metal',
    'llama-cpp-b12631-linux-x64-cuda-12.8',
  ]);
  for (const legacyId of LEGACY_SUMMARY_RUNTIME_IDS) {
    const resolved = getSummaryRuntimeById(legacyId);
    assert.ok(resolved, `legacy runtime ${legacyId} must remain resolvable`);
    assert.equal(resolved.id, legacyId);
  }
  for (const currentRuntime of [
    ...Object.values(CURRENT_SUMMARY_RUNTIME_ARTIFACTS),
    ...Object.values(B13171_SUMMARY_RUNTIME_ARTIFACTS),
    B13023_SUMMARY_RUNTIME_ARTIFACTS['win32-x64'],
    B13023_SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'],
    B13023_SUMMARY_RUNTIME_ARTIFACTS['linux-x64'],
    SUMMARY_RUNTIME_CUDA13_ARTIFACTS['win32-x64'],
    SUMMARY_RUNTIME_CUDA13_ARTIFACTS['linux-x64'],
  ]) {
    assert.equal(getSummaryRuntimeById(currentRuntime.id)?.id, currentRuntime.id);
  }
  assert.equal(getSummaryRuntimeById('llama-cpp-unknown'), null);

  // Legacy continuity on Windows/Linux: the b13171 and b13023 CUDA 13.5 builds first, then
  // the CUDA 12 builds used before H-6 (b13023 CUDA 12, b12631, and b9173/v0.3.0 for Qwen3.5).
  for (const [platform, arch] of [['win32', 'x64'], ['linux', 'x64']]) {
    const key = `${platform}-${arch}`;
    const fallbacks = getCompatibleLegacySummaryRuntimes(platform, arch, AI_MODEL_CATALOG, 'gemma-4-e4b');
    assert.deepEqual(fallbacks.map((r) => r.id), [
      B13171_SUMMARY_RUNTIME_ARTIFACTS[key].id,
      SUMMARY_RUNTIME_CUDA13_ARTIFACTS[key].id,
      B13023_SUMMARY_RUNTIME_ARTIFACTS[key].id,
      B12631_SUMMARY_RUNTIME_ARTIFACTS[key].id,
    ]);
    assert.deepEqual(
      getCompatibleLegacySummaryRuntimes(platform, arch, AI_MODEL_CATALOG, 'qwen3.5-9b-q4-k-m').map((r) => r.id),
      [
        B13171_SUMMARY_RUNTIME_ARTIFACTS[key].id,
        SUMMARY_RUNTIME_CUDA13_ARTIFACTS[key].id,
        B13023_SUMMARY_RUNTIME_ARTIFACTS[key].id,
        B12631_SUMMARY_RUNTIME_ARTIFACTS[key].id,
        SUMMARY_RUNTIME_ARTIFACTS[key].id,
      ],
    );
    assert.equal(isLegacyCuda12SummaryRuntime(fallbacks[0]), false);
    assert.equal(isLegacyCuda12SummaryRuntime(fallbacks[1]), false);
    for (const legacy of [...fallbacks.slice(2), SUMMARY_RUNTIME_ARTIFACTS[key]]) {
      assert.equal(isLegacyCuda12SummaryRuntime(legacy), true, legacy.id);
    }
  }
  // macOS (Metal): b13171, b13023 and b12631 for unified models, plus b9173 Metal continuity for Qwen3.5.
  assert.deepEqual(
    getCompatibleLegacySummaryRuntimes('darwin', 'arm64', AI_MODEL_CATALOG, 'gemma-4-e4b').map((r) => r.id),
    [B13171_SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].id, B13023_SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].id, B12631_SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].id],
  );
  assert.deepEqual(
    getCompatibleLegacySummaryRuntimes('darwin', 'arm64', AI_MODEL_CATALOG, 'qwen3.5-9b-q4-k-m').map((r) => r.id),
    [
      B13171_SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].id,
      B13023_SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].id,
      B12631_SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].id,
      SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].id,
    ],
  );
});

test('every summary catalog model pins bounded family-specific sampling presets with minP=0', () => {
  const allModels = [...AI_MODEL_CATALOG.summary.models, ...AI_MODEL_CATALOG.summary.retiredModels];
  for (const model of allModels) {
    const sampling = model.inference?.sampling;
    assert.ok(sampling && typeof sampling === 'object', `${model.id} missing inference.sampling`);
    assert.equal(sampling.minP, 0, `${model.id} must disable llama.cpp min_p=0.05 default`);
    assert.equal(sampling.repeatPenalty, 1.0, `${model.id} repeatPenalty`);
    assert.equal(sampling.presencePenalty, 0.0, `${model.id} structured JSON presencePenalty`);
    assert.ok(sampling.topP > 0 && sampling.topP <= 1.0, `${model.id} topP`);
    assert.ok(Number.isInteger(sampling.topK) && sampling.topK >= 0, `${model.id} topK`);
    assert.ok(sampling.generalTemp >= 0.3 && sampling.generalTemp <= 1.2, `${model.id} generalTemp`);
  }
  assert.equal(getKnownSummaryModelById('gemma-4-e4b').inference.sampling.topK, 64);
  assert.equal(getModelById('summary', 'bonsai-2.5-27b-q2-0').inference.sampling.topK, 20);
  assert.equal(getModelById('summary', 'bonsai-2.5-27b-q2-0').inference.sampling.topP, 0.8);
  assert.equal(getModelById('summary', 'qwen4-35b-a3b').inference.sampling.topK, 20);
  assert.equal(getModelById('summary', 'inkling-2-mini').inference.sampling.topK, 0);
  assert.equal(getModelById('summary', 'inkling-2-mini').inference.sampling.topP, 1.0);
  assert.equal(getKnownSummaryModelById('ministral-3-14b').inference.sampling.topK, 40);
});

test('normalizes an empty AI add-on manifest with safe defaults', () => {
  const manifest = normalizeAiAddonManifest();

  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.features.diarization.status, 'notConfigured');
  assert.equal(manifest.features.diarization.engine, 'speakrs');
  assert.equal(manifest.features.diarization.modelId, DEFAULT_DIARIZATION_MODEL_ID);
  assert.equal(manifest.features.diarization.modelId, SPEAKRS_DIARIZATION_MODEL_ID);
  assert.equal(manifest.features.diarization.speakerCount, 'auto');
  assert.equal(manifest.features.summary.status, 'notConfigured');
  assert.equal(manifest.features.summary.modelId, DEFAULT_SUMMARY_MODEL_ID);
  assert.equal(manifest.features.summary.profile, DEFAULT_SUMMARY_PROFILE);
});

test('normalizes invalid statuses, speaker counts, profiles, and validation fields', () => {
  const manifest = normalizeAiAddonManifest({
    features: {
      diarization: {
        status: 'enabled',
        modelId: '  custom-diarizer  ',
        speakerCount: 42,
        lastValidation: {
          status: 'done',
          checkedAt: ' 2026-05-16T00:00:00Z ',
          message: '',
        },
        error: ' token missing ',
      },
      summary: {
        status: 'ready',
        modelId: '',
        profile: 'verbose',
        lastValidation: {
          status: 'validating',
          message: ' ok ',
        },
      },
    },
  });

  assert.equal(manifest.features.diarization.status, 'notConfigured');
  assert.equal(manifest.features.diarization.modelId, DEFAULT_DIARIZATION_MODEL_ID);
  assert.equal(manifest.features.diarization.speakerCount, 'auto');
  assert.equal(manifest.features.diarization.lastValidation.status, 'notConfigured');
  assert.equal(manifest.features.diarization.lastValidation.checkedAt, '2026-05-16T00:00:00Z');
  assert.equal(manifest.features.diarization.lastValidation.message, null);
  assert.equal(manifest.features.diarization.error, 'token missing');
  assert.equal(manifest.features.summary.status, 'ready');
  assert.equal(manifest.features.summary.modelId, DEFAULT_SUMMARY_MODEL_ID);
  assert.equal(manifest.features.summary.profile, DEFAULT_SUMMARY_PROFILE);
  assert.equal(manifest.features.summary.lastValidation.status, 'validating');
  assert.equal(manifest.features.summary.lastValidation.message, 'ok');
});

test('returns AI add-on paths under Electron userData', () => {
  const paths = getAiAddonPaths('/Users/tester/AppData/AvaNevis');

  assert.equal(paths.rootDir, path.join('/Users/tester/AppData/AvaNevis', 'ai-addons'));
  assert.equal(paths.manifestPath, path.join('/Users/tester/AppData/AvaNevis', 'ai-addons', 'manifest.json'));
  assert.equal(paths.modelCacheDir, path.join('/Users/tester/AppData/AvaNevis', 'ai-addons', 'models'));
  assert.equal(paths.diarizationModelCacheDir, path.join('/Users/tester/AppData/AvaNevis', 'ai-addons', 'models', 'diarization'));
  assert.equal(paths.speakrsModelCacheDir, path.join('/Users/tester/AppData/AvaNevis', 'ai-addons', 'models', 'diarization', 'speakrs'));
  assert.equal(paths.speakrsOrtRuntimeDir, path.join('/Users/tester/AppData/AvaNevis', 'ai-addons', 'runtimes', 'speakrs-ort'));
  assert.equal(paths.summaryModelCacheDir, path.join('/Users/tester/AppData/AvaNevis', 'ai-addons', 'models', 'summary'));
});

test('supports macOS diarization only on Apple Silicon MPS policy', () => {
  const availability = getDiarizationAvailability('darwin', 'arm64');
  const intelAvailability = getDiarizationAvailability('darwin', 'x64');
  const linuxAvailability = getDiarizationAvailability('linux', 'x64');

  assert.equal(availability.supported, true);
  assert.equal(availability.acceleration, 'mps');
  assert.equal(availability.runtimeDevice, 'mps');
  assert.equal(availability.automaticAfterTranscription, true);
  assert.equal(intelAvailability.supported, false);
  assert.match(intelAvailability.reason, /Apple Silicon/i);
  assert.equal(linuxAvailability.supported, false);
  assert.equal(linuxAvailability.acceleration, 'unsupported');
  assert.match(linuxAvailability.reason, /NVIDIA GPU \(x86_64, Turing or newer\) and the NVIDIA driver/);
  assert.doesNotMatch(linuxAvailability.reason, /CUDA 12/);

  // H-7: a ready managed CUDA 12 status no longer admits Linux Speaker ID.
  const readyManagedCuda12 = {
    statusCode: 'ready',
    installed: true,
    deviceAvailable: true,
    runtimeLoadable: true,
    missingLibraries: [],
    matchedProfile: 'cuda12',
  };
  assert.equal(getDiarizationAvailability('linux', 'x64', { cudaStatus: readyManagedCuda12 }).supported, false);

  // The nvidia-smi driver/GPU reading (H-6 probe) decides it instead.
  const driverReading = {
    feature: 'summary',
    statusCode: 'ready',
    deviceAvailable: true,
    gpuName: 'NVIDIA GeForce RTX 4070',
    driverVersion: '620.85.02',
    computeCapability: '8.9',
  };
  const linuxReady = getDiarizationAvailability('linux', 'x64', { summaryCudaStatus: driverReading });
  assert.equal(linuxReady.supported, true);
  assert.equal(linuxReady.acceleration, 'cuda');
  assert.equal(linuxReady.runtimeDevice, 'cuda');

  // Summaries' stricter CUDA 13 driver floor does not block Speaker ID.
  const summaryDriverTooOld = { ...driverReading, statusCode: 'driverTooOld', driverVersion: '570.86.10' };
  assert.equal(getDiarizationAvailability('linux', 'x64', { summaryCudaStatus: summaryDriverTooOld }).supported, true);

  for (const [status, pattern] of [
    [{ ...driverReading, statusCode: 'driverTooOld', driverVersion: '470.256.02' }, /470\.256\.02 is too old for Speaker Identification/],
    [{ ...driverReading, statusCode: 'unsupportedGpu', computeCapability: '6.1' }, /older than Speaker Identification supports/],
    [{ feature: 'summary', statusCode: 'noDevice', deviceAvailable: false, error: 'No NVIDIA GPU was found.' }, /No NVIDIA GPU was found/],
    [{ feature: 'summary', statusCode: 'probeError', deviceAvailable: false, error: 'nvidia-smi timed out' }, /nvidia-smi timed out/],
  ]) {
    const blocked = getDiarizationAvailability('linux', 'x64', { summaryCudaStatus: status });
    assert.equal(blocked.supported, false);
    assert.equal(blocked.acceleration, 'unsupported');
    assert.match(blocked.reason, pattern);
    assert.match(blocked.reason, /CPU mode is not supported/);
  }
  assert.equal(getDiarizationAvailability('linux', 'arm64', { summaryCudaStatus: driverReading }).supported, false);
});

test('allows Windows x64 diarization candidate without changing transcription paths', () => {
  const status = buildAiAddonStatus({
    userDataDir: 'C:/Users/tester/AppData/Roaming/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    manifest: {
      features: {
        diarization: { status: 'ready', speakerCount: 3 },
      },
    },
  });

  assert.equal(status.features.diarization.status, 'ready');
  assert.equal(status.features.diarization.availability.supported, true);
  assert.equal(status.features.diarization.availability.acceleration, 'cuda');
  assert.equal(status.features.diarization.availability.runtimeDevice, 'cuda');
  assert.equal(status.features.diarization.availability.automaticAfterTranscription, true);
  assert.equal(status.features.diarization.speakerCount, 3);
});

test('summary profiles reuse the curated default summary model', () => {
  const defaultSummaryModel = getModelById('summary', DEFAULT_SUMMARY_MODEL_ID);
  const profileIds = SUMMARY_PROFILES.map((profile) => profile.id);

  assert.ok(defaultSummaryModel);
  assert.deepEqual(defaultSummaryModel.profiles, profileIds);
  assert.deepEqual(profileIds, ['concise', 'balanced', 'detailed', 'action-items']);
});

test('model catalog exposes swappable v1 defaults', () => {
  assert.equal(CURATED_AI_MODELS, AI_MODEL_CATALOG);
  assert.equal(getDefaultModelId('diarization'), DEFAULT_DIARIZATION_MODEL_ID);
  assert.equal(getDefaultModelId('summary'), DEFAULT_SUMMARY_MODEL_ID);

  const speakrsModel = getModelById('diarization', SPEAKRS_DIARIZATION_MODEL_ID);
  const summaryModel = getModelById('summary', DEFAULT_SUMMARY_MODEL_ID);

  assert.equal(DEFAULT_DIARIZATION_MODEL_ID, SPEAKRS_DIARIZATION_MODEL_ID);
  assert.equal(speakrsModel.engine, 'speakrs');
  assert.equal(speakrsModel.runtime.type, 'native-cli');
  assert.equal(speakrsModel.runtime.modeByPlatform['linux-x64'], 'cuda');
  assert.equal(speakrsModel.supportedPlatforms.linux.acceleration, 'cuda');
  assert.equal(speakrsModel.supportedPlatforms.linux.arch, 'x64');
  assert.equal(getDiarizationModelRef('renderer-supplied-id'), SPEAKRS_DIARIZATION_MODEL_ID);
  assert.equal(getDiarizationModelRef(SPEAKRS_DIARIZATION_MODEL_ID), SPEAKRS_DIARIZATION_MODEL_ID);
  assert.equal(summaryModel.inference.runtime, 'llama.cpp');
  assert.equal(summaryModel.inference.windowsAcceleration, 'cuda');
  assert.equal(summaryModel.inference.macosAcceleration, 'metal');
  assert.equal(summaryModel.inference.disableThinking, true);
  assert.equal(summaryModel.artifact.distribution, 'optional-setup-artifact');
  assert.equal(summaryModel.artifact.fileName, 'Qwen3.5-9B-Q4_K_M.gguf');
  assert.equal(summaryModel.artifact.source.repo, 'unsloth/Qwen3.5-9B-GGUF');
  assert.equal(summaryModel.artifact.source.revision, '3885219b6810b007914f3a7950a8d1b469d598a5');
  assert.equal(summaryModel.artifact.source.license, 'apache-2.0');
  assert.equal(summaryModel.artifact.source.gated, false);
  assert.equal(summaryModel.artifact.source.sizeBytes, 5680522464);
  assert.equal(summaryModel.artifact.platformArtifacts['win32-x64'].acceleration, 'cuda');
  assert.equal(summaryModel.artifact.platformArtifacts['darwin-arm64'].acceleration, 'metal');
});

test('catalog pins llama.cpp runtime release artifacts', () => {
  assert.equal(PINNED_LLAMA_CPP_RUNTIME.version, 'b9173');
  assert.equal(PINNED_LLAMA_CPP_RUNTIME.repository, 'ggml-org/llama.cpp');
  assert.equal(PINNED_LLAMA_CPP_RUNTIME.commit, '49d1701bd24e4cedf6dfec9e50e185111203946b');

  // Legacy b9173 / ai-dock v0.3.0 pins stay intact for installs made before H-6.
  const windowsRuntime = SUMMARY_RUNTIME_ARTIFACTS['win32-x64'];
  const macRuntime = getSummaryRuntimeArtifactForPlatform('darwin', 'arm64');

  assert.deepEqual(windowsRuntime, SUMMARY_RUNTIME_ARTIFACTS['win32-x64']);
  assert.equal(windowsRuntime.executableName, 'llama-cli.exe');
  assert.deepEqual(windowsRuntime.artifacts.map((artifact) => artifact.fileName), [
    'llama-b9173-bin-win-cuda-12.4-x64.zip',
    'cudart-llama-bin-win-cuda-12.4-x64.zip',
  ]);
  assert.equal(windowsRuntime.artifacts[0].sha256, 'b8bdbe94f84579b0ba70c909b2b4aae5e31b38bd301edca37fc9ad10884e7a2b');
  assert.equal(windowsRuntime.artifacts[1].sha256, '8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6');
  assert.equal(macRuntime.executableName, 'llama-cli');
  assert.equal(macRuntime.artifacts[0].fileName, 'llama-b13368-bin-macos-arm64.tar.gz');
  assert.equal(macRuntime.artifacts[0].sha256, '615d610946ca893197d29d6fe4fced29db4a65aafc06c6883617902cdf8b066c');
  assert.equal(SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].artifacts[0].sha256, '18764a5a179e023a3007a3a32b309febbe249f63c5716a6827428435f7439ff8');

  const linuxRuntime = SUMMARY_RUNTIME_ARTIFACTS['linux-x64'];
  assert.deepEqual(linuxRuntime.artifacts[0].requiredFiles, [
    { path: 'cuda-12.8/llama-cli', sha256: '9ae3a204f56b5218073e74684f49acdb7d84ed1ef234e3123fc7d21c32a2b373', sizeBytes: 1056232 },
    { path: 'cuda-12.8/libllama-cli-impl.so', sha256: 'a8b81f3c2008ce7f9c25468fdbd8af35deb6bfe6675fd3fc55bd41354e11ae76', sizeBytes: 259416 },
    { path: 'cuda-12.8/libllama-server-impl.so', sha256: '5559f96a135980886ceddd05b11e5fe9afc334a02eede5b72c41533fa5939873', sizeBytes: 7096728 },
    { path: 'cuda-12.8/libllama-common.so.0.3.0', sha256: '105f5c906c38198380f40bff0cbda9cee42409b7beb9fe38597a6b95e0c0b091', sizeBytes: 6027112 },
    { path: 'cuda-12.8/libllama.so.0.3.0', sha256: '65928a659c17d319ecfb63ae502ae0780e9db7829f9c5eb89127505835016b12', sizeBytes: 4394216 },
    { path: 'cuda-12.8/libmtmd.so.0.3.0', sha256: 'dd2c69476ea7151a1171a0437280c449ae6a2deccf686e186650a1a24ef3bad9', sizeBytes: 1846792 },
    { path: 'cuda-12.8/libllama-batched-bench-impl.so', sha256: 'bfc7f5b06489b32cb7571aae17e00a38d9183053866ec62f8f31acd07170876e', sizeBytes: 48728 },
    { path: 'cuda-12.8/libllama-bench-impl.so', sha256: '13fdf38028578f8589772083bfdf2f633e4c165b21422eccd664b7a90eacd35f', sizeBytes: 477232 },
    { path: 'cuda-12.8/libllama-completion-impl.so', sha256: 'ab47d089a8caa591361fe65adb3b740ecfac1fa3470932962b5b414619ddfd34', sizeBytes: 118040 },
    { path: 'cuda-12.8/libllama-fit-params-impl.so', sha256: '971a049515b1a05a475a966387165331989ac16acb69946ae595884a39f0fe49', sizeBytes: 39632 },
    { path: 'cuda-12.8/libllama-perplexity-impl.so', sha256: '83c9756a557010e3f3761b36650602061c61dd4a14aa9ebd037b8d1efc01cc34', sizeBytes: 171400 },
    { path: 'cuda-12.8/libllama-quantize-impl.so', sha256: 'f9e42108824d145d263027399c5a06a125e67875e3277abfe021440dbd598142', sizeBytes: 85928 },
    { path: 'cuda-12.8/libggml.so.0.22.0', sha256: '80f07c76209b5cb2c09e88626291740ffae86c02ba2264cb0208dcff65d13a4c', sizeBytes: 55184 },
    { path: 'cuda-12.8/libggml-base.so.0.22.0', sha256: '9bfb6ffbb21c541f33da770bd3cc0668284fe59a34c2aeae1012d67e97d39ae1', sizeBytes: 919464 },
    { path: 'cuda-12.8/libggml-cpu.so.0.22.0', sha256: '4ce9f1238a99726061b50d0990890c7c927134495a0d7ceb426f3e47652601bb', sizeBytes: 1140744 },
    { path: 'cuda-12.8/libggml-cuda.so.0.22.0', sha256: '2b639645c6fd9584a8b9facccfde737ddb0a713d8b584ccd6f1af032c8768fb6', sizeBytes: 162060960 },
    { path: 'cuda-12.8/VERSION.txt', sha256: '60c4ffeeab994decbb52291518d291768634170d05bcd07329b7b08c21333853', sizeBytes: 217 },
  ]);
});

test('selects platform-specific summary setup artifacts from the catalog', () => {
  const windowsArtifact = getSummaryArtifactForPlatform(DEFAULT_SUMMARY_MODEL_ID, 'win32', 'x64');
  const macArtifact = getSummaryArtifactForPlatform(DEFAULT_SUMMARY_MODEL_ID, 'darwin', 'arm64');

  assert.equal(windowsArtifact.artifactId, `${DEFAULT_SUMMARY_MODEL_ID}-gguf-win32-x64-cuda`);
  assert.equal(windowsArtifact.fileName, 'Qwen3.5-9B-Q4_K_M.gguf');
  assert.equal(windowsArtifact.acceleration, 'cuda');
  assert.equal(windowsArtifact.runtime, 'llama.cpp');
  assert.equal(windowsArtifact.sha256, '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8');
  assert.equal(windowsArtifact.downloadUrl, 'https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/Qwen3.5-9B-Q4_K_M.gguf');
  assert.equal(windowsArtifact.validationStatus, 'ready');
  assert.equal(macArtifact.artifactId, `${DEFAULT_SUMMARY_MODEL_ID}-gguf-darwin-arm64-metal`);
  assert.equal(macArtifact.acceleration, 'metal');
  const linuxArtifact = getSummaryArtifactForPlatform(DEFAULT_SUMMARY_MODEL_ID, 'linux', 'x64');
  assert.equal(linuxArtifact.artifactId, `${DEFAULT_SUMMARY_MODEL_ID}-gguf-linux-x64-cuda`);
  assert.equal(linuxArtifact.acceleration, 'cuda');
});

test('model selection falls back when a manifest references a retired model', () => {
  const manifest = normalizeAiAddonManifest({
    features: {
      diarization: { modelId: 'old-diarizer' },
      summary: { modelId: 'old-summary-model' },
    },
  });

  assert.equal(manifest.features.diarization.modelId, DEFAULT_DIARIZATION_MODEL_ID);
  assert.equal(manifest.features.summary.modelId, DEFAULT_SUMMARY_MODEL_ID);
});

test('model catalog can swap defaults without changing state normalization code', () => {
  const customCatalog = {
    version: 2,
    diarization: {
      defaultModelId: 'future-diarizer',
      models: [{ id: 'future-diarizer' }],
    },
    summary: {
      defaultModelId: 'future-summary',
      models: [
        { id: 'future-summary' },
        { id: 'future-summary-small' },
      ],
    },
  };

  assert.equal(resolveModelId('summary', 'future-summary-small', customCatalog), 'future-summary-small');
  assert.equal(resolveModelId('summary', 'retired-model', customCatalog), 'future-summary');

  const status = buildAiAddonStatus({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    catalog: customCatalog,
    manifest: {
      features: {
        diarization: { modelId: 'retired-diarizer' },
        summary: { modelId: 'future-summary-small' },
      },
    },
  });

  assert.equal(status.models, customCatalog);
  assert.equal(status.features.diarization.modelId, 'future-diarizer');
  assert.equal(status.features.summary.modelId, 'future-summary-small');
});

test('status exposes only setup metadata and no token fields', () => {
  const status = buildAiAddonStatus({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    manifest: {
      features: {
        diarization: {
          status: 'needsAccount',
          token: 'hf_secret',
          hfToken: 'hf_secret',
        },
      },
    },
  });
  const serialized = JSON.stringify(status);

  assert.equal(status.features.diarization.status, 'notConfigured');
  assert.equal(serialized.includes('hf_secret'), false);
  assert.equal(serialized.includes('tokenRequired'), true);
  assert.equal(serialized.includes('hfToken'), false);
});

test('reads missing manifest as default status', () => {
  const status = getAiAddonStatus({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    existsSync: () => false,
  });

  assert.equal(status.readError, null);
  assert.equal(status.features.diarization.status, 'notConfigured');
  assert.equal(status.features.summary.status, 'notConfigured');
});

test('reports corrupt manifest without exposing raw contents', () => {
  const status = getAiAddonStatus({
    userDataDir: '/tmp/AvaNevis',
    platform: 'win32',
    arch: 'x64',
    existsSync: () => true,
    readFileSync: () => '{bad json with hf_secret}',
  });

  assert.equal(status.readError, 'AI add-on setup state could not be read.');
  assert.equal(status.features.diarization.status, 'error');
  assert.equal(status.features.summary.status, 'error');
  assert.equal(JSON.stringify(status).includes('hf_secret'), false);
});

test('legacy pyannote manifests normalize cleanly to unconfigured Speakrs across all platforms', () => {
  for (const legacy of [
    { status: 'ready', engine: 'pyannote', modelId: 'pyannote/speaker-diarization-community-1', speakerCount: 3 },
    { status: 'ready', modelId: 'pyannote/speaker-diarization-community-1' },
    { status: 'needsAccount', engine: 'pyannote' },
  ]) {
    const manifest = normalizeAiAddonManifest({ features: { diarization: legacy } });
    assert.equal(manifest.features.diarization.engine, 'speakrs');
    assert.equal(manifest.features.diarization.modelId, SPEAKRS_DIARIZATION_MODEL_ID);
    assert.equal(manifest.features.diarization.status, 'notConfigured');
    assert.equal(manifest.features.diarization.speakerCount, 'auto');
    assert.equal(manifest.features.diarization.error, null);
  }

  for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64'], ['linux', 'x64']]) {
    const status = buildAiAddonStatus({
      userDataDir: '/tmp/AvaNevis',
      platform,
      arch,
      manifest: {
        features: {
          diarization: {
            status: 'ready',
            engine: 'pyannote',
            modelId: 'pyannote/speaker-diarization-community-1',
          },
        },
      },
    });
    assert.equal(status.features.diarization.engine, 'speakrs');
    assert.equal(status.features.diarization.modelId, SPEAKRS_DIARIZATION_MODEL_ID);
    assert.equal(status.features.diarization.status, platform === 'linux' ? 'unsupported' : 'notConfigured');
  }
});

test('catalog exposes Speakrs as the sole diarization entry', () => {
  const modelIds = AI_MODEL_CATALOG.diarization.models.map((model) => model.id);
  assert.deepEqual(modelIds, [SPEAKRS_DIARIZATION_MODEL_ID]);
  assert.equal(AI_MODEL_CATALOG.diarization.defaultModelId, SPEAKRS_DIARIZATION_MODEL_ID);

  const windowsPack = getSpeakrsSetupArtifactsForPlatform('win32', 'x64');
  const macPack = getSpeakrsSetupArtifactsForPlatform('darwin', 'arm64');
  assert.equal(windowsPack.revision, '67f963b6a1d94fcd4678948237b3cc8bd69bf1d8');
  for (const artifact of [windowsPack, macPack]) {
    assert.equal(artifact.modelPack.transport, 'files');
    assert.ok(artifact.modelPack.files.every((file) => file.downloadUrl.includes(artifact.revision)));
  }
  assert.equal(windowsPack.modelFiles.length, 9);
  assert.equal(macPack.modelFiles.length, 67);
  assert.equal(macPack.runtimeArtifacts.length, 0);
  assert.equal(windowsPack.runtime.modeByPlatform['win32-x64'], 'cuda');
  assert.equal(macPack.runtime.modeByPlatform['darwin-arm64'], 'coreml');
});

test('status states include the design states', () => {
  assert.deepEqual(AI_ADDON_STATUS_STATES, [
    'notConfigured',
    'needsAccount',
    'downloading',
    'validating',
    'ready',
    'error',
    'unsupported',
  ]);
});

test('summary library preserves independent models and migrates a legacy ready default', () => {
  const { normalizeAiAddonManifest, AI_MODEL_CATALOG } = require('../../src/ai-addon-state');
  const [first, second] = AI_MODEL_CATALOG.summary.models;
  const legacy = normalizeAiAddonManifest({ features: { summary: { status: 'ready', modelId: first.id } } });
  assert.equal(legacy.summaryLibrary.defaultModelId, first.id);
  assert.equal(legacy.summaryLibrary.models[first.id].status, 'ready');
  const next = normalizeAiAddonManifest({ ...legacy, summaryLibrary: { defaultModelId: first.id, models: { ...legacy.summaryLibrary.models, [second.id]: { status: 'ready', modelId: second.id } } } });
  assert.equal(next.summaryLibrary.defaultModelId, first.id);
  assert.equal(next.summaryLibrary.models[second.id].status, 'ready');
});

test('catalog excludes legacy qwen3-14b placeholder and keeps features.summary synced to defaultModelId', () => {
  assert.deepEqual(
    AI_MODEL_CATALOG.summary.models.map((model) => model.id),
    [
      'qwen3.5-9b-q4-k-m',
      'bonsai-2-9b-q2-0',
      'gemma-4-12b',
      'bonsai-2.5-27b-q2-0',
      'gemma-4-26b-a4b',
      'qwen4-35b-a3b',
      'inkling-2-mini',
    ],
  );
  assert.equal(getModelById('summary', 'qwen3-14b-q4-k-m'), null);
  const normalized = normalizeAiAddonManifest({
    features: { summary: { status: 'notConfigured', modelId: 'bonsai-2-9b-q2-0' } },
    summaryLibrary: {
      defaultModelId: 'qwen3.5-9b-q4-k-m',
      models: {
        'qwen3.5-9b-q4-k-m': { status: 'ready', modelId: 'qwen3.5-9b-q4-k-m' },
        'bonsai-2-9b-q2-0': { status: 'notConfigured', modelId: 'bonsai-2-9b-q2-0' },
      },
    },
  });
  assert.equal(normalized.features.summary.modelId, 'qwen3.5-9b-q4-k-m');
  assert.equal(normalized.features.summary.status, 'ready');
});

test('Bonsai 2 and v3.2 peer models pin immutable HF artifacts on shared b13368 with tier metadata and reasoning-off flags', () => {
  const { SUMMARY_LANGUAGE_POLICY_VERSION, SUMMARY_LANGUAGE_NAMES, getSummaryLanguagePolicy } = require('../../src/summary-language-policy');
  assert.equal(SUMMARY_LANGUAGE_POLICY_VERSION, 'summary-language-v6');
  const allLanguages = Object.keys(SUMMARY_LANGUAGE_NAMES);

  const expectedPeers = [
    {
      id: 'bonsai-2-9b-q2-0', tier: 'compact', sizeBytes: 2556640128,
      repo: 'prism-ml/Ternary-Bonsai-2-9B-gguf',
      fileName: 'Ternary-Bonsai-2-9B-Q2_0.gguf',
      revision: '82265ccc78ddaac4700286a35e9badcc32376dd9',
      sha256: '1f884aa56aacd2bbbb2e4b7abaead2b1102b74a9c75a23fc33dab916813a384d',
      reasoningBudget: 0, reasoningEffort: 'none',
    },
    {
      id: 'bonsai-2.5-27b-q2-0', tier: 'balanced', sizeBytes: 7673194848,
      repo: 'prism-ml/Ternary-Bonsai-2.5-27B-GGUF',
      fileName: 'Ternary-Bonsai-2.5-27B-Q2_0.gguf',
      revision: '28a7093cc25bc151cc2b284c5570f12ce343fdcf',
      sha256: '84496171ca79d4d33fb45612a2afd8303ec494baf916281023b7dc9cb3b3b9fa',
      reasoningBudget: 0, reasoningEffort: 'none', minRuntimeBytes: 10332700672,
    },
    {
      id: 'ministral-3-14b', tier: 'balanced', sizeBytes: 8239067840,
      repo: 'unsloth/Ministral-3-14B-Instruct-2512-GGUF',
      fileName: 'Ministral-3-14B-Instruct-2512-Q4_K_M.gguf',
      revision: '9b948841b705cc11285ff274b84ba6c885908b19',
      sha256: '76ce697c065f2e40f1e8e958118b02cab38e2c10a6015f7d7908036a292dc8c8',
      reasoningBudget: undefined, reasoningEffort: undefined,
    },
    {
      id: 'gemma-4-26b-a4b', tier: 'high-capability', sizeBytes: 14618145824,
      repo: 'ggml-org/gemma-4-26B-A4B-it-GGUF',
      fileName: 'gemma-4-26B-A4B-it-Q4_0.gguf',
      revision: '1ca99aae748b4b01f609fa51eb23682ee5f00b85',
      sha256: 'd208665ab1cd3a69f7a9a4bc59430e8448c8093d9b06334f566ac59d6d504a03',
      reasoningBudget: undefined, reasoningEffort: undefined,
    },
    {
      id: 'qwen3.8-27b', tier: 'high-capability', sizeBytes: 16564259744,
      repo: 'unsloth/Qwen3.8-27B-GGUF',
      fileName: 'Qwen3.8-27B-UD-Q4_K_M.gguf',
      revision: '4af51b3542f775b0a8e4b310bfb3f17e01c306c9',
      sha256: '1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529',
      reasoningBudget: 0, reasoningEffort: 'none',
    },
    {
      id: 'qwen4-35b-a3b', tier: 'high-capability', sizeBytes: 23396782368,
      repo: 'unsloth/Qwen4-35B-A3B-GGUF',
      fileName: 'Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf',
      repoPath: 'UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf',
      revision: '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
      sha256: 'a3279790ac5ed52479275f9d7877f473f98261620541184d51a46d4414e2cc3b',
      reasoningBudget: 0, reasoningEffort: undefined, lazyMode: 'auto',
      minRuntimeBytes: 13399490560, residentWeightBytes: 11876524128,
      shardCount: 2,
    },
  ];

  for (const model of AI_MODEL_CATALOG.summary.models) {
    assert.ok(['compact', 'balanced', 'high-capability'].includes(model.tier), `${model.id} must declare a valid tier`);
  }

  for (const spec of expectedPeers) {
    // Ministral 3 14B and Qwen 3.8 27B are retired; their pins must not change.
    const model = getKnownSummaryModelById(spec.id);
    assert.ok(model, `${spec.id} must exist in catalog`);
    assert.equal(model.tier, spec.tier);
    assert.equal(model.runtimeCatalog, 'b13023');
    assert.equal(model.inference.contextTokens, 32768);
    assert.equal(model.inference.disableThinking, true);
    assert.equal(model.inference.singleTurnOnly, true);
    assert.equal(model.inference.reasoningBudget, spec.reasoningBudget);
    assert.equal(model.inference.reasoningEffort, spec.reasoningEffort);
    assert.equal(model.inference.lazyMode, spec.lazyMode);
    assert.equal(model.memoryGuidance.minRuntimeBytes, spec.minRuntimeBytes);
    assert.equal(model.memoryGuidance.residentWeightBytes, spec.residentWeightBytes);
    assert.equal(model.artifact.source.repo, spec.repo);
    assert.equal(model.artifact.source.fileName, spec.fileName);
    assert.equal(model.artifact.source.sizeBytes, spec.sizeBytes);
    assert.equal(model.artifact.source.revision, spec.revision);
    assert.equal(model.artifact.source.lfsSha256, spec.sha256);
    assert.equal(model.artifact.source.gated, false);
    assert.equal(model.artifact.source.license, 'apache-2.0');
    assert.equal(model.artifact.validationStatus, 'ready');
    assert.equal(model.artifact.downloadUrl, `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${spec.repoPath || spec.fileName}`);
    if (spec.shardCount) {
      assert.equal(model.artifact.files.length, spec.shardCount);
      assert.equal(model.artifact.files.reduce((sum, file) => sum + file.sizeBytes, 0), spec.sizeBytes);
    }

    for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64'], ['linux', 'x64']]) {
      const artifact = getSummaryArtifactForPlatform(spec.id, platform, arch);
      const runtime = getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, spec.id);
      assert.ok(artifact, `${spec.id} artifact must resolve on ${platform}-${arch}`);
      assert.ok(runtime, `${spec.id} runtime must resolve on ${platform}-${arch}`);
      assert.equal(runtime.version, 'b13368');
      assert.equal(artifact.llamaCpp.version, 'b13368');
      assert.equal(artifact.llamaCpp.commit, runtime.commit);
      const policy = getSummaryLanguagePolicy(spec.id, platform, arch);
      assert.equal(policy.version, 'summary-language-v6');
      assert.equal(policy.chatReady, true);
      assert.deepEqual(policy.languages, allLanguages);
    }
  }
  const inklingPolicy = getSummaryLanguagePolicy('inkling-2-mini', 'darwin', 'arm64');
  assert.equal(inklingPolicy.chatReady, true);
  assert.deepEqual(inklingPolicy.languages, allLanguages);
  assert.equal(getSummaryLanguagePolicy('inkling-2-mini', 'darwin', 'x64').chatReady, false);
  assert.equal(getSummaryLanguagePolicy('unknown', 'linux', 'x64').chatReady, false);
});

test('retired bonsai-2-27b-q2-0 stays resolvable for existing installs and normalizes safely', () => {
  const {
    getKnownSummaryModelById,
    getRetiredSummaryModelById,
    getRetiredSummaryModelList,
  } = require('../../src/ai-addon-state');
  const { getSummaryLanguagePolicy } = require('../../src/summary-language-policy');

  assert.equal(getModelById('summary', 'bonsai-2-27b-q2-0'), null);
  const retired = getRetiredSummaryModelById('bonsai-2-27b-q2-0');
  assert.ok(retired);
  assert.equal(retired.retired, true);
  assert.equal(retired.replacedByModelId, 'bonsai-2.5-27b-q2-0');
  assert.equal(getKnownSummaryModelById('bonsai-2-27b-q2-0').id, 'bonsai-2-27b-q2-0');
  assert.equal(getRetiredSummaryModelList().length, 5);

  for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64'], ['linux', 'x64']]) {
    const artifact = getSummaryArtifactForPlatform('bonsai-2-27b-q2-0', platform, arch);
    const runtime = getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, 'bonsai-2-27b-q2-0');
    assert.equal(artifact.modelId, 'bonsai-2-27b-q2-0');
    assert.equal(runtime.version, 'b13368');
    assert.equal(getSummaryLanguagePolicy('bonsai-2-27b-q2-0', platform, arch).chatReady, true);
  }

  // Legacy ready manifest without summaryLibrary preserves retired Bonsai 2 27B without migration/download.
  const legacyReady = normalizeAiAddonManifest({
    features: { summary: { status: 'ready', modelId: 'bonsai-2-27b-q2-0' } },
  });
  assert.equal(legacyReady.summaryLibrary.defaultModelId, 'bonsai-2-27b-q2-0');
  assert.equal(legacyReady.summaryLibrary.models['bonsai-2-27b-q2-0'].status, 'ready');
  assert.equal(legacyReady.features.summary.modelId, 'bonsai-2-27b-q2-0');

  // Existing library ready entry stays intact; notConfigured retired entry is pruned and mapped to replacement.
  const libraryPreserved = normalizeAiAddonManifest({
    features: { summary: { status: 'ready', modelId: 'bonsai-2-27b-q2-0' } },
    summaryLibrary: {
      defaultModelId: 'bonsai-2-27b-q2-0',
      models: {
        'bonsai-2-27b-q2-0': { status: 'ready', modelId: 'bonsai-2-27b-q2-0' },
        'bonsai-2.5-27b-q2-0': { status: 'ready', modelId: 'bonsai-2.5-27b-q2-0' },
      },
    },
  });
  assert.equal(libraryPreserved.summaryLibrary.defaultModelId, 'bonsai-2-27b-q2-0');
  assert.equal(libraryPreserved.summaryLibrary.models['bonsai-2-27b-q2-0'].status, 'ready');

  const postRemoval = normalizeAiAddonManifest({
    features: { summary: { status: 'notConfigured', modelId: 'bonsai-2-27b-q2-0' } },
    summaryLibrary: {
      defaultModelId: null,
      models: { 'bonsai-2-27b-q2-0': { status: 'notConfigured', modelId: 'bonsai-2-27b-q2-0' } },
    },
  });
  assert.equal(Object.hasOwn(postRemoval.summaryLibrary.models, 'bonsai-2-27b-q2-0'), false);
  assert.equal(postRemoval.features.summary.modelId, 'bonsai-2.5-27b-q2-0');
});

const RETIRED_SUMMARY_REPLACEMENTS = {
  'bonsai-2-27b-q2-0': 'bonsai-2.5-27b-q2-0',
  'qwen3.5-4b-q4-k-m': 'bonsai-2-9b-q2-0',
  'ministral-3-14b': 'bonsai-2.5-27b-q2-0',
  'qwen3.8-27b': 'qwen4-35b-a3b',
  'gemma-4-e4b': 'qwen3.5-9b-q4-k-m',
};
const SUMMARY_PLATFORMS = [['win32', 'x64'], ['darwin', 'arm64'], ['linux', 'x64']];

test('every retired summary model keeps a fully pinned artifact and every runtime it can run on stays registered', () => {
  const retired = getRetiredSummaryModelList();
  assert.deepEqual(retired.map((model) => model.id).sort(), Object.keys(RETIRED_SUMMARY_REPLACEMENTS).sort());
  for (const model of retired) {
    assert.equal(model.retired, true, model.id);
    assert.equal(model.replacedByModelId, RETIRED_SUMMARY_REPLACEMENTS[model.id], model.id);
    const replacement = getModelById('summary', model.replacedByModelId);
    assert.ok(replacement, `${model.id} replacement must be an active catalogue model`);
    assert.equal(model.replacedByLabel, replacement.label, model.id);
    assert.equal(getModelById('summary', model.id), null, `${model.id} must not be offered to new installs`);
    assert.match(model.artifact.source.revision, /^[0-9a-f]{40}$/, `${model.id} revision`);
    for (const [platform, arch] of SUMMARY_PLATFORMS) {
      const where = `${model.id} ${platform}-${arch}`;
      const artifact = getSummaryArtifactForPlatform(model.id, platform, arch);
      assert.ok(artifact, `${where} artifact`);
      const files = Array.isArray(artifact.files) && artifact.files.length > 0
        ? artifact.files
        : [{ sha256: artifact.sha256, sizeBytes: artifact.source.sizeBytes, downloadUrl: artifact.downloadUrl }];
      for (const file of files) {
        assert.match(file.sha256, /^[0-9a-f]{64}$/, `${where} sha256`);
        assert.ok(Number.isSafeInteger(file.sizeBytes) && file.sizeBytes > 0, `${where} size`);
        assert.ok(String(file.downloadUrl).includes(`/resolve/${model.artifact.source.revision}/`), `${where} pinned URL`);
      }
      const runtimes = [
        getSummaryRuntimeArtifactForPlatform(platform, arch, AI_MODEL_CATALOG, model.id),
        ...getCompatibleLegacySummaryRuntimes(platform, arch, AI_MODEL_CATALOG, model.id),
      ];
      assert.ok(runtimes[0], `${where} primary runtime`);
      for (const runtime of runtimes) {
        assert.equal(getSummaryRuntimeById(runtime.id)?.id, runtime.id, `${where} ${runtime.id} registered`);
        assert.ok(runtime.artifacts.length > 0, `${where} ${runtime.id} archives`);
        for (const archive of runtime.artifacts) {
          assert.match(archive.sha256, /^[0-9a-f]{64}$/, `${where} ${archive.fileName}`);
          assert.ok(Number.isSafeInteger(archive.sizeBytes) && archive.sizeBytes > 0, `${where} ${archive.fileName}`);
        }
      }
    }
  }
  // The legacy runtimes these models were installed with stay resolvable.
  for (const [platform, arch] of SUMMARY_PLATFORMS) {
    const ids = getCompatibleLegacySummaryRuntimes(platform, arch, AI_MODEL_CATALOG, 'qwen3.5-4b-q4-k-m').map((r) => r.id);
    assert.ok(ids.includes(SUMMARY_RUNTIME_ARTIFACTS[`${platform}-${arch}`].id), `${platform} Qwen3.5 4B keeps its oldest runtime`);
  }
  for (const [platform, arch] of SUMMARY_PLATFORMS) {
    const ids = getCompatibleLegacySummaryRuntimes(platform, arch, AI_MODEL_CATALOG, 'gemma-4-e4b').map((r) => r.id);
    assert.ok(ids.includes(B13023_SUMMARY_RUNTIME_ARTIFACTS[`${platform}-${arch}`].id), `${platform} Gemma 4 E4B keeps b13023`);
  }
});

test('retired models stay with people who have them and never reach a fresh profile', () => {
  for (const [retiredId, replacementId] of Object.entries(RETIRED_SUMMARY_REPLACEMENTS)) {
    // A fresh or unknown selection never resolves to a retired model.
    assert.equal(resolveModelId('summary', retiredId), DEFAULT_SUMMARY_MODEL_ID, retiredId);
    const fresh = normalizeAiAddonManifest({ features: { summary: { status: 'notConfigured', modelId: retiredId } } });
    assert.equal(fresh.features.summary.modelId, replacementId, `${retiredId} fresh state maps to its replacement`);
    assert.equal(Object.hasOwn(fresh.summaryLibrary.models, retiredId), false);

    // An existing default stays the default, with no silent switch.
    const existing = normalizeAiAddonManifest({
      features: { summary: { status: 'ready', modelId: retiredId } },
      summaryLibrary: {
        defaultModelId: retiredId,
        models: { [retiredId]: { status: 'ready', modelId: retiredId } },
      },
    });
    assert.equal(existing.summaryLibrary.defaultModelId, retiredId);
    assert.equal(existing.features.summary.modelId, retiredId);
    assert.equal(existing.summaryLibrary.models[retiredId].status, 'ready');

    // A broken install is kept too, so its owner can Repair or remove it.
    const broken = normalizeAiAddonManifest({
      summaryLibrary: { defaultModelId: retiredId, models: { [retiredId]: { status: 'error', modelId: retiredId } } },
    });
    assert.equal(broken.summaryLibrary.models[retiredId].status, 'error');
    assert.equal(broken.summaryLibrary.defaultModelId, retiredId);
  }
  assert.equal(getDefaultModelId('summary'), DEFAULT_SUMMARY_MODEL_ID);
  assert.equal(getModelById('summary', DEFAULT_SUMMARY_MODEL_ID).retired, undefined);
  // Every tier still has a model to offer.
  for (const tier of ['compact', 'balanced', 'high-capability']) {
    assert.ok(AI_MODEL_CATALOG.summary.models.some((model) => model.tier === tier), tier);
  }
});

test('every current summary runtime pins its extracted files, including both executables', () => {
  const expected = {
    'win32-x64': { cli: 'llama-cli.exe', server: 'llama-server.exe', archives: 2 },
    'darwin-arm64': { cli: 'llama-b13368/llama-cli', server: 'llama-b13368/llama-server', archives: 1 },
    'linux-x64': { cli: 'llama-b13368/llama-cli', server: 'llama-b13368/llama-server', archives: 2 },
  };
  for (const [platformKey, { cli, server, archives }] of Object.entries(expected)) {
    const runtime = CURRENT_SUMMARY_RUNTIME_ARTIFACTS[platformKey];
    assert.equal(runtime.artifacts.length, archives, platformKey);
    const pins = runtime.artifacts.flatMap((archive) => {
      assert.ok(archive.requiredFiles.length > 0, `${platformKey} ${archive.fileName} has extracted-file pins`);
      return archive.requiredFiles;
    });
    for (const pin of pins) {
      assert.match(pin.sha256, /^[a-f0-9]{64}$/, `${platformKey} ${pin.path}`);
      assert.ok(Number.isSafeInteger(pin.sizeBytes) && pin.sizeBytes > 0, `${platformKey} ${pin.path}`);
    }
    assert.equal(new Set(pins.map((pin) => pin.path)).size, pins.length, `${platformKey} pins are unique`);
    assert.equal(pins.filter((pin) => path.posix.basename(pin.path) === runtime.executableName).length, 1, platformKey);
    assert.ok(pins.some((pin) => pin.path === cli), `${platformKey} pins ${cli}`);
    assert.ok(pins.some((pin) => pin.path === server), `${platformKey} pins ${server}`);
  }
});
