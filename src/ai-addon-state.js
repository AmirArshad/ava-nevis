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

const SPEAKRS_MODEL_MIRROR = getModelMirror(SPEAKRS_MODELS_REPO, SPEAKRS_MODEL_PACK_REVISION);

const MANIFEST_VERSION = 1;
const DEFAULT_SUMMARY_PROFILE = 'balanced';
const DEFAULT_DIARIZATION_MODEL_ID = SPEAKRS_DIARIZATION_MODEL_ID;
const DEFAULT_SUMMARY_MODEL_ID = 'qwen3.5-9b-q4-k-m';
const MiB = 1024 ** 2;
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

const SUMMARY_PROFILE_IDS = new Set(SUMMARY_PROFILES.map((profile) => profile.id));

const PINNED_LLAMA_CPP_RUNTIME = deepFreeze({
  runtime: 'llama.cpp',
  version: 'b9173',
  repository: 'ggml-org/llama.cpp',
  commit: '49d1701bd24e4cedf6dfec9e50e185111203946b',
  releaseUrl: 'https://github.com/ggml-org/llama.cpp/releases/tag/b9173',
});

const SUMMARY_RUNTIME_ARTIFACTS = deepFreeze({
  'win32-x64': {
    id: 'llama-cpp-b9173-win32-x64-cuda-12.4',
    label: 'llama.cpp b9173 for Windows CUDA 12.4',
    runtime: 'llama.cpp',
    version: PINNED_LLAMA_CPP_RUNTIME.version,
    repository: PINNED_LLAMA_CPP_RUNTIME.repository,
    commit: PINNED_LLAMA_CPP_RUNTIME.commit,
    platform: 'win32',
    arch: 'x64',
    acceleration: 'cuda',
    executableName: 'llama-cli.exe',
    runtimeFamilies: ['llama-cpp-cuda'],
    artifacts: [
      {
        fileName: 'llama-b9173-bin-win-cuda-12.4-x64.zip',
        archiveFormat: 'zip',
        sha256: 'b8bdbe94f84579b0ba70c909b2b4aae5e31b38bd301edca37fc9ad10884e7a2b',
        sizeBytes: 218285832,
        downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b9173/llama-b9173-bin-win-cuda-12.4-x64.zip',
      },
      {
        fileName: 'cudart-llama-bin-win-cuda-12.4-x64.zip',
        archiveFormat: 'zip',
        sha256: '8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6',
        sizeBytes: 391443627,
        downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b9173/cudart-llama-bin-win-cuda-12.4-x64.zip',
      },
    ],
    validationStatus: 'ready',
  },
  'darwin-arm64': {
    id: 'llama-cpp-b9173-darwin-arm64-metal',
    label: 'llama.cpp b9173 for macOS Metal',
    runtime: 'llama.cpp',
    version: PINNED_LLAMA_CPP_RUNTIME.version,
    repository: PINNED_LLAMA_CPP_RUNTIME.repository,
    commit: PINNED_LLAMA_CPP_RUNTIME.commit,
    platform: 'darwin',
    arch: 'arm64',
    acceleration: 'metal',
    executableName: 'llama-cli',
    runtimeFamilies: ['llama-cpp-metal'],
    artifacts: [
      {
        fileName: 'llama-b9173-bin-macos-arm64.tar.gz',
        archiveFormat: 'tar.gz',
        sha256: '18764a5a179e023a3007a3a32b309febbe249f63c5716a6827428435f7439ff8',
        sizeBytes: 8467310,
        downloadUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b9173/llama-b9173-bin-macos-arm64.tar.gz',
      },
    ],
    validationStatus: 'ready',
  },
  'linux-x64': {
    id: 'llama-cpp-v0.3.0-linux-x64-cuda-12.8',
    label: 'llama.cpp v0.3.0 for Linux CUDA 12.8',
    runtime: 'llama.cpp',
    version: 'v0.3.0',
    repository: 'ai-dock/llama.cpp-cuda',
    sourceCommit: 'c1d0e7a004015f23bc0233470b747b596f29b264',
    upstreamRepository: 'ggml-org/llama.cpp',
    upstreamCommit: 'c1d0e7a004015f23bc0233470b747b596f29b264',
    releaseUrl: 'https://github.com/ai-dock/llama.cpp-cuda/releases/tag/v0.3.0',
    platform: 'linux',
    arch: 'x64',
    acceleration: 'cuda',
    cudaMajor: 12,
    executableName: 'llama-cli',
    runtimeFamilies: ['llama-cpp-cuda'],
    artifacts: [
      {
        id: 'ai-dock-llama-cpp-v0.3.0-linux-x64-cuda-12.8',
        fileName: 'llama.cpp-v0.3.0-cuda-12.8-amd64.tar.gz',
        archiveFormat: 'tar.gz',
        sha256: '37616f0271e82717eb8ddcd5d2319fd845ddcf93c83fd3943d0a1a539c1d0a99',
        sizeBytes: 150794376,
        downloadUrl: 'https://github.com/ai-dock/llama.cpp-cuda/releases/download/v0.3.0/llama.cpp-v0.3.0-cuda-12.8-amd64.tar.gz',
        license: 'llama.cpp MIT; ai-dock build scripts MIT',
        licenseUrl: 'https://github.com/ai-dock/llama.cpp-cuda/blob/main/LICENSE',
        architecture: 'x64',
        cudaMajor: 12,
        requiredFiles: [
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
        ],
      },
      {
        id: 'nvidia-cuda-runtime-cu12-12.9.79-linux-x64-summary',
        kind: 'cuda-runtime-wheel',
        fileName: 'nvidia_cuda_runtime_cu12-12.9.79-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl',
        archiveFormat: 'zip',
        architecture: 'x64',
        cudaMajor: 12,
        dynamicLibraryDir: 'nvidia/cuda_runtime/lib',
        sha256: '25bba2dfb01d48a9b59ca474a1ac43c6ebf7011f1b0b8cc44f54eb6ac48a96c3',
        sizeBytes: 3493179,
        downloadUrl: 'https://files.pythonhosted.org/packages/bc/46/a92db19b8309581092a3add7e6fceb4c301a3fd233969856a8cbf042cd3c/nvidia_cuda_runtime_cu12-12.9.79-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl',
        license: 'NVIDIA proprietary',
        licenseUrl: 'https://docs.nvidia.com/cuda/eula/index.html',
        extractedFiles: {
          'libcudart.so.12': {
            path: 'nvidia/cuda_runtime/lib/libcudart.so.12',
            sha256: '256e6409e4f06f618e1fb53d4844a6b81cdded1013afa8ade40c22f99eb133b7',
            sizeBytes: 741088,
          },
        },
      },
      {
        id: 'nvidia-nccl-cu12-2.31.2-linux-x64-summary',
        kind: 'nccl-wheel',
        fileName: 'nvidia_nccl_cu12-2.31.2-py3-none-manylinux_2_18_x86_64.whl',
        archiveFormat: 'zip',
        architecture: 'x64',
        cudaMajor: 12,
        dynamicLibraryDir: 'nvidia/nccl/lib',
        sha256: 'f9b1dc3c2a7e20176054144ebb3b32fea83b40402ee5d7ac7045cd11ecc956c0',
        sizeBytes: 342105414,
        downloadUrl: 'https://files.pythonhosted.org/packages/0f/36/104de52d6368f5b7f886e8fd252e0a438fe73a215e59b1b47f93a80ae2ea/nvidia_nccl_cu12-2.31.2-py3-none-manylinux_2_18_x86_64.whl',
        license: 'NVIDIA Software License Agreement (wheel LICENSE.txt)',
        licenseUrl: 'https://files.pythonhosted.org/packages/0f/36/104de52d6368f5b7f886e8fd252e0a438fe73a215e59b1b47f93a80ae2ea/nvidia_nccl_cu12-2.31.2-py3-none-manylinux_2_18_x86_64.whl#nvidia/nccl/lib/LICENSE.txt',
        licenseFile: 'nvidia/nccl/lib/LICENSE.txt',
        extractedFiles: {
          'libnccl.so.2': {
            path: 'nvidia/nccl/lib/libnccl.so.2',
            sha256: 'dba12e429fe11268b895d0531ba96a7f679f35227d5b1ec77c5febbcd02281bd',
            sizeBytes: 473266472,
          },
        },
      },
    ],
    requiredDynamicLibraries: [
      { fileName: 'libcudart.so.12', source: 'summary-runtime', relativePath: 'nvidia/cuda_runtime/lib/libcudart.so.12' },
      { fileName: 'libcublas.so.12', source: 'managed-cuda12', relativePath: 'nvidia/cublas/lib/libcublas.so.12' },
      { fileName: 'libcublasLt.so.12', source: 'managed-cuda12', relativePath: 'nvidia/cublas/lib/libcublasLt.so.12' },
      { fileName: 'libnccl.so.2', source: 'summary-runtime', relativePath: 'nvidia/nccl/lib/libnccl.so.2' },
      { fileName: 'libcuda.so.1', source: 'nvidia-driver', relativePath: null },
      { fileName: 'libssl.so.3', source: 'system', relativePath: null },
      { fileName: 'libcrypto.so.3', source: 'system', relativePath: null },
      { fileName: 'libz.so.1', source: 'system', relativePath: null },
      { fileName: 'libstdc++.so.6', source: 'system', relativePath: null },
      { fileName: 'libgcc_s.so.1', source: 'system', relativePath: null },
      { fileName: 'libm.so.6', source: 'system', relativePath: null },
      { fileName: 'libbrotlienc.so.1', source: 'system', relativePath: null },
      { fileName: 'libbrotlidec.so.1', source: 'system', relativePath: null },
      { fileName: 'libbrotlicommon.so.1', source: 'system', relativePath: null },
      { fileName: 'libzstd.so.1', source: 'system', relativePath: null },
      { fileName: 'libgomp.so.1', source: 'system', relativePath: null },
      { fileName: 'libpthread.so.0', source: 'system', relativePath: null },
      { fileName: 'libdl.so.2', source: 'system', relativePath: null },
      { fileName: 'librt.so.1', source: 'system', relativePath: null },
    ],
    validationStatus: 'ready',
  },
});

