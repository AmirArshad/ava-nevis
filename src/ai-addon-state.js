const fs = require('fs');
const path = require('path');
const { getSummaryLanguagePolicy } = require('./summary-language-policy');

const {
  SPEAKRS_DIARIZATION_ENGINES,
  SPEAKRS_DIARIZATION_MODEL_ID,
  SPEAKRS_MODEL_PACK_REVISION,
  SPEAKRS_MODEL_PACK_REVISION_SHORT,
  SPEAKRS_MODELS_REPO,
  getSpeakrsModelPackArtifact,
} = require('./ai-addon/speakrs-pack-spec');
const { getModelMirror } = require('./ai-addon/model-mirrors');
const {
  DEFAULT_SUMMARY_PROFILE,
  MiB,
  deepFreeze,
  SUMMARY_PROFILES,
  PINNED_LLAMA_CPP_RUNTIME,
  B12631_LLAMA_CPP_RUNTIME,
  B13171_LLAMA_CPP_RUNTIME,
  UNIFIED_LLAMA_CPP_RUNTIME,
  buildSummaryArtifact,
  QWEN_INFERENCE_SAMPLING,
  MINISTRAL3_INFERENCE_SAMPLING,
  INKLING2_INFERENCE_SAMPLING,
  gemmaSummaryModel,
} = require('./ai-addon/catalog/catalog-helpers');
const {
  SUMMARY_RUNTIME_ARTIFACTS,
  B12631_SUMMARY_RUNTIME_ARTIFACTS,
  B13023_LLAMA_CPP_RUNTIME,
  B13023_SUMMARY_RUNTIME_ARTIFACTS,
  SUMMARY_RUNTIME_CUDA13_ARTIFACTS,
  CURRENT_SUMMARY_RUNTIME_ARTIFACTS,
  LEGACY_SUMMARY_RUNTIME_IDS,
  GEMMA_SUMMARY_RUNTIME_ARTIFACTS,
} = require('./ai-addon/catalog/summary-runtime-artifacts');

const SPEAKRS_MODEL_MIRROR = getModelMirror(SPEAKRS_MODELS_REPO, SPEAKRS_MODEL_PACK_REVISION);

const MANIFEST_VERSION = 1;
const DEFAULT_DIARIZATION_MODEL_ID = SPEAKRS_DIARIZATION_MODEL_ID;
const DEFAULT_SUMMARY_MODEL_ID = 'qwen3.5-9b-q4-k-m';
const DIARIZATION_ENGINE_SET = new Set(SPEAKRS_DIARIZATION_ENGINES);

const AI_ADDON_STATUS_STATES = Object.freeze([
  'notConfigured',
  'needsAccount',
  'downloading',
  'validating',
  'ready',
  'error',
  'unsupported',
]);

const STATUS_SET = new Set(AI_ADDON_STATUS_STATES);

const SUMMARY_PROFILE_IDS = new Set(SUMMARY_PROFILES.map((profile) => profile.id));

const RETIRED_SUMMARY_MODELS = deepFreeze([
  {
    id: 'bonsai-2-27b-q2-0',
    label: 'Bonsai 2 27B',
    description: '27B-class ternary model packed into a 12 GB GPU footprint with a compact 32k context cache.',
    retired: true,
    replacedByModelId: 'bonsai-2.5-27b-q2-0',
    replacedByLabel: 'Bonsai 2.5 27B',
    tier: 'balanced',
    memoryGuidance: { gpu: 12, unified: 16, minLinuxCudaRuntimeBytes: 9306 * MiB },
    family: 'Bonsai 2',
    runtime: 'llama.cpp',
    runtimeCatalog: 'b13023',
    inference: {
      contextTokens: 32768,
      family: 'qwen',
      promptFormat: 'chatml',
      architecture: 'qwen35',
      disableThinking: true,
      singleTurnOnly: true,
      reasoningEffort: 'none',
      reasoningBudget: 0,
      sampling: QWEN_INFERENCE_SAMPLING,
    },
    artifact: buildSummaryArtifact({
      modelId: 'bonsai-2-27b-q2-0',
      label: 'Bonsai 2 27B Q2_0 GGUF',
      runtimeArchitecture: 'qwen35',
      runtimeCatalog: 'b13023',
    }),
    profiles: SUMMARY_PROFILES.map((profile) => profile.id),
  },
  {
    id: 'qwen3.5-4b-q4-k-m',
    label: 'Qwen3.5 4B',
    description: 'Uses less memory for quick recaps and simple questions.',
    retired: true,
    replacedByModelId: 'bonsai-2-9b-q2-0',
    replacedByLabel: 'Bonsai 2 9B',
    tier: 'compact',
    memoryGuidance: { gpu: 6, unified: 8 },
    family: 'Qwen3.5',
    runtime: 'llama.cpp',
    runtimeCatalog: 'b13023',
    inference: {
      contextTokens: 32768,
      family: 'qwen',
      promptFormat: 'chatml',
      runtime: 'llama.cpp',
      architecture: 'qwen35',
      disableThinking: true,
      structuredOutput: 'json',
      windowsAcceleration: 'cuda',
      macosAcceleration: 'metal',
      sampling: QWEN_INFERENCE_SAMPLING,
    },
    artifact: buildSummaryArtifact({
      modelId: 'qwen3.5-4b-q4-k-m',
      label: 'Qwen3.5 4B Q4_K_M GGUF',
      runtimeArchitecture: 'qwen35',
      runtimeCatalog: 'b13023',
    }),
    profiles: SUMMARY_PROFILES.map((profile) => profile.id),
  },
  {
    id: 'ministral-3-14b',
    label: 'Ministral 3 14B',
    description: 'Fast non-reasoning 14B instruction model for crisp answers and recaps.',
    retired: true,
    replacedByModelId: 'bonsai-2.5-27b-q2-0',
    replacedByLabel: 'Bonsai 2.5 27B',
    tier: 'balanced',
    memoryGuidance: { gpu: 16, unified: 24 },
    family: 'Ministral 3',
    runtime: 'llama.cpp',
    runtimeCatalog: 'b13023',
    inference: {
      contextTokens: 32768,
      family: 'mistral',
      promptFormat: 'mistral',
      architecture: 'mistral3',
      disableThinking: true,
      singleTurnOnly: true,
      sampling: MINISTRAL3_INFERENCE_SAMPLING,
    },
    artifact: buildSummaryArtifact({
      modelId: 'ministral-3-14b',
      label: 'Ministral 3 14B Q4_K_M GGUF',
      runtimeArchitecture: 'mistral3',
      runtimeCatalog: 'b13023',
    }),
    profiles: SUMMARY_PROFILES.map((profile) => profile.id),
  },
  {
    id: 'qwen3.8-27b',
    label: 'Qwen 3.8 27B',
    description: 'High-capability 27B hybrid-attention model for demanding analysis on workstation hardware.',
    retired: true,
    replacedByModelId: 'qwen4-35b-a3b',
    replacedByLabel: 'Qwen 4 35B-A3B',
    tier: 'high-capability',
    memoryGuidance: { gpu: 24, unified: 32 },
    family: 'Qwen3.8',
    runtime: 'llama.cpp',
    runtimeCatalog: 'b13023',
    inference: {
      contextTokens: 32768,
      family: 'qwen',
      promptFormat: 'chatml',
      architecture: 'qwen38',
      disableThinking: true,
      singleTurnOnly: true,
      reasoningEffort: 'none',
      reasoningBudget: 0,
      sampling: QWEN_INFERENCE_SAMPLING,
    },
    artifact: buildSummaryArtifact({
      modelId: 'qwen3.8-27b',
      label: 'Qwen 3.8 27B UD-Q4_K_M GGUF',
      runtimeArchitecture: 'qwen38',
      runtimeCatalog: 'b13023',
    }),
    profiles: SUMMARY_PROFILES.map((profile) => profile.id),
  },
  {
    ...gemmaSummaryModel('gemma-4-e4b', 'Gemma 4 E4B', 'An option for follow-up questions about details across recordings.', { gpu: 8, unified: 16, minRuntimeBytes: 5331582976 }, { tier: 'balanced', runtimeCatalog: 'gemma' }),
    retired: true,
    replacedByModelId: 'qwen3.5-9b-q4-k-m',
    replacedByLabel: 'Qwen3.5 9B',
  },
]);

