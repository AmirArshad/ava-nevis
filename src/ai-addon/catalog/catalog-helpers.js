'use strict';

// Builders, shared pins and shared settings that the model catalogue files use.
//
// Every summary model, retired ones too, states `languageSupport`: what its
// maker says about languages, on the page in `makerUrl`.
//   many      the maker names many languages
//   english   the maker says it works best in English
//   unstated  the maker says nothing about other languages
// It is a label for the user. It never blocks a model or a language.
//
// `languageNotes` says that a model is good for one language: `language` (code),
// `text` for the card, `details` for its Details and `source`, what the text
// rests on. A note without a source is never shown.

const DEFAULT_SUMMARY_PROFILE = 'balanced';

const MiB = 1024 ** 2;

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }

  Object.freeze(value);
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}

const SUMMARY_PROFILES = Object.freeze([
  {
    id: 'concise',
    label: 'Concise',
    description: 'Short overview with key points and next steps.',
    outputBudget: 'small',
  },
  {
    id: DEFAULT_SUMMARY_PROFILE,
    label: 'Balanced',
    description: 'Standard summary with topics, decisions, action items, risks, and open questions.',
    outputBudget: 'medium',
  },
  {
    id: 'detailed',
    label: 'Detailed',
    description: 'More topic coverage and supporting timestamps for longer reviews.',
    outputBudget: 'large',
  },
  {
    id: 'action-items',
    label: 'Action items',
    description: 'Prioritizes owners, tasks, due dates, blockers, and follow-up questions.',
    outputBudget: 'medium',
  },
]);

const PINNED_LLAMA_CPP_RUNTIME = deepFreeze({
  runtime: 'llama.cpp',
  version: 'b9173',
  repository: 'ggml-org/llama.cpp',
  commit: '49d1701bd24e4cedf6dfec9e50e185111203946b',
  releaseUrl: 'https://github.com/ggml-org/llama.cpp/releases/tag/b9173',
});

const B12631_LLAMA_CPP_RUNTIME = deepFreeze({
  runtime: 'llama.cpp',
  version: 'b12631',
  repository: 'ggml-org/llama.cpp',
  commit: 'e300919cc704ddde3a8a8346a8714f57eeeee71b',
  releaseUrl: 'https://github.com/ggml-org/llama.cpp/releases/tag/b12631',
});

const B13171_LLAMA_CPP_RUNTIME = deepFreeze({
  runtime: 'llama.cpp',
  version: 'b13171',
  repository: 'ggml-org/llama.cpp',
  commit: '88405c1afe4557e6e90e078650d94d61a3a568aa',
  releaseUrl: 'https://github.com/ggml-org/llama.cpp/releases/tag/b13171',
});

const B13368_LLAMA_CPP_RUNTIME = deepFreeze({
  runtime: 'llama.cpp',
  version: 'b13368',
  repository: 'ggml-org/llama.cpp',
  commit: '7b923e60af99239b876f33c192b736623ab573cf',
  releaseUrl: 'https://github.com/ggml-org/llama.cpp/releases/tag/b13368',
});

// The build every new install and Repair gets, for every model.
const UNIFIED_LLAMA_CPP_RUNTIME = B13368_LLAMA_CPP_RUNTIME;

// `license` is what the maker states for that very model, read at the pinned commit or, where the copy states
// none, on the maker's own page. It has no default, so a new model cannot get the licence of another one.
function buildHuggingFaceModelSource({ repo, revision, license, fileName, repoPath = null, sha256, sizeBytes, files = null, rulesUrl = null }) {
  if (!license) throw new Error(`State the licence of ${repo}.`);
  if (Array.isArray(files) && files.length > 0) {
    const normalizedFiles = files.map((file) => {
      const localFileName = file.fileName;
      const remotePath = file.repoPath || localFileName;
      return {
        fileName: localFileName,
        ...(remotePath !== localFileName ? { repoPath: remotePath } : {}),
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
        downloadUrl: `https://huggingface.co/${repo}/resolve/${revision}/${remotePath}`,
      };
    });
    const primary = normalizedFiles[0];
    const totalSizeBytes = normalizedFiles.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0);
    return {
      provider: 'huggingface',
      repo,
      revision,
      fileName: primary.fileName,
      ...(primary.repoPath ? { repoPath: primary.repoPath } : {}),
      gated: false,
      license,
      lfsSha256: primary.sha256,
      sizeBytes: totalSizeBytes,
      downloadUrl: primary.downloadUrl,
      files: normalizedFiles,
    };
  }
  const remotePath = repoPath || fileName;
  return {
    provider: 'huggingface',
    repo,
    revision,
    fileName,
    ...(remotePath !== fileName ? { repoPath: remotePath } : {}),
    gated: false,
    license,
    ...(rulesUrl ? { rulesUrl } : {}),
    lfsSha256: sha256,
    sizeBytes,
    downloadUrl: `https://huggingface.co/${repo}/resolve/${revision}/${remotePath}`,
  };
}