const B12631_LLAMA_CPP_RUNTIME = deepFreeze({
  runtime: 'llama.cpp',
  version: 'b12631',
  repository: 'ggml-org/llama.cpp',
  commit: 'e300919cc704ddde3a8a8346a8714f57eeeee71b',
  releaseUrl: 'https://github.com/ggml-org/llama.cpp/releases/tag/b12631',
});

function llamaRuntimeArchive(fileName, sizeBytes, sha256, expandedBytes, downloadUrl) {
  return {
    fileName, sizeBytes, sha256, expandedBytes, downloadUrl,
    archiveFormat: fileName.endsWith('.zip') ? 'zip' : 'tar.gz',
  };
}

function b12631RuntimeArchive(assetId, fileName, sizeBytes, sha256, expandedBytes) {
  return llamaRuntimeArchive(fileName, sizeBytes, sha256, expandedBytes,
    `https://api.github.com/repos/ggml-org/llama.cpp/releases/assets/${assetId}`);
}

const B12631_SUMMARY_RUNTIME_ARTIFACTS = deepFreeze({
  'win32-x64': {
    ...SUMMARY_RUNTIME_ARTIFACTS['win32-x64'], ...B12631_LLAMA_CPP_RUNTIME,
    id: 'llama-cpp-b12631-win32-x64-cuda-12.4',
    label: 'llama.cpp b12631 for Windows CUDA 12.4',
    artifacts: [
      b12631RuntimeArchive(778480590, 'llama-b12631-bin-win-cuda-12.4-x64.zip', 357975625, '2c0a950896f370185f704ef0bc4085278462c444049c47158007af870515aef5', 833394973),
      b12631RuntimeArchive(778477150, 'cudart-llama-bin-win-cuda-12.4-x64.zip', 391443627, '8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6', 574138880),
    ],
  },
  'darwin-arm64': {
    ...SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'], ...B12631_LLAMA_CPP_RUNTIME,
    id: 'llama-cpp-b12631-darwin-arm64-metal',
    label: 'llama.cpp b12631 for macOS Metal',
    artifacts: [
      b12631RuntimeArchive(778478489, 'llama-b12631-bin-macos-arm64.tar.gz', 16599970, '8de65a20e743b27405f05e6f89c636b879fd040fdd2c9abd4730fc0632ca49a5', 42656342),
    ],
  },
  'linux-x64': {
    id: 'llama-cpp-b12631-linux-x64-cuda-12.8',
    label: 'llama.cpp b12631 for Linux CUDA 12.8',
    ...B12631_LLAMA_CPP_RUNTIME,
    platform: 'linux',
    arch: 'x64',
    acceleration: 'cuda',
    cudaMajor: 12,
    executableName: 'llama-cli',
    runtimeFamilies: ['llama-cpp-cuda'],
    artifacts: [
      {
        id: 'ggml-llama-cpp-b12631-linux-x64-cuda-12.8',
        ...b12631RuntimeArchive(778478682, 'llama-b12631-bin-ubuntu-cuda-12.8-x64.tar.gz', 220074287, '7d5cbac777defa888ed81bd7095da5d8eff780538254faed50ab4303eeaa7408', 281493150),
        license: 'MIT',
        licenseUrl: `https://github.com/ggml-org/llama.cpp/blob/${B12631_LLAMA_CPP_RUNTIME.commit}/LICENSE`,
        architecture: 'x64',
        cudaMajor: 12,
        requiredFiles: [
          { path: 'llama-b12631/LICENSE', sha256: '94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d', sizeBytes: 1078 },
          { path: 'llama-b12631/libggml-base.so.1.0.0', sha256: 'b89fc3461bf5b9838253977a48a58d7afa7534a3d592df31217cbb3fb225c546', sizeBytes: 966176 },
          { path: 'llama-b12631/libggml-cpu-alderlake.so', sha256: '6d817558f7269f46d9e9da0e7daa876e3f8b457d3afa427808da3bb6e2fa6239', sizeBytes: 1467072 },
          { path: 'llama-b12631/libggml-cpu-cannonlake.so', sha256: 'b8d829247ed3f4b1f46eacd7d6a4f7a5927f095b2e34bd56fd9a4e37480bde66', sizeBytes: 1658768 },
          { path: 'llama-b12631/libggml-cpu-cascadelake.so', sha256: '625474ea20f41cb56ef9ca1ec0a56f32293f5d4f6b49e8ae4efa512d142d0037', sizeBytes: 1670760 },
          { path: 'llama-b12631/libggml-cpu-cooperlake.so', sha256: 'da3dcb7b1ca1bf4cf5c762c48736f3d93f357b8c08bd96158577c211da23d1b2', sizeBytes: 1670928 },
          { path: 'llama-b12631/libggml-cpu-haswell.so', sha256: '68575ce4c322a01337b51e619cb05dd9a6e689c0e08fa48a2b229820c2fa732e', sizeBytes: 1467072 },
          { path: 'llama-b12631/libggml-cpu-icelake.so', sha256: '28a87dbe24532571e2eaa723e3104d57b577adf9e94250f14da61197fc1e7177', sizeBytes: 1670760 },
          { path: 'llama-b12631/libggml-cpu-ivybridge.so', sha256: 'acc0c5cee38f5e0c32d2de04cb15370b272b0273aef37395d4f92230e52a9f67', sizeBytes: 1390448 },
          { path: 'llama-b12631/libggml-cpu-piledriver.so', sha256: 'd817ad67b7f21cdbe3a879d4135d02c1eb5ce0f899d4d4ade1f7d2e368bffac6', sizeBytes: 1386352 },
          { path: 'llama-b12631/libggml-cpu-sandybridge.so', sha256: 'c4160dc6e3a1caed4b70c541d28434ec556545c37f0183934a604f1f8a8c46c1', sizeBytes: 1367888 },
          { path: 'llama-b12631/libggml-cpu-sapphirerapids.so', sha256: 'e9183dfb0f414c025c9d7302f7eb0577ff7bfdf7e268d6d4f4e2f5ec80084a92', sizeBytes: 1908552 },
          { path: 'llama-b12631/libggml-cpu-skylakex.so', sha256: 'c0bc665dfcd3a1993e53d34ffbeade191842456a19793ee6ded6011dbefe44b4', sizeBytes: 1658768 },
          { path: 'llama-b12631/libggml-cpu-sse42.so', sha256: '0df6daff2f4833a9c8637f0f9057cf07c5cdc2c4558037206eac1b6ea0af9021', sizeBytes: 1041072 },
          { path: 'llama-b12631/libggml-cpu-x64.so', sha256: '2de33a1cb7cb68f7c8ad9334b2957c5ce52edc4c953f3ea2e6f29a48fbc25fd7', sizeBytes: 1041032 },
          { path: 'llama-b12631/libggml-cpu-zen4.so', sha256: '0e321797776f08e6622db5e7139a9cd80aac02a4e33e2c31ab7bcaa5d84c0dc4', sizeBytes: 1670928 },
          { path: 'llama-b12631/libggml-cuda.so', sha256: '4b92fb5e27706888483990d00adeb2285b2e8cd833acc8bdb6469dbeccc2ccf7', sizeBytes: 222094192 },
          { path: 'llama-b12631/libggml-rpc.so', sha256: '1f291405edbd170e88e058521ccb2487ac99528198559512f1b3625303bc0781', sizeBytes: 328096 },
          { path: 'llama-b12631/libggml.so.1.0.0', sha256: '543a065a12a6bfa7a99e0d98ea35fe68c7944c404e1f3d1849292e7b29812db7', sizeBytes: 55960 },
          { path: 'llama-b12631/libllama-batched-bench-impl.so', sha256: '97b0a82b2446fcd79b98ccb9aee20d516d1a3d1e902412f746d2c89600dce9b6', sizeBytes: 44656 },
          { path: 'llama-b12631/libllama-bench-impl.so', sha256: 'e0b28764fea076c9ac95c352f112dd418df92f7cc50186f2711f1e6d19007802', sizeBytes: 490056 },
          { path: 'llama-b12631/libllama-cli-impl.so', sha256: '4837b21b843ec47eb633fb1a796adaea26d55aeddb25c7f45af9060af4d18459', sizeBytes: 268744 },
          { path: 'llama-b12631/libllama-common.so.1.0.0', sha256: 'c82a1e35a8c9224a0ca0ae377bfbabcbc408d14a234588422f6674e2394dc36c', sizeBytes: 6922664 },
          { path: 'llama-b12631/libllama-completion-impl.so', sha256: '52a8c0ae67d5ebfe1def7e6acd45d30dfc448fe0d32f1a5029fa0b81ab13e6f7', sizeBytes: 137912 },
          { path: 'llama-b12631/libllama-fit-params-impl.so', sha256: '7287ec8e2e63c11df4620f94b03748a196fc1f1ed48ec445521932632206e9a7', sizeBytes: 44344 },
          { path: 'llama-b12631/libllama-perplexity-impl.so', sha256: '2e970cff073bd3c4292c34c0556b7f39b0b2cfbf587d0003bcfb384367c3e6f3', sizeBytes: 164776 },
          { path: 'llama-b12631/libllama-quantize-impl.so', sha256: 'e165409b432cacd4c61c4e2c1031a220b5f0207a2710731c5a15a6061901cc38', sizeBytes: 94344 },
          { path: 'llama-b12631/libllama-server-impl.so', sha256: '2d388ce24422ebeb201d8addc4dd8ff3bc42381062e64dbf1b1291e9c0afc6b2', sizeBytes: 7739360 },
          { path: 'llama-b12631/libllama.so.1.0.0', sha256: '2e1d3d2de3e177f2da1c62d953379f96b1dabffdb91b6baed90672fe0399b06b', sizeBytes: 5780248 },
          { path: 'llama-b12631/libmtmd.so.1.0.0', sha256: '53897ca3e0f4f60a4b3718a4b7b7d40163bdd9e80c765ec1fdec585f88729c00', sizeBytes: 3015248 },
          { path: 'llama-b12631/llama-cli', sha256: 'a530e7d98d8102c891387ef054778c482afdb187f16ce057170b0fefb9e2ccde', sizeBytes: 1493760 },
          { path: 'llama-b12631/llama-server', sha256: '9b62f53a7aeb67ce4c91a11589c4af3bbbcf6fd1da5c80682c286045cbffac79', sizeBytes: 30872 },
        ],
      },
      {
        id: 'ggml-llama-cpp-b12631-cudart-linux-x64-cuda-12.8',
        kind: 'cuda-runtime-archive',
        ...b12631RuntimeArchive(778475193, 'cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64.tar.gz', 594376039, '5e921d59295bc67642055b73d348a6c488e375a910185523bf89fca9fb795cc6', 868893264),
        architecture: 'x64',
        cudaMajor: 12,
        dynamicLibraryDir: 'cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64',
        license: 'NVIDIA proprietary',
        licenseUrl: 'https://docs.nvidia.com/cuda/eula/index.html',
        requiredFiles: [
          { path: 'cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64/libcublas.so.12', sha256: '18a5df540d156e9aff0363776fefab7884b614f122847b51c3eb1da772048e5c', sizeBytes: 116388640 },
          { path: 'cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64/libcublasLt.so.12', sha256: '974927b9af78cadc0412ea3ab296da791af02c2dd0de5a35b5f0fbb8dc5d0a4d', sizeBytes: 751775824 },
          { path: 'cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64/libcudart.so.12', sha256: 'c3a75b33af334a3486d197dbd1584a2985183ba4688d237a2be5f2f679329920', sizeBytes: 728800 },
        ],
      },
    ],
    requiredDynamicLibraries: [
      { fileName: 'libcudart.so.12', source: 'summary-runtime', relativePath: 'cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64/libcudart.so.12' },
      { fileName: 'libcublas.so.12', source: 'summary-runtime', relativePath: 'cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64/libcublas.so.12' },
      { fileName: 'libcublasLt.so.12', source: 'summary-runtime', relativePath: 'cudart-llama-b12631-bin-ubuntu-cuda-12.8-x64/libcublasLt.so.12' },
      { fileName: 'libcuda.so.1', source: 'nvidia-driver', relativePath: null },
      { fileName: 'libssl.so.3', source: 'system', relativePath: null },
      { fileName: 'libcrypto.so.3', source: 'system', relativePath: null },
      { fileName: 'libstdc++.so.6', source: 'system', relativePath: null },
      { fileName: 'libgcc_s.so.1', source: 'system', relativePath: null },
      { fileName: 'libm.so.6', source: 'system', relativePath: null },
      { fileName: 'libgomp.so.1', source: 'system', relativePath: null },
      { fileName: 'libpthread.so.0', source: 'system', relativePath: null },
      { fileName: 'libdl.so.2', source: 'system', relativePath: null },
      { fileName: 'librt.so.1', source: 'system', relativePath: null },
    ],
    validationStatus: 'ready',
  },
});