const AI_MODEL_CATALOG = deepFreeze({
  version: 1,
  diarization: {
    defaultModelId: DEFAULT_DIARIZATION_MODEL_ID,
    models: [
      {
        id: SPEAKRS_DIARIZATION_MODEL_ID,
        engine: 'speakrs',
        label: 'Speaker Identification (speakrs)',
        provider: 'huggingface',
        license: 'MIT + CC-BY-4.0 + Apache-2.0 (see pack ATTRIBUTION.md)',
        licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
        licenseUrls: {
          attribution: `https://huggingface.co/${SPEAKRS_MODEL_MIRROR.repository}/blob/${SPEAKRS_MODEL_MIRROR.revision}/ATTRIBUTION.md`,
          embeddingAndPlda: 'https://creativecommons.org/licenses/by/4.0/',
          speakrs: 'https://github.com/avencera/speakrs/blob/v0.8.1/LICENSE',
        },
        gated: false,
        tokenRequired: false,
        termsRequired: false,
        runtime: {
          type: 'native-cli',
          executableName: 'speakrs-cli',
          modeByPlatform: {
            'win32-x64': 'cuda',
            'darwin-arm64': 'coreml',
            'linux-x64': 'cuda',
          },
        },
        packRevision: SPEAKRS_MODEL_PACK_REVISION,
        packRevisionShort: SPEAKRS_MODEL_PACK_REVISION_SHORT,
        sourceRepo: SPEAKRS_MODELS_REPO,
        packArtifacts: {
          'win32-x64': [
            {
              ...getSpeakrsModelPackArtifact('win32-x64'),
            },
          ],
          'darwin-arm64': [
            {
              ...getSpeakrsModelPackArtifact('darwin-arm64'),
            },
          ],
          'linux-x64': [
            {
              ...getSpeakrsModelPackArtifact('linux-x64'),
            },
          ],
        },
        supportedPlatforms: {
          win32: { acceleration: 'cuda', status: 'enabled' },
          darwin: { acceleration: 'coreml', arch: 'arm64', status: 'enabled' },
          linux: { acceleration: 'cuda', arch: 'x64', status: 'enabled' },
        },
      },
    ],
  },
  summary: {
    defaultModelId: DEFAULT_SUMMARY_MODEL_ID,
    runtimeArtifacts: SUMMARY_RUNTIME_ARTIFACTS,
    gemmaRuntimeArtifacts: GEMMA_SUMMARY_RUNTIME_ARTIFACTS,
    b12631RuntimeArtifacts: B12631_SUMMARY_RUNTIME_ARTIFACTS,
    b13023RuntimeArtifacts: B13023_SUMMARY_RUNTIME_ARTIFACTS,
    cuda13RuntimeArtifacts: SUMMARY_RUNTIME_CUDA13_ARTIFACTS,
    currentRuntimeArtifacts: CURRENT_SUMMARY_RUNTIME_ARTIFACTS,
    retiredModels: RETIRED_SUMMARY_MODELS,
    models: [
      {
        id: DEFAULT_SUMMARY_MODEL_ID,
        label: 'Qwen3.5 9B',
        description: 'Balanced choice for everyday questions and summaries.',
        tier: 'balanced',
        memoryGuidance: { gpu: 8, unified: 16 },
        family: 'Qwen3.5',
        runtime: 'llama.cpp',
        runtimeCatalog: 'b13023',
        role: 'default',
        inference: {
          contextTokens: 32768,
          family: 'qwen',
          promptFormat: 'chatml',
          runtime: 'llama.cpp',
          architecture: 'qwen35',
          disableThinking: true,
          structuredOutput: 'json',
          windowsAcceleration: 'cuda',
          macosAcceleration: 'metal',
          sampling: QWEN_INFERENCE_SAMPLING,
        },
        artifact: buildSummaryArtifact({
          modelId: DEFAULT_SUMMARY_MODEL_ID,
          label: 'Qwen3.5 9B Q4_K_M GGUF',
          runtimeArchitecture: 'qwen35',
          runtimeCatalog: 'b13023',
        }),
        profiles: SUMMARY_PROFILES.map((profile) => profile.id),
      },
      {
        id: 'bonsai-2-9b-q2-0',
        label: 'Bonsai 2 9B',
        description: 'Compact ternary 9B model for quick questions on lower-memory devices.',
        tier: 'compact',
        memoryGuidance: { gpu: 6, unified: 8, minLinuxCudaRuntimeBytes: 3429 * MiB },
        family: 'Bonsai 2',
        runtime: 'llama.cpp',
        runtimeCatalog: 'b13023',
        inference: {
          contextTokens: 32768,
          family: 'qwen',
          promptFormat: 'chatml',
          architecture: 'qwen35',
          disableThinking: true,
          singleTurnOnly: true,
          reasoningEffort: 'none',
          reasoningBudget: 0,
          sampling: QWEN_INFERENCE_SAMPLING,
        },
        artifact: buildSummaryArtifact({
          modelId: 'bonsai-2-9b-q2-0',
          label: 'Bonsai 2 9B Q2_0 GGUF',
          runtimeArchitecture: 'qwen35',
          runtimeCatalog: 'b13023',
        }),
        profiles: SUMMARY_PROFILES.map((profile) => profile.id),
      },
      gemmaSummaryModel('gemma-4-12b', 'Gemma 4 12B', 'An option for pulling together themes and decisions from longer recordings.', { gpu: 12, unified: 16, minRuntimeBytes: 8409792512 }, { tier: 'balanced', runtimeCatalog: 'gemma' }),
      {
        id: 'bonsai-2.5-27b-q2-0',
        label: 'Bonsai 2.5 27B',
        description: 'Ternary 27B model for more involved questions and longer recordings.',
        tier: 'balanced',
        memoryGuidance: { gpu: 12, unified: 16, minRuntimeBytes: 10332700672, minLinuxCudaRuntimeBytes: 9550 * MiB },
        family: 'Bonsai 2.5',
        runtime: 'llama.cpp',
        runtimeCatalog: 'b13023',
        inference: {
          contextTokens: 32768,
          family: 'qwen',
          promptFormat: 'chatml',
          architecture: 'qwen35',
          disableThinking: true,
          singleTurnOnly: true,
          reasoningEffort: 'none',
          reasoningBudget: 0,
          sampling: QWEN_INFERENCE_SAMPLING,
        },
        artifact: buildSummaryArtifact({
          modelId: 'bonsai-2.5-27b-q2-0',
          label: 'Bonsai 2.5 27B Q2_0 GGUF',
          runtimeArchitecture: 'qwen35',
          runtimeCatalog: 'b13023',
        }),
        profiles: SUMMARY_PROFILES.map((profile) => profile.id),
      },
      gemmaSummaryModel('gemma-4-26b-a4b', 'Gemma 4 26B-A4B', 'Mixture-of-experts model with fast 4B-active decode for deeper cross-recording questions.', { gpu: 16, unified: 24 }, { tier: 'high-capability', runtimeCatalog: 'b13023' }),
      {
        id: 'qwen4-35b-a3b',
        label: 'Qwen 4 35B-A3B',
        description: 'Mixture-of-experts model with fast 3B-active decode and lazy-loaded n-gram memory for complex analysis.',
        tier: 'high-capability',
        memoryGuidance: { gpu: 24, unified: 32, minRuntimeBytes: 13399490560, residentWeightBytes: 11876524128 },
        family: 'Qwen4',
        runtime: 'llama.cpp',
        runtimeCatalog: 'b13023',
        inference: {
          contextTokens: 32768,
          family: 'qwen',
          promptFormat: 'chatml',
          architecture: 'qwen4exp',
          disableThinking: true,
          singleTurnOnly: true,
          reasoningBudget: 0,
          lazyMode: 'auto',
          sampling: QWEN_INFERENCE_SAMPLING,
        },
        artifact: buildSummaryArtifact({
          modelId: 'qwen4-35b-a3b',
          label: 'Qwen 4 35B-A3B UD-IQ2_XXS GGUF',
          runtimeArchitecture: 'qwen4exp',
          runtimeCatalog: 'b13023',
        }),
        profiles: SUMMARY_PROFILES.map((profile) => profile.id),
      },
      {
        id: 'inkling-2-mini',
        label: 'Inkling 2 Mini',
        description: 'Intended for longer, more involved questions on high-memory devices.',
        tier: 'high-capability',
        memoryGuidance: { gpu: 24, unified: 32, minRuntimeBytes: 19217088512 },
        family: 'Inkling 2',
        runtime: 'llama.cpp',
        runtimeCatalog: 'b13023',
        inference: {
          contextTokens: 32768,
          family: 'inkling',
          promptFormat: 'chatml',
          disableThinking: false,
          singleTurnOnly: true,
          reasoningEffort: 'minimal',
          reasoningBudget: 256,
          sampling: INKLING2_INFERENCE_SAMPLING,
        },
        artifact: buildSummaryArtifact({ modelId: 'inkling-2-mini', label: 'Inkling 2 Mini', runtimeArchitecture: 'inkling2_loop', runtimeCatalog: 'b13023' }),
        profiles: SUMMARY_PROFILES.map((profile) => profile.id),
      },
    ],
  },
});