const SUMMARY_MODEL_SOURCES = deepFreeze({
  'qwen3.5-9b-q4-k-m': buildHuggingFaceModelSource({
    repo: 'unsloth/Qwen3.5-9B-GGUF',
    revision: '3885219b6810b007914f3a7950a8d1b469d598a5', license: 'apache-2.0',
    fileName: 'Qwen3.5-9B-Q4_K_M.gguf',
    sha256: '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8',
    sizeBytes: 5680522464,
  }),
  'qwen3.5-4b-q4-k-m': buildHuggingFaceModelSource({
    repo: 'unsloth/Qwen3.5-4B-GGUF',
    revision: 'e87f176479d0855a907a41277aca2f8ee7a09523', license: 'apache-2.0',
    fileName: 'Qwen3.5-4B-Q4_K_M.gguf',
    sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
    sizeBytes: 2740937888,
  }),
  'gemma-4-e4b': buildHuggingFaceModelSource({
    repo: 'ggml-org/gemma-4-E4B-it-GGUF', revision: '8903cb408c7df39cde2ed15fac397e6d7be92951', license: 'apache-2.0',
    fileName: 'gemma-4-E4B-it-Q4_0.gguf', sha256: 'a555b900214b477d8880e7832e0b8925e139b0159640036b09fe472b6f2097f2', sizeBytes: 4590807392,
  }),
  'gemma-4-12b': buildHuggingFaceModelSource({
    repo: 'ggml-org/gemma-4-12B-it-GGUF', revision: '501d13dba70e3c02b1b12c78fd9e6b08ad413960', license: 'apache-2.0',
    fileName: 'gemma-4-12B-it-Q4_0.gguf', sha256: '3712b9bd32cae83a22f67ee7a4466d8d7a4f21646ac8a07d19bf9418e8767a70', sizeBytes: 7219673216,
  }),
  'inkling-2-mini': buildHuggingFaceModelSource({
    repo: 'ggml-org/Inkling-2-Mini-GGUF', revision: 'e8a2cecf0e78914f07cc27b9be711a9b2c7561d9', license: 'apache-2.0',
    fileName: 'Inkling-2-Mini-IQ4_NL.gguf', sha256: 'cbdf3fa9dc50a4124977980f37da4f1fa764b0cfe800d275cd43d26ce2a81af4', sizeBytes: 17627940768,
    // The copy states no licence; the maker's card says Apache-2.0 and links an acceptable use policy.
    rulesUrl: 'https://avanevis.com/models.html#inkling-2-mini-rules',
  }),
  'bonsai-2-9b-q2-0': buildHuggingFaceModelSource({
    repo: 'prism-ml/Ternary-Bonsai-2-9B-gguf', revision: '82265ccc78ddaac4700286a35e9badcc32376dd9', license: 'apache-2.0',
    fileName: 'Ternary-Bonsai-2-9B-Q2_0.gguf', sha256: '1f884aa56aacd2bbbb2e4b7abaead2b1102b74a9c75a23fc33dab916813a384d', sizeBytes: 2556640128,
  }),
  'bonsai-2-27b-q2-0': buildHuggingFaceModelSource({
    repo: 'prism-ml/Ternary-Bonsai-2-27B-gguf', revision: '839bd57023c1558945afea70a74fa83c054f35f9', license: 'apache-2.0',
    fileName: 'Ternary-Bonsai-2-27B-Q2_0.gguf', sha256: '4f99aed01b8a877e153f9aa6569a4440fe17c59701cc0953e36d7f460549e70e', sizeBytes: 7626008928,
  }),
  'bonsai-2.5-27b-q2-0': buildHuggingFaceModelSource({
    repo: 'prism-ml/Ternary-Bonsai-2.5-27B-GGUF', revision: '28a7093cc25bc151cc2b284c5570f12ce343fdcf', license: 'apache-2.0',
    fileName: 'Ternary-Bonsai-2.5-27B-Q2_0.gguf', sha256: '84496171ca79d4d33fb45612a2afd8303ec494baf916281023b7dc9cb3b3b9fa', sizeBytes: 7673194848,
  }),
  'ministral-3-14b': buildHuggingFaceModelSource({
    repo: 'unsloth/Ministral-3-14B-Instruct-2512-GGUF', revision: '9b948841b705cc11285ff274b84ba6c885908b19', license: 'apache-2.0',
    fileName: 'Ministral-3-14B-Instruct-2512-Q4_K_M.gguf', sha256: '76ce697c065f2e40f1e8e958118b02cab38e2c10a6015f7d7908036a292dc8c8', sizeBytes: 8239067840,
  }),
  'gemma-4-26b-a4b': buildHuggingFaceModelSource({
    repo: 'ggml-org/gemma-4-26B-A4B-it-GGUF', revision: '1ca99aae748b4b01f609fa51eb23682ee5f00b85', license: 'apache-2.0',
    fileName: 'gemma-4-26B-A4B-it-Q4_0.gguf', sha256: 'd208665ab1cd3a69f7a9a4bc59430e8448c8093d9b06334f566ac59d6d504a03', sizeBytes: 14618145824,
  }),
  'qwen3.8-27b': buildHuggingFaceModelSource({
    repo: 'unsloth/Qwen3.8-27B-GGUF', revision: '4af51b3542f775b0a8e4b310bfb3f17e01c306c9', license: 'apache-2.0',
    fileName: 'Qwen3.8-27B-UD-Q4_K_M.gguf', sha256: '1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529', sizeBytes: 16564259744,
  }),
  'qwen4-35b-a3b': buildHuggingFaceModelSource({
    repo: 'unsloth/Qwen4-35B-A3B-GGUF',
    revision: '3260a77d6f04ad2a5b227b1915b6a1d148140fad', license: 'apache-2.0',
    files: [
      {
        fileName: 'Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf',
        repoPath: 'UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf',
        sha256: 'a3279790ac5ed52479275f9d7877f473f98261620541184d51a46d4414e2cc3b',
        sizeBytes: 11876524128,
      },
      {
        fileName: 'Qwen4-35B-A3B-UD-IQ2_XXS-00002-of-00002.gguf',
        repoPath: 'UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00002-of-00002.gguf',
        sha256: '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4',
        sizeBytes: 11520258240,
      },
    ],
  }),
});