const B13023_LLAMA_CPP_RUNTIME = deepFreeze({
  runtime: 'llama.cpp',
  version: 'b13023',
  repository: 'ggml-org/llama.cpp',
  commit: '7258196bf3df9cd7d78e8a00111f5412cf8c55da',
  releaseUrl: 'https://github.com/ggml-org/llama.cpp/releases/tag/b13023',
});

function ggmlRuntimeArchive(assetId, fileName, sizeBytes, sha256, expandedBytes) {
  return llamaRuntimeArchive(fileName, sizeBytes, sha256, expandedBytes,
    `https://api.github.com/repos/ggml-org/llama.cpp/releases/assets/${assetId}`);
}

const B13023_LINUX_COMMON_REQUIRED_FILES = deepFreeze([
  { path: 'llama-b13023/LICENSE', sha256: '94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d', sizeBytes: 1078 },
  { path: 'llama-b13023/libggml-base.so.1.2.0', sha256: 'a1399add0ebbc6af6c1d843fb5e2d0cde7cef4437f7bc99a3bf566cec8207142', sizeBytes: 983896 },
  { path: 'llama-b13023/libggml-cpu-alderlake.so', sha256: 'c8e842d7e10a75a9a51916b078223ba9f80f2a2fec193f2edee6a06e83b971f9', sizeBytes: 1475928 },
  { path: 'llama-b13023/libggml-cpu-cannonlake.so', sha256: '1f0957276072c9ae0d437a26ba4eaed54a75133c5bfaf252f4e48122711819fb', sizeBytes: 1663496 },
  { path: 'llama-b13023/libggml-cpu-cascadelake.so', sha256: '3b3e99e8c36252e461465d928615a21730ba81a699619a99d9d8209fd1558d8f', sizeBytes: 1675488 },
  { path: 'llama-b13023/libggml-cpu-cooperlake.so', sha256: '4480b61e522f502470c14be51d0276d2eba290ce1626f8f72090a51697cbca0c', sizeBytes: 1675656 },
  { path: 'llama-b13023/libggml-cpu-haswell.so', sha256: '458fd2fac2b2006e1c5c74ea2960427b803d7fa62ece7fb376a46db6d9b763ad', sizeBytes: 1480024 },
  { path: 'llama-b13023/libggml-cpu-icelake.so', sha256: 'bd1d33ac11a549eaf3c9499757df944d64949cf07eb5246a36dfc41b6fb8be10', sizeBytes: 1675488 },
  { path: 'llama-b13023/libggml-cpu-ivybridge.so', sha256: 'c65cf101e3b4ce29179ab7bda975d304fddec6ef14bf6357f36055a915cd9121', sizeBytes: 1399264 },
  { path: 'llama-b13023/libggml-cpu-piledriver.so', sha256: '9f018beb556ff2fd758890285269efcf4a4fe6b1591f9abec2cc5e33bef02af1', sizeBytes: 1395168 },
  { path: 'llama-b13023/libggml-cpu-sandybridge.so', sha256: 'c99f0cf5026e5985a8c6ead9af8ce7e580ca768403210b39d084800acb0364f1', sizeBytes: 1376592 },
  { path: 'llama-b13023/libggml-cpu-sapphirerapids.so', sha256: 'e3b0a605119e2875786de0c2252d3342eedcb9a3000f6708f9d0300e9377a17d', sizeBytes: 1921440 },
  { path: 'llama-b13023/libggml-cpu-skylakex.so', sha256: '717c70fae38e3d7340d704559d9d19f27d4499f64ecd4f21efb55b2788e45b7b', sizeBytes: 1663496 },
  { path: 'llama-b13023/libggml-cpu-sse42.so', sha256: '8c240dae96aee4d8ff8b94f5debd8d381411b73bea548eec8c469d8320010582', sizeBytes: 1045672 },
  { path: 'llama-b13023/libggml-cpu-x64.so', sha256: '8d8fbfd91815e6a2c26ce535ae534e611fd8b4cf02bd888686ac7159d278f754', sizeBytes: 1050000 },
  { path: 'llama-b13023/libggml-cpu-zen4.so', sha256: '356fb900c233ddab132261f16d77ad6bb866aa581fef56fdb39f2ab89f1b0200', sizeBytes: 1675656 },
  { path: 'llama-b13023/libggml-rpc.so', sha256: 'ce0a60ec36bb9e82e033554eedc66f3f477aa4e34890271a1690a1bb0a6d9f75', sizeBytes: 343232 },
  { path: 'llama-b13023/libggml.so.1.2.0', sha256: '9793733fafb658222f073e551128f2f5b5862070f063fcb401f4c2e5421cf108', sizeBytes: 55960 },
  { path: 'llama-b13023/libllama-batched-bench-impl.so', sha256: '6fa06814f90fd01ab994d8c3d107117cde928223928a858b302423f20a40827a', sizeBytes: 44656 },
  { path: 'llama-b13023/libllama-bench-impl.so', sha256: '05ed7595e66c107fcf7bf2481c0626e6338cf42ae253009b4a5988f64f346c13', sizeBytes: 490064 },
  { path: 'llama-b13023/libllama-cli-impl.so', sha256: '7ae58d4c94abf20e7c659d03ecd04b203b7f094e188a522d96c3d4327348a8fd', sizeBytes: 268864 },
  { path: 'llama-b13023/libllama-common.so.1.1.1', sha256: 'c757e743485e965ce405d0c1af32ec6fca8b8362885fb16aeb8efd52b9ec4d50', sizeBytes: 7270840 },
  { path: 'llama-b13023/libllama-completion-impl.so', sha256: 'ab8c041951d5f2434d8e806b62ea33184004deabc0415a7deba4307cfd8ec316', sizeBytes: 143768 },
  { path: 'llama-b13023/libllama-fit-params-impl.so', sha256: 'f4ca3bec7390bbb08e757a02a2adc1f3bf700c3320bf593cf7741b1c20f02555', sizeBytes: 44344 },
  { path: 'llama-b13023/libllama-perplexity-impl.so', sha256: 'd7c501ce31b7632a03970149a25aeb728345b0a9c90488a9fdb78dd19164813a', sizeBytes: 164776 },
  { path: 'llama-b13023/libllama-quantize-impl.so', sha256: '469f1af25dedb3541d8da0fa22e753f26f222ee77cb651c5020a9389559c4629', sizeBytes: 120592 },
  { path: 'llama-b13023/libllama-server-impl.so', sha256: '0f14dc89b75d42fdb2cd617f49382c62b4fe638e10c91838e5e784e9e16d265a', sizeBytes: 8079168 },
  { path: 'llama-b13023/libllama.so.1.1.1', sha256: 'eea323d16c8acec2d8fde957b41ffdca7ac89212ab39caa09de7a2ec68f823ce', sizeBytes: 6207488 },
  { path: 'llama-b13023/libmtmd.so.1.1.1', sha256: '55dff74be112bdeb1f045729307f2e898c5bd68ad426a5ad9d3ce66d1b8c6225', sizeBytes: 3051368 },
  { path: 'llama-b13023/llama-cli', sha256: '68b5fef7d3c55932fda607152cc69dc4656c0710aee8671a8e8b41453076c091', sizeBytes: 1559176 },
  { path: 'llama-b13023/llama-server', sha256: '64b624651cdfdff29b73b582f047b108af287096e02d0c67d2528b26a442a30f', sizeBytes: 30872 },
]);