const CURATED_AI_MODELS = AI_MODEL_CATALOG;

function getModelList(feature, catalog = AI_MODEL_CATALOG) {
  const featureCatalog = catalog && catalog[feature];
  return Array.isArray(featureCatalog && featureCatalog.models) ? featureCatalog.models : [];
}

function getDefaultModelId(feature, catalog = AI_MODEL_CATALOG) {
  const featureCatalog = catalog && catalog[feature];
  const configuredDefault = featureCatalog && featureCatalog.defaultModelId;
  const models = getModelList(feature, catalog);

  if (configuredDefault && models.some((model) => model.id === configuredDefault)) {
    return configuredDefault;
  }

  return models[0] ? models[0].id : null;
}

function getModelById(feature, modelId, catalog = AI_MODEL_CATALOG) {
  return getModelList(feature, catalog).find((model) => model.id === modelId) || null;
}

function getRetiredSummaryModelList(catalog = AI_MODEL_CATALOG) {
  const retired = catalog && catalog.summary && catalog.summary.retiredModels;
  return Array.isArray(retired) ? retired : [];
}

function getRetiredSummaryModelById(modelId, catalog = AI_MODEL_CATALOG) {
  const requested = typeof modelId === 'string' ? modelId.trim() : '';
  if (!requested) {
    return null;
  }
  return getRetiredSummaryModelList(catalog).find((model) => model.id === requested) || null;
}

function getKnownSummaryModelById(modelId, catalog = AI_MODEL_CATALOG) {
  return getModelById('summary', modelId, catalog) || getRetiredSummaryModelById(modelId, catalog);
}

function getDiarizationModelRef(modelId, catalog = AI_MODEL_CATALOG) {
  const resolvedModelId = resolveModelId('diarization', modelId, catalog);
  const model = getModelById('diarization', resolvedModelId, catalog);
  if (!model || !model.runtime) {
    return null;
  }
  if (model.runtime.modelRef) {
    return model.runtime.modelRef;
  }
  if (model.runtime.type === 'native-cli') {
    return resolvedModelId;
  }
  return null;
}

function getSpeakrsModelFromCatalog(catalog = AI_MODEL_CATALOG) {
  return getModelById('diarization', SPEAKRS_DIARIZATION_MODEL_ID, catalog)
    || getModelList('diarization', catalog).find((model) => model.engine === 'speakrs' || model.runtime?.type === 'native-cli')
    || null;
}

