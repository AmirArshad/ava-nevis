'use strict';

const { normalizeDistributionCapabilities } = require('../main/distribution-mode');
const { getSummaryRuntimeCudaMajor } = require('../ai-addon-state');

// llama.cpp #33682 (CUDA q8_0 sparse flash attention) is in b13171 and not in
// b13023, so earlier installed runtimes keep the default f16 cache until Repair.
const MIN_QUANTIZED_KV_BUILD = 13171;

// Models measured with a q8_0 cache at 32k context (docs/development/V0_5_1_RUNTIME_UPGRADES.md).
const QUANTIZED_KV_MODEL_IDS = Object.freeze([
  'qwen3.5-9b-q4-k-m',
  'qwen3.5-4b-q4-k-m',
  'gemma-4-12b',
  'bonsai-2.5-27b-q2-0',
]);

/**
 * Returns 'q8_0' only for a measured model on a Windows CUDA 13 build that holds the
 * fix, otherwise null (llama.cpp's default cache). Linux and macOS stay off until they
 * are tested on real hardware. Store builds stay off because their bundled runtime's
 * build is not verified.
 */
function getSummaryKvCacheType({ artifact, runtimeArtifact, distributionMode } = {}) {
  if (!QUANTIZED_KV_MODEL_IDS.includes(artifact?.modelId)) return null;
  if (!normalizeDistributionCapabilities(distributionMode).allowsRuntimeCodeDownload) return null;
  if (runtimeArtifact?.platform !== 'win32' || getSummaryRuntimeCudaMajor(runtimeArtifact) !== 13) return null;
  const build = /^llama-cpp-b(\d+)-/.exec(String(runtimeArtifact?.id || ''));
  return build && Number(build[1]) >= MIN_QUANTIZED_KV_BUILD ? 'q8_0' : null;
}

/** The inference descriptor for the Python runner, with the cache type when it applies. */
function withSummaryKvCacheType(inference, options) {
  const kvCacheType = getSummaryKvCacheType(options);
  return kvCacheType ? { ...inference, kvCacheType } : inference;
}

module.exports = {
  MIN_QUANTIZED_KV_BUILD,
  QUANTIZED_KV_MODEL_IDS,
  getSummaryKvCacheType,
  withSummaryKvCacheType,
};