const LLAMA_LINUX_SYSTEM_LIBRARIES = deepFreeze([
  { fileName: 'libcuda.so.1', source: 'nvidia-driver', relativePath: null },
  { fileName: 'libssl.so.3', source: 'system', relativePath: null },
  { fileName: 'libcrypto.so.3', source: 'system', relativePath: null },
  { fileName: 'libstdc++.so.6', source: 'system', relativePath: null },
  { fileName: 'libgcc_s.so.1', source: 'system', relativePath: null },
  { fileName: 'libm.so.6', source: 'system', relativePath: null },
  { fileName: 'libgomp.so.1', source: 'system', relativePath: null },
  { fileName: 'libpthread.so.0', source: 'system', relativePath: null },
  { fileName: 'libdl.so.2', source: 'system', relativePath: null },
  { fileName: 'librt.so.1', source: 'system', relativePath: null },
]);

const B13023_SUMMARY_RUNTIME_ARTIFACTS = deepFreeze({
  'win32-x64': {
    ...SUMMARY_RUNTIME_ARTIFACTS['win32-x64'], ...B13023_LLAMA_CPP_RUNTIME,
    id: 'llama-cpp-b13023-win32-x64-cuda-12.4',
    label: 'llama.cpp b13023 for Windows CUDA 12.4',
    cudaMajor: 12,
    artifacts: [
      ggmlRuntimeArchive(838561947, 'llama-b13023-bin-win-cuda-12.4-x64.zip', 375825095, '78a501b5dd5603aaa9228e50e91d18124e1ddd4f66525d9f7743e22cba670296', 877344029),
      ggmlRuntimeArchive(838556562, 'cudart-llama-bin-win-cuda-12.4-x64.zip', 391443627, '8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6', 574138880),
    ],
  },
  'darwin-arm64': {
    ...SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'], ...B13023_LLAMA_CPP_RUNTIME,
    id: 'llama-cpp-b13023-darwin-arm64-metal',
    label: 'llama.cpp b13023 for macOS Metal',
    artifacts: [
      ggmlRuntimeArchive(838558836, 'llama-b13023-bin-macos-arm64.tar.gz', 17087465, 'aa01858e84cb7fd320f0f99283acdccc39e715d3b49c3fc3c93649bfb1ed76a4', 44147094),
    ],
  },
  'linux-x64': {
    id: 'llama-cpp-b13023-linux-x64-cuda-12.8',
    label: 'llama.cpp b13023 for Linux CUDA 12.8',
    ...B13023_LLAMA_CPP_RUNTIME,
    platform: 'linux',
    arch: 'x64',
    acceleration: 'cuda',
    cudaMajor: 12,
    executableName: 'llama-cli',
    runtimeFamilies: ['llama-cpp-cuda'],
    artifacts: [
      {
        id: 'ggml-llama-cpp-b13023-linux-x64-cuda-12.8',
        ...ggmlRuntimeArchive(838559235, 'llama-b13023-bin-ubuntu-cuda-12.8-x64.tar.gz', 229947602, 'de05c61d09e1d9f91305464ec7d645243c23b0de4ad8da5d8f25b44c584baa46', 293707678),
        license: 'MIT',
        licenseUrl: `https://github.com/ggml-org/llama.cpp/blob/${B13023_LLAMA_CPP_RUNTIME.commit}/LICENSE`,
        architecture: 'x64',
        cudaMajor: 12,
        requiredFiles: [
          ...B13023_LINUX_COMMON_REQUIRED_FILES,
          { path: 'llama-b13023/libggml-cuda.so', sha256: '6e66224a03e3a3cd89904f40eaef244bc5d479b5c337dc200348e5f2eadc74e2', sizeBytes: 232788640 },
        ],
      },
      {
        id: 'ggml-llama-cpp-b13023-cudart-linux-x64-cuda-12.8',
        kind: 'cuda-runtime-archive',
        ...ggmlRuntimeArchive(838553858, 'cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64.tar.gz', 594373365, '697ff7e9c5acfcc49c01198fe888529afdc61cf7f0592e3ecd3be359ec3bdc3c', 868893264),
        architecture: 'x64',
        cudaMajor: 12,
        dynamicLibraryDir: 'cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64',
        license: 'NVIDIA proprietary',
        licenseUrl: 'https://docs.nvidia.com/cuda/eula/index.html',
        requiredFiles: [
          { path: 'cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64/libcublas.so.12', sha256: '18a5df540d156e9aff0363776fefab7884b614f122847b51c3eb1da772048e5c', sizeBytes: 116388640 },
          { path: 'cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64/libcublasLt.so.12', sha256: '974927b9af78cadc0412ea3ab296da791af02c2dd0de5a35b5f0fbb8dc5d0a4d', sizeBytes: 751775824 },
          { path: 'cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64/libcudart.so.12', sha256: 'c3a75b33af334a3486d197dbd1584a2985183ba4688d237a2be5f2f679329920', sizeBytes: 728800 },
        ],
      },
    ],
    requiredDynamicLibraries: [
      { fileName: 'libcudart.so.12', source: 'summary-runtime', relativePath: 'cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64/libcudart.so.12' },
      { fileName: 'libcublas.so.12', source: 'summary-runtime', relativePath: 'cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64/libcublas.so.12' },
      { fileName: 'libcublasLt.so.12', source: 'summary-runtime', relativePath: 'cudart-llama-b13023-bin-ubuntu-cuda-12.8-x64/libcublasLt.so.12' },
      ...LLAMA_LINUX_SYSTEM_LIBRARIES,
    ],
    validationStatus: 'ready',
  },
});