function getSpeakrsSetupArtifactsForPlatform(platform = process.platform, arch = process.arch, catalog = AI_MODEL_CATALOG) {
  const model = getSpeakrsModelFromCatalog(catalog);
  if (!model) {
    return null;
  }
  const key = `${platform}-${arch}`;
  const packEntries = Array.isArray(model.packArtifacts && model.packArtifacts[key])
    ? model.packArtifacts[key]
    : [];
  const modelPack = packEntries.find((entry) => entry.kind === 'model-pack') || null;
  const modelFiles = Array.isArray(modelPack?.requiredFiles)
    ? modelPack.requiredFiles.map((file) => ({ ...file }))
    : [];
  const runtimeArtifacts = packEntries
    .filter((entry) => entry && entry.kind && entry.kind !== 'model-pack')
    .map((entry) => ({
      ...entry,
      keepFileNames: Array.isArray(entry.keepFileNames) ? [...entry.keepFileNames] : [],
    }));

  return {
    modelId: model.id,
    engine: 'speakrs',
    revision: model.packRevision || SPEAKRS_MODEL_PACK_REVISION,
    runtime: model.runtime ? { ...model.runtime, modeByPlatform: { ...(model.runtime.modeByPlatform || {}) } } : null,
    modelPack: modelPack ? {
      ...modelPack,
      requiredFiles: modelFiles.map((file) => ({ ...file })),
    } : null,
    modelFiles,
    runtimeArtifacts,
    packEntries: packEntries.map((entry) => ({ ...entry })),
  };
}

function getSummaryArtifactForPlatform(modelId, platform = process.platform, arch = process.arch, catalog = AI_MODEL_CATALOG) {
  const requested = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : null;
  const retiredModel = requested ? getRetiredSummaryModelById(requested, catalog) : null;
  const resolvedModelId = retiredModel ? retiredModel.id : resolveModelId('summary', modelId, catalog);
  const model = retiredModel || getModelById('summary', resolvedModelId, catalog);
  const artifact = model && model.artifact;
  const platformKey = `${platform}-${arch}`;
  const platformArtifact = artifact && artifact.platformArtifacts && artifact.platformArtifacts[platformKey];

  if (!model || !artifact || !platformArtifact || (model.supportedPlatforms && model.supportedPlatforms[platform]?.status !== 'enabled')) {
    return null;
  }

  const selectedRuntime = catalog.summary.currentRuntimeArtifacts?.[platformKey]
    || catalog.summary.cuda13RuntimeArtifacts?.[platformKey]
    || (model.runtimeCatalog === 'gemma' && catalog.summary.gemmaRuntimeArtifacts?.[platformKey])
    || (model.runtimeCatalog === 'b13023' && catalog.summary.b13023RuntimeArtifacts?.[platformKey])
    || (model.runtimeCatalog === 'b12631' && catalog.summary.b12631RuntimeArtifacts?.[platformKey]);
  const llamaCpp = selectedRuntime ? {
    runtime: selectedRuntime.runtime,
    version: selectedRuntime.version,
    repository: selectedRuntime.repository,
    commit: selectedRuntime.commit,
    releaseUrl: selectedRuntime.releaseUrl,
    validationStatus: selectedRuntime.validationStatus,
  } : artifact.llamaCpp || null;

  const rawFiles = Array.isArray(platformArtifact.files) && platformArtifact.files.length > 0
    ? platformArtifact.files
    : (Array.isArray(artifact.files) && artifact.files.length > 0 ? artifact.files : null);

  return {
    modelId: model.id,
    modelLabel: model.label,
    format: artifact.format,
    distribution: artifact.distribution,
    fileName: platformArtifact.fileName || artifact.fileName,
    sha256: platformArtifact.sha256 || artifact.sha256 || null,
    downloadUrl: platformArtifact.downloadUrl || null,
    estimatedSizeBytes: artifact.estimatedSizeBytes || null,
    ...(rawFiles ? { files: rawFiles.map((file) => ({ ...file })) } : {}),
    source: platformArtifact.source || artifact.source || null,
    validationStatus: platformArtifact.validationStatus || artifact.validationStatus || null,
    llamaCpp,
    platform: platformArtifact.platform || platform,
    arch: platformArtifact.arch || arch,
    acceleration: platformArtifact.acceleration || null,
    runtime: platformArtifact.runtime || model.runtime || null,
    runtimeArchitecture: platformArtifact.runtimeArchitecture || model.inference?.architecture || null,
    inference: model.inference ? { ...model.inference } : null,
    artifactId: platformArtifact.id || `${model.id}-${platformKey}`,
    label: platformArtifact.label || model.label,
  };
}

function cloneSummaryRuntimeArtifact(runtimeArtifact) {
  if (!runtimeArtifact) {
    return null;
  }

  return {
    ...runtimeArtifact,
    artifacts: Array.isArray(runtimeArtifact.artifacts)
      ? runtimeArtifact.artifacts.map((artifact) => ({ ...artifact }))
      : [],
  };
}

// The per-model builds pinned before every model shared one current build: CUDA 12
// on Windows and Linux, Metal on macOS. They are never offered for a new install;
// an existing install keeps working until Repair (see getCompatibleLegacySummaryRuntimes).
function getPreviousSummaryRuntimeArtifact(platformKey, catalog, model) {
  let runtimeArtifacts = catalog?.summary?.runtimeArtifacts || SUMMARY_RUNTIME_ARTIFACTS;
  if (model?.runtimeCatalog === 'gemma') {
    runtimeArtifacts = catalog.summary.gemmaRuntimeArtifacts;
  } else if (model?.runtimeCatalog === 'b13023') {
    runtimeArtifacts = catalog.summary.b13023RuntimeArtifacts;
  } else if (model?.runtimeCatalog === 'b12631') {
    runtimeArtifacts = catalog.summary.b12631RuntimeArtifacts;
  }
  return runtimeArtifacts?.[platformKey] || null;
}

function getSummaryRuntimeCudaMajor(runtimeArtifact) {
  if (!runtimeArtifact || runtimeArtifact.acceleration !== 'cuda') {
    return null;
  }
  const declared = Number(runtimeArtifact.cudaMajor);
  if (declared === 12 || declared === 13) {
    return declared;
  }
  const match = /-cuda-(\d+)\./.exec(String(runtimeArtifact.id || ''));
  return match ? Number(match[1]) : null;
}

function isLegacyCuda12SummaryRuntime(runtimeArtifact) {
  return getSummaryRuntimeCudaMajor(runtimeArtifact) === 12;
}