function buildSummaryArtifact({ modelId, label, runtimeArchitecture, runtimeCatalog = null }) {
  const artifactBaseId = `${modelId}-gguf`;
  const source = SUMMARY_MODEL_SOURCES[modelId];
  const sourceFiles = Array.isArray(source?.files) && source.files.length > 0 ? source.files : null;
  const allFilesReady = sourceFiles
    ? sourceFiles.every((file) => Boolean(file?.fileName && file.sha256 && file.downloadUrl && Number(file.sizeBytes) > 0))
    : Boolean(source && source.lfsSha256 && source.downloadUrl);
  const validationStatus = allFilesReady ? 'ready' : 'pendingPinnedArtifact';
  const filesField = sourceFiles ? { files: sourceFiles } : {};

  return {
    format: 'gguf',
    distribution: 'optional-setup-artifact',
    fileName: source ? source.fileName : null,
    sha256: source ? source.lfsSha256 : null,
    downloadUrl: source ? source.downloadUrl : null,
    estimatedSizeBytes: source ? source.sizeBytes : null,
    ...filesField,
    source: source || null,
    validationStatus,
    llamaCpp: {
      ...(runtimeCatalog === 'b13023' || runtimeCatalog === 'gemma' || runtimeArchitecture === 'gemma4' || runtimeArchitecture === 'inkling2_loop'
        ? UNIFIED_LLAMA_CPP_RUNTIME
        : runtimeCatalog === 'b12631'
          ? B12631_LLAMA_CPP_RUNTIME
          : PINNED_LLAMA_CPP_RUNTIME),
      validationStatus: 'ready',
    },
    platformArtifacts: {
      'win32-x64': {
        id: `${artifactBaseId}-win32-x64-cuda`,
        label: `${label} for Windows CUDA`,
        platform: 'win32',
        arch: 'x64',
        acceleration: 'cuda',
        runtime: 'llama.cpp',
        runtimeArchitecture,
        fileName: source ? source.fileName : null,
        sha256: source ? source.lfsSha256 : null,
        downloadUrl: source ? source.downloadUrl : null,
        ...filesField,
        source: source || null,
        validationStatus,
      },
      'darwin-arm64': {
        id: `${artifactBaseId}-darwin-arm64-metal`,
        label: `${label} for macOS Metal`,
        platform: 'darwin',
        arch: 'arm64',
        acceleration: 'metal',
        runtime: 'llama.cpp',
        runtimeArchitecture,
        fileName: source ? source.fileName : null,
        sha256: source ? source.lfsSha256 : null,
        downloadUrl: source ? source.downloadUrl : null,
        ...filesField,
        source: source || null,
        validationStatus,
      },
      'linux-x64': {
        id: `${artifactBaseId}-linux-x64-cuda`,
        label: `${label} for Linux CUDA`,
        platform: 'linux',
        arch: 'x64',
        acceleration: 'cuda',
        runtime: 'llama.cpp',
        runtimeArchitecture,
        fileName: source ? source.fileName : null,
        sha256: source ? source.lfsSha256 : null,
        downloadUrl: source ? source.downloadUrl : null,
        ...filesField,
        source: source || null,
        validationStatus,
      },
    },
  };
}