// v0.5.0's CUDA 13.5 build. Existing installs keep using it until Repair.
const SUMMARY_RUNTIME_CUDA13_ARTIFACTS = deepFreeze({
  'win32-x64': {
    ...SUMMARY_RUNTIME_ARTIFACTS['win32-x64'], ...B13023_LLAMA_CPP_RUNTIME,
    id: 'llama-cpp-b13023-win32-x64-cuda-13.5',
    label: 'llama.cpp b13023 for Windows CUDA 13.5',
    cudaMajor: 13,
    artifacts: [
      ggmlRuntimeArchive(838562655, 'llama-b13023-bin-win-cuda-13.5-x64.zip', 234970348, 'ecf64a108432d582b4a448455a3e26db29e05a31391337c9b7c094dfa00f48cf', 293111581),
      ggmlRuntimeArchive(838557733, 'cudart-llama-bin-win-cuda-13.5-x64.zip', 426314199, 'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba', 554866512),
    ],
  },
  'linux-x64': {
    id: 'llama-cpp-b13023-linux-x64-cuda-13.5',
    label: 'llama.cpp b13023 for Linux CUDA 13.5',
    ...B13023_LLAMA_CPP_RUNTIME,
    platform: 'linux',
    arch: 'x64',
    acceleration: 'cuda',
    cudaMajor: 13,
    executableName: 'llama-cli',
    runtimeFamilies: ['llama-cpp-cuda'],
    artifacts: [
      {
        id: 'ggml-llama-cpp-b13023-linux-x64-cuda-13.5',
        ...ggmlRuntimeArchive(838560130, 'llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz', 233870844, '090c3e7d120b3f96553342b9627aee0c911d35546cde52394281a76dfd65db02', 304874262),
        license: 'MIT',
        licenseUrl: `https://github.com/ggml-org/llama.cpp/blob/${B13023_LLAMA_CPP_RUNTIME.commit}/LICENSE`,
        architecture: 'x64',
        cudaMajor: 13,
        requiredFiles: [
          ...B13023_LINUX_COMMON_REQUIRED_FILES,
          { path: 'llama-b13023/libggml-cuda.so', sha256: 'b447b20e93d3f810d6834ad3368e746d6a0e832298bff0fc7fe8ca6c9f87cb47', sizeBytes: 243955224 },
        ],
      },
      {
        id: 'ggml-llama-cpp-b13023-cudart-linux-x64-cuda-13.5',
        kind: 'cuda-runtime-archive',
        ...ggmlRuntimeArchive(838555828, 'cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64.tar.gz', 444080290, 'dcaf53a77192b0a5f3e8831d89ec3467aa9b75729e54dd80f7b1d77eddb02666', 609742080),
        architecture: 'x64',
        cudaMajor: 13,
        dynamicLibraryDir: 'cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64',
        license: 'NVIDIA proprietary',
        licenseUrl: 'https://docs.nvidia.com/cuda/eula/index.html',
        requiredFiles: [
          { path: 'cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64/libcublas.so.13', sha256: 'b43f57b2185afdc10537b8422177edc7c1436f98cced0d2dc216b5acf9eeb00c', sizeBytes: 57282152 },
          { path: 'cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64/libcublasLt.so.13', sha256: '34e7a85fe998f33cff4e66968eb32b86ae973e10a66fc62e9ddb58d37763a1ff', sizeBytes: 551653208 },
          { path: 'cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64/libcudart.so.13', sha256: 'be114eaabb3f3251cf30b6e334be5e8c3cf1b12c0a11c17295a810dd83cc141a', sizeBytes: 806720 },
        ],
      },
    ],
    requiredDynamicLibraries: [
      { fileName: 'libcudart.so.13', source: 'summary-runtime', relativePath: 'cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64/libcudart.so.13' },
      { fileName: 'libcublas.so.13', source: 'summary-runtime', relativePath: 'cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64/libcublas.so.13' },
      { fileName: 'libcublasLt.so.13', source: 'summary-runtime', relativePath: 'cudart-llama-b13023-bin-ubuntu-cuda-13.5-x64/libcublasLt.so.13' },
      ...LLAMA_LINUX_SYSTEM_LIBRARIES,
    ],
    validationStatus: 'ready',
  },
});