function getSummaryRuntimeArtifactForPlatform(
  platform = process.platform,
  arch = process.arch,
  catalog = AI_MODEL_CATALOG,
  modelId,
) {
  const model = modelId && getKnownSummaryModelById(modelId, catalog);
  if (model?.supportedPlatforms && model.supportedPlatforms[platform]?.status !== 'enabled') return null;
  const platformKey = `${platform}-${arch}`;
  // New installs always get the current build, whatever the model. On Windows
  // and Linux that is always CUDA 13 (Decision C1).
  const currentRuntime = catalog?.summary?.currentRuntimeArtifacts?.[platformKey];
  if (currentRuntime) {
    return cloneSummaryRuntimeArtifact(currentRuntime);
  }
  return cloneSummaryRuntimeArtifact(getPreviousSummaryRuntimeArtifact(platformKey, catalog, model));
}

function getSummaryRuntimeArtifactsForPlatform(
  platform = process.platform,
  arch = process.arch,
  catalog = AI_MODEL_CATALOG,
  modelId = null,
) {
  const primary = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, modelId);
  return primary ? [primary] : [];
}

function getCompatibleLegacySummaryRuntimes(
  platform = process.platform,
  arch = process.arch,
  catalog = AI_MODEL_CATALOG,
  modelId = null,
) {
  const model = modelId ? getKnownSummaryModelById(modelId, catalog) : null;
  if (!model) {
    return [];
  }
  const platformKey = `${platform}-${arch}`;
  const primary = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, modelId);
  if (!primary) {
    return [];
  }
  const results = [];
  const seen = new Set([primary.id]);
  const pushUnique = (entry) => {
    if (entry && entry.id && !seen.has(entry.id)) {
      seen.add(entry.id);
      results.push(cloneSummaryRuntimeArtifact(entry));
    }
  };
  // Legacy runtime continuity, newest first: the b13023 builds from v0.5.0
  // (CUDA 13.5, Metal), then the Windows/Linux CUDA 12 builds used before H-6 and
  // the macOS b9173/b12631 Metal builds. All keep working until Repair
  // (runtimeOutdated). Models requiring b13023+ features (qwen4exp / lazyMode)
  // never fall back to b12631.
  pushUnique(catalog?.summary?.cuda13RuntimeArtifacts?.[platformKey]);
  pushUnique(getPreviousSummaryRuntimeArtifact(platformKey, catalog, model));
  if (
    (model.runtimeCatalog === 'b13023' || model.runtimeCatalog === 'gemma')
    && model.inference?.architecture !== 'qwen4exp'
    && !model.inference?.lazyMode
  ) {
    pushUnique(catalog?.summary?.b12631RuntimeArtifacts?.[platformKey]);
  }
  if (model.family === 'Qwen3.5') {
    pushUnique(catalog?.summary?.runtimeArtifacts?.[platformKey]);
  }
  return results;
}

function getSummaryRuntimeById(runtimeId, catalog = AI_MODEL_CATALOG) {
  const requested = typeof runtimeId === 'string' ? runtimeId.trim() : '';
  if (!requested) {
    return null;
  }
  const summaryCatalog = catalog?.summary || AI_MODEL_CATALOG.summary;
  const maps = [
    summaryCatalog?.currentRuntimeArtifacts,
    summaryCatalog?.b13023RuntimeArtifacts,
    summaryCatalog?.cuda13RuntimeArtifacts,
    summaryCatalog?.gemmaRuntimeArtifacts,
    summaryCatalog?.b12631RuntimeArtifacts,
    summaryCatalog?.runtimeArtifacts,
  ];
  for (const runtimeMap of maps) {
    if (!runtimeMap || typeof runtimeMap !== 'object') {
      continue;
    }
    for (const candidate of Object.values(runtimeMap)) {
      if (candidate && candidate.id === requested) {
        return cloneSummaryRuntimeArtifact(candidate);
      }
    }
  }
  return null;
}

function resolveModelId(feature, requestedModelId, catalog = AI_MODEL_CATALOG) {
  const requested = typeof requestedModelId === 'string' && requestedModelId.trim()
    ? requestedModelId.trim()
    : null;

  if (requested && getModelById(feature, requested, catalog)) {
    return requested;
  }

  return getDefaultModelId(feature, catalog);
}

function asPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normalizeStatus(value, fallback = 'notConfigured') {
  return STATUS_SET.has(value) ? value : fallback;
}

function normalizeNullableString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeLastValidation(value) {
  const validation = asPlainObject(value);

  return {
    status: normalizeStatus(validation.status),
    checkedAt: normalizeNullableString(validation.checkedAt),
    message: normalizeNullableString(validation.message),
  };
}

function normalizeSpeakerCount(value) {
  if (value === 'auto' || value === undefined || value === null || value === '') {
    return 'auto';
  }

  const count = Number(value);
  return Number.isInteger(count) && count >= 2 && count <= 10 ? count : 'auto';
}

function normalizeSummaryProfile(value) {
  return SUMMARY_PROFILE_IDS.has(value) ? value : DEFAULT_SUMMARY_PROFILE;
}

function getCatalogDiarizationEngine(model) {
  if (!model) {
    return null;
  }
  if (DIARIZATION_ENGINE_SET.has(model.engine)) {
    return model.engine;
  }
  if (model.runtime?.type === 'native-cli') {
    return 'speakrs';
  }
  return null;
}

function getDiarizationModelForEngine(engine, catalog = AI_MODEL_CATALOG) {
  return getModelList('diarization', catalog)
    .find((model) => getCatalogDiarizationEngine(model) === engine) || null;
}

function isLegacyPyannoteDiarizationState(state) {
  const requestedEngine = typeof state.engine === 'string' ? state.engine.trim().toLowerCase() : '';
  const requestedModelId = typeof state.modelId === 'string' ? state.modelId.trim().toLowerCase() : '';
  return requestedEngine === 'pyannote'
    || requestedModelId.startsWith('pyannote/')
    || state.status === 'needsAccount';
}

function normalizeDiarizationSelection(state, catalog = AI_MODEL_CATALOG) {
  const requestedEngine = typeof state.engine === 'string' ? state.engine.trim().toLowerCase() : '';
  const requestedModelId = typeof state.modelId === 'string' && state.modelId.trim()
    ? state.modelId.trim()
    : null;
  const requestedModel = requestedModelId
    ? getModelById('diarization', requestedModelId, catalog)
    : null;
  const requestedModelEngine = getCatalogDiarizationEngine(requestedModel);
  const hasRequestedEngine = DIARIZATION_ENGINE_SET.has(requestedEngine)
    && Boolean(getDiarizationModelForEngine(requestedEngine, catalog));

  if (hasRequestedEngine) {
    return {
      engine: requestedEngine,
      modelId: requestedModel && requestedModelEngine === requestedEngine
        ? requestedModel.id
        : getDiarizationModelForEngine(requestedEngine, catalog).id,
    };
  }
  if (requestedModel && requestedModelEngine) {
    return { engine: requestedModelEngine, modelId: requestedModel.id };
  }

  const defaultModelId = getDefaultModelId('diarization', catalog);
  const defaultModel = getModelById('diarization', defaultModelId, catalog)
    || getModelList('diarization', catalog)[0]
    || null;
  const defaultEngine = getCatalogDiarizationEngine(defaultModel) || 'speakrs';
  return {
    engine: defaultEngine,
    modelId: defaultModel?.id || defaultModelId,
  };
}

