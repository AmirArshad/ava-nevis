'use strict';

// The speaker and summary models the app offers.

const {
  SPEAKRS_DIARIZATION_MODEL_ID,
  SPEAKRS_MODEL_PACK_REVISION,
  SPEAKRS_MODEL_PACK_REVISION_SHORT,
  SPEAKRS_MODELS_REPO,
  getSpeakrsModelPackArtifact,
} = require('../speakrs-pack-spec');
const { getModelMirror } = require('../model-mirrors');
const {
  MiB,
  deepFreeze,
  SUMMARY_PROFILES,
  buildSummaryArtifact,
  QWEN_INFERENCE_SAMPLING,
  INKLING2_INFERENCE_SAMPLING,
  gemmaSummaryModel,
} = require('./catalog-helpers');
const {
  SUMMARY_RUNTIME_ARTIFACTS,
  B12631_SUMMARY_RUNTIME_ARTIFACTS,
  B13023_SUMMARY_RUNTIME_ARTIFACTS,
  SUMMARY_RUNTIME_CUDA13_ARTIFACTS,
  CURRENT_SUMMARY_RUNTIME_ARTIFACTS,
  GEMMA_SUMMARY_RUNTIME_ARTIFACTS,
} = require('./summary-runtime-artifacts');
const { RETIRED_SUMMARY_MODELS } = require('./retired-summary-models');

const SPEAKRS_MODEL_MIRROR = getModelMirror(SPEAKRS_MODELS_REPO, SPEAKRS_MODEL_PACK_REVISION);

const DEFAULT_DIARIZATION_MODEL_ID = SPEAKRS_DIARIZATION_MODEL_ID;
const DEFAULT_SUMMARY_MODEL_ID = 'qwen3.5-9b-q4-k-m';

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
        languageSupport: 'many',
        makerUrl: 'https://huggingface.co/Qwen/Qwen3.5-9B',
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
        languageSupport: 'unstated',
        makerUrl: 'https://huggingface.co/prism-ml/Ternary-Bonsai-2-9B-gguf',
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
      gemmaSummaryModel('gemma-4-12b', 'Gemma 4 12B', 'An option for pulling together themes and decisions from longer recordings.', { gpu: 12, unified: 16, minRuntimeBytes: 8409792512 }, { tier: 'balanced', runtimeCatalog: 'gemma', makerUrl: 'https://huggingface.co/google/gemma-4-12B-it' }),
      {
        id: 'bonsai-2.5-27b-q2-0',
        label: 'Bonsai 2.5 27B',
        description: 'Ternary 27B model for more involved questions and longer recordings.',
        languageSupport: 'unstated',
        makerUrl: 'https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF',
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
      gemmaSummaryModel('gemma-4-26b-a4b', 'Gemma 4 26B-A4B', 'Mixture-of-experts model with fast 4B-active decode for deeper cross-recording questions.', { gpu: 16, unified: 24 }, { tier: 'high-capability', runtimeCatalog: 'b13023', makerUrl: 'https://huggingface.co/google/gemma-4-26B-A4B-it' }),
      {
        id: 'qwen4-35b-a3b',
        label: 'Qwen 4 35B-A3B',
        description: 'Mixture-of-experts model with fast 3B-active decode and lazy-loaded n-gram memory for complex analysis.',
        languageSupport: 'unstated',
        makerUrl: 'https://huggingface.co/Qwen/Qwen4-35B-A3B',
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
        languageSupport: 'english',
        makerUrl: 'https://huggingface.co/thinkingmachines/Inkling-2-Mini',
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

module.exports = {
  DEFAULT_DIARIZATION_MODEL_ID,
  DEFAULT_SUMMARY_MODEL_ID,
  AI_MODEL_CATALOG,
};