const B13171_LLAMA_CPP_RUNTIME = deepFreeze({
  runtime: 'llama.cpp',
  version: 'b13171',
  repository: 'ggml-org/llama.cpp',
  commit: '88405c1afe4557e6e90e078650d94d61a3a568aa',
  releaseUrl: 'https://github.com/ggml-org/llama.cpp/releases/tag/b13171',
});

// The build every new install and Repair gets, for every model.
const UNIFIED_LLAMA_CPP_RUNTIME = B13171_LLAMA_CPP_RUNTIME;

const B13171_LINUX_COMMON_REQUIRED_FILES = deepFreeze([
  { path: 'llama-b13171/LICENSE', sha256: '94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d', sizeBytes: 1078 },
  { path: 'llama-b13171/libggml-base.so.1.2.0', sha256: 'be36db670abf6e4703908ab712c6d27d836c82395f666fc03a9a62805df5997e', sizeBytes: 988232 },
  { path: 'llama-b13171/libggml-cpu-alderlake.so', sha256: '952f553f7b31b754fe399b1e8e53cc950e9b6581b564ceebd4efba4f071707ae', sizeBytes: 1488712 },
  { path: 'llama-b13171/libggml-cpu-cannonlake.so', sha256: '093a6c94502ef5d71f2828ba5069910412490020819f753dff8d43685725e65e', sizeBytes: 1672208 },
  { path: 'llama-b13171/libggml-cpu-cascadelake.so', sha256: 'd29d1165dfddb35f2861e9dfc1ce3769c5fbbee63bff516256217637a67faf87', sizeBytes: 1684200 },
  { path: 'llama-b13171/libggml-cpu-cooperlake.so', sha256: 'b1b29fcd21a964e50e9977298519f807b5522ae7118ccd5455f8cde5565ccd56', sizeBytes: 1684368 },
  { path: 'llama-b13171/libggml-cpu-haswell.so', sha256: '78872bf6a734ba117d292cc98dec02c324f6654368c395a437766d10d4030c41', sizeBytes: 1488712 },
  { path: 'llama-b13171/libggml-cpu-icelake.so', sha256: 'e9a3bfbc407db736b0a63e3948f0f1f66f7ba3b2ca281dd18e524eb288e7138b', sizeBytes: 1684200 },
  { path: 'llama-b13171/libggml-cpu-ivybridge.so', sha256: '9d00eb682ca98b9c6f25d2ba98cfb6a3134a0938096f55f49725b13bf3b5f0f4', sizeBytes: 1412048 },
  { path: 'llama-b13171/libggml-cpu-piledriver.so', sha256: 'bdc06d69874f8b962f6339689b37d15373b513173c8769743d9ade11a456cc6b', sizeBytes: 1412048 },
  { path: 'llama-b13171/libggml-cpu-sandybridge.so', sha256: '80bd99d3c6936684d25eda841f7b5cced1ab3648139c9ba829494f2ea523853c', sizeBytes: 1389496 },
  { path: 'llama-b13171/libggml-cpu-sapphirerapids.so', sha256: 'a90eccb8638b115edc7d0fcbda0e42df3db5bb44bbb6908d067e91932839dacc', sizeBytes: 1930152 },
  { path: 'llama-b13171/libggml-cpu-skylakex.so', sha256: 'e04fdd7e6dd07a39d43149fc0dc0682fd7b8c9ec53e245121efcd1b75069f0a2', sizeBytes: 1672208 },
  { path: 'llama-b13171/libggml-cpu-sse42.so', sha256: 'ec30fd6558cd04c5fe9fb415d7b90edc8268490b60f53762d85919cb94365f2e', sizeBytes: 1058464 },
  { path: 'llama-b13171/libggml-cpu-x64.so', sha256: '851101cc693883cc918c69ab26c06cae1de394bca8f9c4cc6e8c067790ec409c', sizeBytes: 1058576 },
  { path: 'llama-b13171/libggml-cpu-zen4.so', sha256: 'f8a9ddaff22dc4acaf8ba90fd00f539731d0cfd55e8ca4a3b1c160c7ddcabb91', sizeBytes: 1684368 },
  { path: 'llama-b13171/libggml-rpc.so', sha256: 'f483625ba831eb3b9f5732dca9b1baadc81dd09424341968246069a7287e120d', sizeBytes: 343264 },
  { path: 'llama-b13171/libggml.so.1.2.0', sha256: '9793733fafb658222f073e551128f2f5b5862070f063fcb401f4c2e5421cf108', sizeBytes: 55960 },
  { path: 'llama-b13171/libllama-batched-bench-impl.so', sha256: 'b9d2d4dcba332213caedf994c6ff50ad718ab3ebe33419e9de13f166143f4818', sizeBytes: 44656 },
  { path: 'llama-b13171/libllama-bench-impl.so', sha256: '812944e0687d7cc16d95f6d6d0acba65649d519882c011adbda9b610597bce5c', sizeBytes: 490064 },
  { path: 'llama-b13171/libllama-cli-impl.so', sha256: '97226011d3a917ace979394d0a0c4478aa8eae2975b9ee92e64df52290b283ae', sizeBytes: 268744 },
  { path: 'llama-b13171/libllama-common.so.1.1.1', sha256: '18aae55e09e5fddc5ece74135c4118b0c71870b71a8b93ecfbbb0d596551974d', sizeBytes: 7287032 },
  { path: 'llama-b13171/libllama-completion-impl.so', sha256: '6fd54582ff206081b53f057c8f5d5fd771185185e6ed4997af54fc5425a7778f', sizeBytes: 143736 },
  { path: 'llama-b13171/libllama-fit-params-impl.so', sha256: 'e580ffb88b93c7bb2b7084dc208c203fbb62dfd2b2d06114790815ba3ec77d23', sizeBytes: 44344 },
  { path: 'llama-b13171/libllama-perplexity-impl.so', sha256: 'cf8e55eddc88ab8fb63fbf5444736c3cca6518717e78e92ea75909847db0c778', sizeBytes: 164776 },
  { path: 'llama-b13171/libllama-quantize-impl.so', sha256: '469f1af25dedb3541d8da0fa22e753f26f222ee77cb651c5020a9389559c4629', sizeBytes: 120592 },
  { path: 'llama-b13171/libllama-server-impl.so', sha256: '8f5c295f250d6d37e9ae49c595ee1e2166cc196541c02327243810347e7239d0', sizeBytes: 8116536 },
  { path: 'llama-b13171/libllama.so.1.1.1', sha256: '83128b00361c8a9695c1759f5f5772578e6975f1876aee811bc7bd689214f215', sizeBytes: 6296344 },
  { path: 'llama-b13171/libmtmd.so.1.1.1', sha256: '55dff74be112bdeb1f045729307f2e898c5bd68ad426a5ad9d3ce66d1b8c6225', sizeBytes: 3051368 },
  { path: 'llama-b13171/llama-cli', sha256: 'f8ff1a440e49771e3f6457a746e5a1428ab8d879bd8b922acc8e0425f41ed818', sizeBytes: 1559304 },
  { path: 'llama-b13171/llama-server', sha256: 'd45a47b24d10ce26808e3251bb7cff0b6dae4270e5c47ec885e6fca09f715010', sizeBytes: 30872 },
]);