function normalizeDiarizationState(value, catalog = AI_MODEL_CATALOG) {
  const state = asPlainObject(value);
  const selection = normalizeDiarizationSelection(state, catalog);

  // Legacy upgrade: any manifest persisted with the retired pyannote engine or
  // model normalizes cleanly to unconfigured Speakrs across every platform.
  if (isLegacyPyannoteDiarizationState(state)) {
    return {
      status: 'notConfigured',
      engine: 'speakrs',
      modelId: selection.modelId,
      speakerCount: 'auto',
      lastValidation: normalizeLastValidation(null),
      error: null,
    };
  }

  return {
    status: normalizeStatus(state.status),
    engine: selection.engine,
    modelId: selection.modelId,
    speakerCount: normalizeSpeakerCount(state.speakerCount),
    ...(typeof state.speakrsInstallId === 'string' && /^[0-9a-f]{32}$/.test(state.speakrsInstallId)
      ? { speakrsInstallId: state.speakrsInstallId }
      : {}),
    lastValidation: normalizeLastValidation(state.lastValidation),
    error: normalizeNullableString(state.error),
  };
}

function normalizeSummaryState(value, catalog = AI_MODEL_CATALOG) {
  const state = asPlainObject(value);
  const status = normalizeStatus(state.status);
  const requested = typeof state.modelId === 'string' && state.modelId.trim() ? state.modelId.trim() : null;
  const retired = requested ? getRetiredSummaryModelById(requested, catalog) : null;
  const keepRetired = Boolean(retired && (status !== 'notConfigured' || state.removalPending === true));
  const modelId = keepRetired
    ? retired.id
    : resolveModelId('summary', retired ? retired.replacedByModelId : state.modelId, catalog);

  return {
    status,
    modelId,
    artifactId: normalizeNullableString(state.artifactId),
    profile: normalizeSummaryProfile(state.profile),
    lastValidation: normalizeLastValidation(state.lastValidation),
    error: normalizeNullableString(state.error),
    ...(state.removalPending === true ? { removalPending: true, replacementModelId: normalizeNullableString(state.replacementModelId) } : {}),
  };
}

function normalizeAiAddonManifest(value = {}, catalog = AI_MODEL_CATALOG) {
  const manifest = asPlainObject(value);
  const features = asPlainObject(manifest.features);

  const summary = normalizeSummaryState(features.summary || manifest.summary, catalog);
  const sourceLibrary = asPlainObject(manifest.summaryLibrary);
  const sourceModels = asPlainObject(sourceLibrary.models);
  const models = {};
  for (const model of getModelList('summary', catalog)) {
    if (sourceModels[model.id]) models[model.id] = normalizeSummaryState(sourceModels[model.id], catalog);
  }
  for (const retired of getRetiredSummaryModelList(catalog)) {
    const entry = sourceModels[retired.id];
    if (entry && (normalizeStatus(entry.status) !== 'notConfigured' || entry.removalPending === true)) {
      models[retired.id] = normalizeSummaryState({ ...entry, modelId: retired.id }, catalog);
    }
  }
  // A legacy ready installation remains available without downloading it again.
  if (!Object.hasOwn(manifest, 'summaryLibrary') && summary.status === 'ready') models[summary.modelId] = summary;
  const requestedDefault = normalizeNullableString(sourceLibrary.defaultModelId);
  const defaultModelId = requestedDefault && models[requestedDefault] ? requestedDefault
    : (!Object.hasOwn(manifest, 'summaryLibrary') && summary.status === 'ready' ? summary.modelId : null);
  const syncedSummary = defaultModelId && models[defaultModelId]
    ? { ...models[defaultModelId], profile: models[defaultModelId].profile || summary.profile }
    : summary;
  return {
    manifestVersion: MANIFEST_VERSION,
    features: {
      diarization: normalizeDiarizationState(features.diarization || manifest.diarization, catalog),
      summary: syncedSummary,
    },
    summaryLibrary: { defaultModelId, models },
  };
}

function getAiAddonPaths(userDataDir) {
  const rootDir = path.join(String(userDataDir || ''), 'ai-addons');
  const modelCacheDir = path.join(rootDir, 'models');
  const dependencyCacheDir = path.join(rootDir, 'dependencies');

  return {
    rootDir,
    manifestPath: path.join(rootDir, 'manifest.json'),
    modelCacheDir,
    dependencyCacheDir,
    diarizationModelCacheDir: path.join(modelCacheDir, 'diarization'),
    diarizationDependencyCacheDir: path.join(dependencyCacheDir, 'diarization'),
    speakrsModelCacheDir: path.join(modelCacheDir, 'diarization', 'speakrs'),
    speakrsOrtRuntimeDir: path.join(rootDir, 'runtimes', 'speakrs-ort'),
    summaryModelCacheDir: path.join(modelCacheDir, 'summary'),
  };
}

const LINUX_DIARIZATION_UNAVAILABLE_REASON = 'Speaker Identification on Linux requires an NVIDIA GPU (x86_64, Turing or newer) and the NVIDIA driver. CPU mode is not supported.';
const LINUX_SUMMARY_UNAVAILABLE_REASON = 'Summaries & Chat on Linux need an NVIDIA GPU (x86_64, Turing or newer) with a driver that supports CUDA 13. CPU and cloud modes are not supported.';
// A Summaries & Chat install made before H-6 still runs its CUDA 12 build with
// the managed CUDA 12 admission it always had, until the user runs Repair.
// AvaNevis no longer installs or repairs that managed tree (H-7).
const LINUX_LEGACY_SUMMARY_UNAVAILABLE_REASON = 'This Summaries & Chat install uses the older CUDA 12 runtime from an earlier AvaNevis version, which is no longer installed or repaired. Run Repair to move it to CUDA 13. CPU and cloud modes are not supported.';