const QWEN_INFERENCE_SAMPLING = deepFreeze({
  topP: 0.8,
  topK: 20,
  minP: 0.0,
  repeatPenalty: 1.0,
  presencePenalty: 0.0,
  generalTemp: 0.7,
  generalPresencePenalty: 1.0,
});

const GEMMA4_INFERENCE_SAMPLING = deepFreeze({
  topP: 0.95,
  topK: 64,
  minP: 0.0,
  repeatPenalty: 1.0,
  presencePenalty: 0.0,
  generalTemp: 1.0,
  generalPresencePenalty: 0.0,
});

const MINISTRAL3_INFERENCE_SAMPLING = deepFreeze({
  topP: 0.95,
  topK: 40,
  minP: 0.0,
  repeatPenalty: 1.0,
  presencePenalty: 0.0,
  generalTemp: 0.7,
  generalPresencePenalty: 0.0,
});

const INKLING2_INFERENCE_SAMPLING = deepFreeze({
  topP: 1.0,
  topK: 0,
  minP: 0.0,
  repeatPenalty: 1.0,
  presencePenalty: 0.0,
  generalTemp: 1.0,
  generalPresencePenalty: 0.0,
});

function gemmaSummaryModel(id, label, description, memoryGuidance, { tier = 'balanced', runtimeCatalog = 'gemma', makerUrl, languageNotes } = {}) {
  return {
    id, label, description, memoryGuidance,
    ...(languageNotes ? { languageNotes } : {}),
    languageSupport: 'many',
    makerUrl,
    tier,
    family: 'Gemma 4',
    runtime: 'llama.cpp',
    runtimeCatalog,
    artifact: buildSummaryArtifact({ modelId: id, label, runtimeArchitecture: 'gemma4', runtimeCatalog }),
    inference: {
      contextTokens: 32768,
      family: 'gemma',
      promptFormat: 'gemma',
      disableThinking: true,
      singleTurnOnly: true,
      sampling: GEMMA4_INFERENCE_SAMPLING,
    },
    profiles: SUMMARY_PROFILES.map((profile) => profile.id),
  };
}

module.exports = {
  DEFAULT_SUMMARY_PROFILE,
  MiB,
  deepFreeze,
  SUMMARY_PROFILES,
  PINNED_LLAMA_CPP_RUNTIME,
  B12631_LLAMA_CPP_RUNTIME,
  B13171_LLAMA_CPP_RUNTIME,
  B13368_LLAMA_CPP_RUNTIME,
  UNIFIED_LLAMA_CPP_RUNTIME,
  buildHuggingFaceModelSource,
  buildSummaryArtifact,
  QWEN_INFERENCE_SAMPLING,
  MINISTRAL3_INFERENCE_SAMPLING,
  INKLING2_INFERENCE_SAMPLING,
  gemmaSummaryModel,
};