const CURRENT_SUMMARY_RUNTIME_ARTIFACTS = deepFreeze({
  'win32-x64': {
    ...SUMMARY_RUNTIME_ARTIFACTS['win32-x64'], ...B13171_LLAMA_CPP_RUNTIME,
    id: 'llama-cpp-b13171-win32-x64-cuda-13.5',
    label: 'llama.cpp b13171 for Windows CUDA 13.5',
    cudaMajor: 13,
    artifacts: [
      ggmlRuntimeArchive(864133954, 'llama-b13171-bin-win-cuda-13.5-x64.zip', 236039904, 'a3dda258640781774c571ad944708a854f8058970c5a64494c8e9af7d13b106a', 294578973),
      ggmlRuntimeArchive(864126550, 'cudart-llama-bin-win-cuda-13.5-x64.zip', 426314199, 'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba', 554866512),
    ],
  },
  'darwin-arm64': {
    ...SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'], ...B13171_LLAMA_CPP_RUNTIME,
    id: 'llama-cpp-b13171-darwin-arm64-metal',
    label: 'llama.cpp b13171 for macOS Metal',
    artifacts: [
      ggmlRuntimeArchive(864127653, 'llama-b13171-bin-macos-arm64.tar.gz', 17281988, '2aabc6be47f7287c30c734c6af2118a765b8e1db17bde84af3a34c134561d84b', 44905494),
    ],
  },
  'linux-x64': {
    id: 'llama-cpp-b13171-linux-x64-cuda-13.5',
    label: 'llama.cpp b13171 for Linux CUDA 13.5',
    ...B13171_LLAMA_CPP_RUNTIME,
    platform: 'linux',
    arch: 'x64',
    acceleration: 'cuda',
    cudaMajor: 13,
    executableName: 'llama-cli',
    runtimeFamilies: ['llama-cpp-cuda'],
    artifacts: [
      {
        id: 'ggml-llama-cpp-b13171-linux-x64-cuda-13.5',
        ...ggmlRuntimeArchive(864129057, 'llama-b13171-bin-ubuntu-cuda-13.5-x64.tar.gz', 235030143, '1ebb1a1c3a1bd818a7f8e626ce1722c29cfec232636425f0b5ae750e0d493116', 306984542),
        license: 'MIT',
        licenseUrl: `https://github.com/ggml-org/llama.cpp/blob/${B13171_LLAMA_CPP_RUNTIME.commit}/LICENSE`,
        architecture: 'x64',
        cudaMajor: 13,
        requiredFiles: [
          ...B13171_LINUX_COMMON_REQUIRED_FILES,
          { path: 'llama-b13171/libggml-cuda.so', sha256: '37bb35f8b1477cbef104d7156e0ecb797622cd6c25263edee288bed0b3a10a08', sizeBytes: 245772352 },
        ],
      },
      {
        id: 'ggml-llama-cpp-b13171-cudart-linux-x64-cuda-13.5',
        kind: 'cuda-runtime-archive',
        ...ggmlRuntimeArchive(864124183, 'cudart-llama-b13171-bin-ubuntu-cuda-13.5-x64.tar.gz', 444078997, '857bdea2a7756053af923f8773f994c2c249dd338c67a7708a3ba7c28e5b033f', 609742080),
        architecture: 'x64',
        cudaMajor: 13,
        dynamicLibraryDir: 'cudart-llama-b13171-bin-ubuntu-cuda-13.5-x64',
        license: 'NVIDIA proprietary',
        licenseUrl: 'https://docs.nvidia.com/cuda/eula/index.html',
        requiredFiles: [
          { path: 'cudart-llama-b13171-bin-ubuntu-cuda-13.5-x64/libcublas.so.13', sha256: 'b43f57b2185afdc10537b8422177edc7c1436f98cced0d2dc216b5acf9eeb00c', sizeBytes: 57282152 },
          { path: 'cudart-llama-b13171-bin-ubuntu-cuda-13.5-x64/libcublasLt.so.13', sha256: '34e7a85fe998f33cff4e66968eb32b86ae973e10a66fc62e9ddb58d37763a1ff', sizeBytes: 551653208 },
          { path: 'cudart-llama-b13171-bin-ubuntu-cuda-13.5-x64/libcudart.so.13', sha256: 'be114eaabb3f3251cf30b6e334be5e8c3cf1b12c0a11c17295a810dd83cc141a', sizeBytes: 806720 },
        ],
      },
    ],
    requiredDynamicLibraries: [
      { fileName: 'libcudart.so.13', source: 'summary-runtime', relativePath: 'cudart-llama-b13171-bin-ubuntu-cuda-13.5-x64/libcudart.so.13' },
      { fileName: 'libcublas.so.13', source: 'summary-runtime', relativePath: 'cudart-llama-b13171-bin-ubuntu-cuda-13.5-x64/libcublas.so.13' },
      { fileName: 'libcublasLt.so.13', source: 'summary-runtime', relativePath: 'cudart-llama-b13171-bin-ubuntu-cuda-13.5-x64/libcublasLt.so.13' },
      ...LLAMA_LINUX_SYSTEM_LIBRARIES,
    ],
    validationStatus: 'ready',
  },
});

const LEGACY_SUMMARY_RUNTIME_IDS = Object.freeze([
  SUMMARY_RUNTIME_CUDA13_ARTIFACTS['win32-x64'].id,
  B13023_SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].id,
  SUMMARY_RUNTIME_CUDA13_ARTIFACTS['linux-x64'].id,
  SUMMARY_RUNTIME_ARTIFACTS['win32-x64'].id,
  SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].id,
  SUMMARY_RUNTIME_ARTIFACTS['linux-x64'].id,
  B12631_SUMMARY_RUNTIME_ARTIFACTS['win32-x64'].id,
  B12631_SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'].id,
  B12631_SUMMARY_RUNTIME_ARTIFACTS['linux-x64'].id,
]);