// Since H-7 Linux Speaker ID needs only an NVIDIA GPU and driver: speakrs 0.8.1
// loads nothing but the driver's libcuda.so.1. `gpuStatus` is the Linux
// nvidia-smi reading shared with Summaries & Chat (`summaryCudaStatus`).
function getLinuxSpeakrsUnavailableReason({ arch, gpuStatus } = {}) {
  if (arch !== 'x64') {
    return LINUX_DIARIZATION_UNAVAILABLE_REASON;
  }
  const { evaluateLinuxSpeakrsGpuStatus } = require('./main-process/linux-summary-cuda');
  const speakrsStatus = evaluateLinuxSpeakrsGpuStatus(gpuStatus);
  if (speakrsStatus.statusCode === 'ready') {
    return null;
  }
  if (speakrsStatus.statusCode === 'notChecked' && !(gpuStatus && gpuStatus.error)) {
    return LINUX_DIARIZATION_UNAVAILABLE_REASON;
  }
  const detail = String(speakrsStatus.error || speakrsStatus.statusCode).trim();
  return `Speaker Identification on Linux requires an NVIDIA GPU and driver. ${detail} CPU mode is not supported.`;
}

function isStoreDistributionOption(options) {
  if (!options || typeof options !== 'object') {
    return false;
  }
  if (options.isStoreBuild === true) {
    return true;
  }
  const dist = typeof options.distributionMode === 'function'
    ? options.distributionMode()
    : options.distributionMode;
  return Boolean(
    dist
    && typeof dist === 'object'
    && (dist.isStoreBuild === true || dist.distributionMode === 'store' || dist.allowsRuntimeCodeDownload === false),
  );
}

function getDiarizationAvailability(platform, arch, options = {}) {
  if (platform === 'win32' && arch === 'x64') {
    const cudaStatus = options && options.cudaStatus;
    const isStore = isStoreDistributionOption(options);
    if (isStore || (cudaStatus && cudaStatus.windowsCudaMode === 'system')) {
      // Cold-cache fail-closed preflight (H-8): before the first Windows Store
      // system CUDA scan resolves (or after a failed scan clears the cache),
      // never bypass Store readiness.
      if (!cudaStatus || !cudaStatus.systemCuda || !cudaStatus.systemCuda.backends) {
        return {
          supported: false,
          reason: 'NVIDIA GPU and driver readiness have not been verified yet. Select Re-check in Settings > GPU Acceleration.',
          acceleration: 'unsupported',
          runtimeDevice: null,
          automaticAfterTranscription: false,
        };
      }
      const speakrsBackend = cudaStatus.systemCuda.backends.speakrs || null;
      if (!speakrsBackend || speakrsBackend.ready !== true) {
        return {
          supported: false,
          reason: (speakrsBackend && (speakrsBackend.guidance || speakrsBackend.reason))
            || 'Speaker Identification requires a compatible NVIDIA GPU and driver.',
          acceleration: 'unsupported',
          runtimeDevice: null,
          automaticAfterTranscription: false,
        };
      }
    }
    return {
      supported: true,
      reason: null,
      acceleration: 'cuda',
      runtimeDevice: 'cuda',
      automaticAfterTranscription: true,
    };
  }

  if (platform === 'darwin' && arch === 'arm64') {
    return {
      supported: true,
      reason: null,
      acceleration: 'mps',
      runtimeDevice: 'mps',
      automaticAfterTranscription: true,
    };
  }

  if (platform === 'darwin') {
    return {
      supported: false,
      reason: 'Speaker Identification on macOS requires Apple Silicon. Intel Macs are not supported.',
      acceleration: 'unsupported',
      runtimeDevice: null,
      automaticAfterTranscription: false,
    };
  }

  if (platform === 'linux') {
    const reason = getLinuxSpeakrsUnavailableReason({
      arch,
      gpuStatus: options && options.summaryCudaStatus,
    });
    if (!reason) {
      return {
        supported: true,
        reason: null,
        acceleration: 'cuda',
        runtimeDevice: 'cuda',
        automaticAfterTranscription: true,
      };
    }
    return {
      supported: false,
      reason,
      acceleration: 'unsupported',
      runtimeDevice: null,
      automaticAfterTranscription: false,
    };
  }

  return {
    supported: false,
    reason: 'Speaker Identification is not supported on this platform.',
    acceleration: 'unsupported',
    runtimeDevice: null,
    automaticAfterTranscription: false,
  };
}

function getLinuxSummaryUnavailableReason({ arch, cudaStatus, summaryCudaStatus, runtimeCudaMajor = 13 } = {}) {
  if (arch !== 'x64') {
    return LINUX_SUMMARY_UNAVAILABLE_REASON;
  }
  const { isLinuxCudaStatusReadyForAdmission } = require('./main-process/linux-cuda-runtime-helpers');
  const legacy = Number(runtimeCudaMajor) === 12;
  // CUDA 13 installs read only the Summaries & Chat CUDA 13 gate; a legacy
  // CUDA 12 install reads only the managed CUDA 12 status it used before.
  const status = legacy ? cudaStatus : summaryCudaStatus;
  if (isLinuxCudaStatusReadyForAdmission(status, legacy ? 'cuda12' : 'cuda13')) {
    return null;
  }
  const base = legacy ? LINUX_LEGACY_SUMMARY_UNAVAILABLE_REASON : LINUX_SUMMARY_UNAVAILABLE_REASON;
  const detail = status && (status.error || status.statusCode)
    ? ` ${String(status.error || status.statusCode).trim()}`
    : '';
  return `${base}${detail}`;
}

function getSummaryAvailability(platform, arch, options = {}) {
  if (platform === 'win32' && arch === 'x64') {
    const cudaStatus = options && options.cudaStatus;
    const isStore = isStoreDistributionOption(options);
    if (isStore || (cudaStatus && cudaStatus.windowsCudaMode === 'system')) {
      // Cold-cache fail-closed preflight (H-8): before the first Windows Store
      // system CUDA scan resolves (or after a failed scan clears the cache),
      // never bypass Store readiness.
      if (!cudaStatus || !cudaStatus.systemCuda || !cudaStatus.systemCuda.backends) {
        return {
          supported: false,
          reason: 'NVIDIA GPU and CUDA 13 Toolkit readiness have not been verified yet. Select Re-check in Settings > GPU Acceleration.',
          runtime: 'unsupported',
          userTriggeredOnly: true,
        };
      }
      const llamaBackend = cudaStatus.systemCuda.backends.llamaCpp || null;
      if (!llamaBackend || llamaBackend.ready !== true) {
        return {
          supported: false,
          reason: (llamaBackend && (llamaBackend.guidance || llamaBackend.reason))
            || 'Summaries & Chat requires a compatible NVIDIA GPU, driver, and the CUDA 13 Toolkit in Microsoft Store builds.',
          runtime: 'unsupported',
          userTriggeredOnly: true,
        };
      }
    }
    return {
      supported: true,
      reason: null,
      runtime: 'llama.cpp',
      userTriggeredOnly: true,
    };
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return {
      supported: true,
      reason: null,
      runtime: 'llama.cpp',
      userTriggeredOnly: true,
    };
  }

  if (platform === 'linux') {
    const reason = getLinuxSummaryUnavailableReason({
      arch,
      cudaStatus: options && options.cudaStatus,
      summaryCudaStatus: options && options.summaryCudaStatus,
      runtimeCudaMajor: options && options.runtimeCudaMajor,
    });
    if (!reason) {
      return {
        supported: true,
        reason: null,
        runtime: 'llama.cpp',
        acceleration: 'cuda',
        runtimeDevice: 'cuda',
        userTriggeredOnly: true,
      };
    }
    return {
      supported: false,
      reason,
      runtime: 'unsupported',
      userTriggeredOnly: true,
    };
  }

  return {
    supported: false,
    reason: 'Local summaries are not supported on this platform.',
    runtime: 'unsupported',
    userTriggeredOnly: true,
  };
}

function applyAvailability(state, availability) {
  return {
    ...state,
    status: availability.supported ? state.status : 'unsupported',
    availability,
  };
}

function buildManifestReadError(message, catalog = AI_MODEL_CATALOG) {
  return normalizeAiAddonManifest({
    features: {
      diarization: { status: 'error', error: message },
      summary: { status: 'error', error: message },
    },
  }, catalog);
}

function loadAiAddonManifest({ userDataDir, existsSync = fs.existsSync, readFileSync = fs.readFileSync, catalog = AI_MODEL_CATALOG } = {}) {
  const paths = getAiAddonPaths(userDataDir);

  if (!existsSync(paths.manifestPath)) {
    return {
      manifest: normalizeAiAddonManifest({}, catalog),
      readError: null,
      manifestPath: paths.manifestPath,
    };
  }

  try {
    const parsed = JSON.parse(readFileSync(paths.manifestPath, 'utf8'));
    return {
      manifest: normalizeAiAddonManifest(parsed, catalog),
      readError: null,
      manifestPath: paths.manifestPath,
    };
  } catch (error) {
    const message = 'AI add-on setup state could not be read.';
    return {
      manifest: buildManifestReadError(message, catalog),
      readError: message,
      manifestPath: paths.manifestPath,
    };
  }
}

function buildAiAddonStatus({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  manifest,
  readError = null,
  catalog = AI_MODEL_CATALOG,
  cudaStatus = null,
  summaryCudaStatus = null,
  distributionMode = null,
} = {}) {
  const paths = getAiAddonPaths(userDataDir);
  const normalizedManifest = normalizeAiAddonManifest(manifest, catalog);
  const diarizationAvailability = getDiarizationAvailability(platform, arch, { cudaStatus, summaryCudaStatus, distributionMode });
  const summaryAvailability = getSummaryAvailability(platform, arch, { cudaStatus, summaryCudaStatus, distributionMode });
  const diarizationState = normalizedManifest.features.diarization;

  return {
    manifestVersion: MANIFEST_VERSION,
    manifestPath: paths.manifestPath,
    modelCacheDir: paths.modelCacheDir,
    dependencyCacheDir: paths.dependencyCacheDir,
    modelCacheDirs: {
      diarization: paths.diarizationModelCacheDir,
      summary: paths.summaryModelCacheDir,
    },
    dependencyCacheDirs: {
      diarization: paths.diarizationDependencyCacheDir,
    },
    readError,
    statusStates: AI_ADDON_STATUS_STATES,
    summaryProfiles: SUMMARY_PROFILES,
    models: catalog,
    features: {
      diarization: applyAvailability(diarizationState, diarizationAvailability),
      summary: {
        ...applyAvailability(normalizedManifest.features.summary, summaryAvailability),
        languagePolicy: getSummaryLanguagePolicy(normalizedManifest.features.summary.modelId, platform, arch),
      },
    },
  };
}

function getAiAddonStatus({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  existsSync,
  readFileSync,
  catalog = AI_MODEL_CATALOG,
  cudaStatus = null,
  summaryCudaStatus = null,
} = {}) {
  const { manifest, readError } = loadAiAddonManifest({ userDataDir, existsSync, readFileSync, catalog });

  return buildAiAddonStatus({
    userDataDir,
    platform,
    arch,
    manifest,
    readError,
    catalog,
    cudaStatus,
    summaryCudaStatus,
  });
}

module.exports = {
  AI_ADDON_STATUS_STATES,
  AI_MODEL_CATALOG,
  B12631_LLAMA_CPP_RUNTIME,
  B12631_SUMMARY_RUNTIME_ARTIFACTS,
  B13023_LLAMA_CPP_RUNTIME,
  B13171_LLAMA_CPP_RUNTIME,
  CURRENT_SUMMARY_RUNTIME_ARTIFACTS,
  B13023_SUMMARY_RUNTIME_ARTIFACTS,
  CURATED_AI_MODELS,
  DEFAULT_DIARIZATION_MODEL_ID,
  SPEAKRS_DIARIZATION_MODEL_ID,
  DEFAULT_SUMMARY_MODEL_ID,
  DEFAULT_SUMMARY_PROFILE,
  LEGACY_SUMMARY_RUNTIME_IDS,
  MANIFEST_VERSION,
  PINNED_LLAMA_CPP_RUNTIME,
  SUMMARY_PROFILES,
  SUMMARY_RUNTIME_ARTIFACTS,
  SUMMARY_RUNTIME_CUDA13_ARTIFACTS,
  UNIFIED_LLAMA_CPP_RUNTIME,
  buildAiAddonStatus,
  getAiAddonPaths,
  getAiAddonStatus,
  getCompatibleLegacySummaryRuntimes,
  getDefaultModelId,
  LINUX_DIARIZATION_UNAVAILABLE_REASON,
  getLinuxSummaryUnavailableReason,
  LINUX_SUMMARY_UNAVAILABLE_REASON,
  getDiarizationAvailability,
  getDiarizationModelRef,
  getSpeakrsSetupArtifactsForPlatform,
  getModelById,
  getRetiredSummaryModelList,
  getRetiredSummaryModelById,
  getKnownSummaryModelById,
  getModelList,
  getSummaryArtifactForPlatform,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeArtifactsForPlatform,
  getSummaryRuntimeById,
  getSummaryRuntimeCudaMajor,
  isLegacyCuda12SummaryRuntime,
  getSummaryAvailability,
  loadAiAddonManifest,
  normalizeAiAddonManifest,
  resolveModelId,
};