const GEMMA_SUMMARY_RUNTIME_ARTIFACTS = deepFreeze({
  'win32-x64': B13023_SUMMARY_RUNTIME_ARTIFACTS['win32-x64'],
  'darwin-arm64': B13023_SUMMARY_RUNTIME_ARTIFACTS['darwin-arm64'],
  'linux-x64': B13023_SUMMARY_RUNTIME_ARTIFACTS['linux-x64'],
});

function buildHuggingFaceModelSource({ repo, revision, fileName, repoPath = null, sha256, sizeBytes, files = null }) {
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
      license: 'apache-2.0',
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
    license: 'apache-2.0',
    lfsSha256: sha256,
    sizeBytes,
    downloadUrl: `https://huggingface.co/${repo}/resolve/${revision}/${remotePath}`,
  };
}

const SUMMARY_MODEL_SOURCES = deepFreeze({
  'qwen3.5-9b-q4-k-m': buildHuggingFaceModelSource({
    repo: 'unsloth/Qwen3.5-9B-GGUF',
    revision: '3885219b6810b007914f3a7950a8d1b469d598a5',
    fileName: 'Qwen3.5-9B-Q4_K_M.gguf',
    sha256: '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8',
    sizeBytes: 5680522464,
  }),
  'qwen3.5-4b-q4-k-m': buildHuggingFaceModelSource({
    repo: 'unsloth/Qwen3.5-4B-GGUF',
    revision: 'e87f176479d0855a907a41277aca2f8ee7a09523',
    fileName: 'Qwen3.5-4B-Q4_K_M.gguf',
    sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
    sizeBytes: 2740937888,
  }),
  'gemma-4-e4b': buildHuggingFaceModelSource({
    repo: 'ggml-org/gemma-4-E4B-it-GGUF', revision: '8903cb408c7df39cde2ed15fac397e6d7be92951',
    fileName: 'gemma-4-E4B-it-Q4_0.gguf', sha256: 'a555b900214b477d8880e7832e0b8925e139b0159640036b09fe472b6f2097f2', sizeBytes: 4590807392,
  }),
  'gemma-4-12b': buildHuggingFaceModelSource({
    repo: 'ggml-org/gemma-4-12B-it-GGUF', revision: '501d13dba70e3c02b1b12c78fd9e6b08ad413960',
    fileName: 'gemma-4-12B-it-Q4_0.gguf', sha256: '3712b9bd32cae83a22f67ee7a4466d8d7a4f21646ac8a07d19bf9418e8767a70', sizeBytes: 7219673216,
  }),
  'inkling-2-mini': buildHuggingFaceModelSource({
    repo: 'ggml-org/Inkling-2-Mini-GGUF', revision: 'e8a2cecf0e78914f07cc27b9be711a9b2c7561d9',
    fileName: 'Inkling-2-Mini-IQ4_NL.gguf', sha256: 'cbdf3fa9dc50a4124977980f37da4f1fa764b0cfe800d275cd43d26ce2a81af4', sizeBytes: 17627940768,
  }),
  'bonsai-2-9b-q2-0': buildHuggingFaceModelSource({
    repo: 'prism-ml/Ternary-Bonsai-2-9B-gguf', revision: '82265ccc78ddaac4700286a35e9badcc32376dd9',
    fileName: 'Ternary-Bonsai-2-9B-Q2_0.gguf', sha256: '1f884aa56aacd2bbbb2e4b7abaead2b1102b74a9c75a23fc33dab916813a384d', sizeBytes: 2556640128,
  }),
  'bonsai-2-27b-q2-0': buildHuggingFaceModelSource({
    repo: 'prism-ml/Ternary-Bonsai-2-27B-gguf', revision: '839bd57023c1558945afea70a74fa83c054f35f9',
    fileName: 'Ternary-Bonsai-2-27B-Q2_0.gguf', sha256: '4f99aed01b8a877e153f9aa6569a4440fe17c59701cc0953e36d7f460549e70e', sizeBytes: 7626008928,
  }),
  'bonsai-2.5-27b-q2-0': buildHuggingFaceModelSource({
    repo: 'prism-ml/Ternary-Bonsai-2.5-27B-GGUF', revision: '28a7093cc25bc151cc2b284c5570f12ce343fdcf',
    fileName: 'Ternary-Bonsai-2.5-27B-Q2_0.gguf', sha256: '84496171ca79d4d33fb45612a2afd8303ec494baf916281023b7dc9cb3b3b9fa', sizeBytes: 7673194848,
  }),
  'ministral-3-14b': buildHuggingFaceModelSource({
    repo: 'unsloth/Ministral-3-14B-Instruct-2512-GGUF', revision: '9b948841b705cc11285ff274b84ba6c885908b19',
    fileName: 'Ministral-3-14B-Instruct-2512-Q4_K_M.gguf', sha256: '76ce697c065f2e40f1e8e958118b02cab38e2c10a6015f7d7908036a292dc8c8', sizeBytes: 8239067840,
  }),
  'gemma-4-26b-a4b': buildHuggingFaceModelSource({
    repo: 'ggml-org/gemma-4-26B-A4B-it-GGUF', revision: '1ca99aae748b4b01f609fa51eb23682ee5f00b85',
    fileName: 'gemma-4-26B-A4B-it-Q4_0.gguf', sha256: 'd208665ab1cd3a69f7a9a4bc59430e8448c8093d9b06334f566ac59d6d504a03', sizeBytes: 14618145824,
  }),
  'qwen3.8-27b': buildHuggingFaceModelSource({
    repo: 'unsloth/Qwen3.8-27B-GGUF', revision: '4af51b3542f775b0a8e4b310bfb3f17e01c306c9',
    fileName: 'Qwen3.8-27B-UD-Q4_K_M.gguf', sha256: '1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529', sizeBytes: 16564259744,
  }),
  'qwen4-35b-a3b': buildHuggingFaceModelSource({
    repo: 'unsloth/Qwen4-35B-A3B-GGUF',
    revision: '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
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

function gemmaSummaryModel(id, label, description, memoryGuidance, { tier = 'balanced', runtimeCatalog = 'gemma' } = {}) {
  return {
    id, label, description, memoryGuidance,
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

const RETIRED_SUMMARY_MODELS = deepFreeze([
  {
    id: 'bonsai-2-27b-q2-0',
    label: 'Bonsai 2 27B',
    description: 'Replaced by Bonsai 2.5 27B. Existing local files stay usable until removed.',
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
        id: 'qwen3.5-4b-q4-k-m',
        label: 'Qwen3.5 4B',
        description: 'Uses less memory for quick recaps and simple questions.',
        tier: 'compact',
        memoryGuidance: { gpu: 6, unified: 8 },
        family: 'Qwen3.5',
        runtime: 'llama.cpp',
        runtimeCatalog: 'b13023',
        role: 'lowMemoryReplacement',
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
      gemmaSummaryModel('gemma-4-e4b', 'Gemma 4 E4B', 'An option for follow-up questions about details across recordings.', { gpu: 8, unified: 16, minRuntimeBytes: 5331582976 }, { tier: 'balanced', runtimeCatalog: 'gemma' }),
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
      {
        id: 'ministral-3-14b',
        label: 'Ministral 3 14B',
        description: 'Fast non-reasoning 14B instruction model for crisp answers and recaps.',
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
      gemmaSummaryModel('gemma-4-26b-a4b', 'Gemma 4 26B-A4B', 'Mixture-of-experts model with fast 4B-active decode for deeper cross-recording questions.', { gpu: 16, unified: 24 }, { tier: 'high-capability', runtimeCatalog: 'b13023' }),
      {
        id: 'qwen3.8-27b',
        label: 'Qwen 3.8 27B',
        description: 'High-capability 27B hybrid-attention model for demanding analysis on workstation hardware.',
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
