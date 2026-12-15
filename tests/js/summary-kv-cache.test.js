const test = require('node:test');
const assert = require('node:assert/strict');

const {
  AI_MODEL_CATALOG,
  getSummaryArtifactForPlatform,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeById,
} = require('../../src/ai-addon-state');
const {
  QUANTIZED_KV_MODEL_IDS,
  getSummaryKvCacheType,
  withSummaryKvCacheType,
} = require('../../src/ai-addon/summary-kv-cache');

function pair(modelId, platform, arch) {
  return {
    artifact: getSummaryArtifactForPlatform(modelId, platform, arch),
    runtimeArtifact: getSummaryRuntimeArtifactForPlatform(platform, arch, undefined, modelId),
  };
}

test('every measured model gets a q8_0 KV cache on the current Windows and Linux CUDA build', () => {
  const catalogIds = AI_MODEL_CATALOG.summary.models.map((model) => model.id);
  for (const modelId of QUANTIZED_KV_MODEL_IDS) {
    assert.ok(catalogIds.includes(modelId), modelId);
    assert.equal(getSummaryKvCacheType(pair(modelId, 'win32', 'x64')), 'q8_0', modelId);
    assert.equal(getSummaryKvCacheType(pair(modelId, 'linux', 'x64')), 'q8_0', modelId);
  }
});

test('the KV cache stays at the default on macOS, for unmeasured models and in Store builds', () => {
  const measured = QUANTIZED_KV_MODEL_IDS[0];
  assert.equal(getSummaryKvCacheType(pair(measured, 'darwin', 'arm64')), null);
  assert.equal(getSummaryKvCacheType({ ...pair(measured, 'win32', 'x64'), distributionMode: 'store' }), null);
  for (const { id } of AI_MODEL_CATALOG.summary.models) {
    if (!QUANTIZED_KV_MODEL_IDS.includes(id)) {
      assert.equal(getSummaryKvCacheType(pair(id, 'win32', 'x64')), null, id);
    }
  }
});

test('runtimes from earlier releases never get a quantized KV cache', () => {
  const { artifact } = pair(QUANTIZED_KV_MODEL_IDS[0], 'win32', 'x64');
  for (const id of [
    'llama-cpp-b13023-win32-x64-cuda-13.5',
    'llama-cpp-b13023-linux-x64-cuda-13.5',
    'llama-cpp-b13023-win32-x64-cuda-12.4',
    'llama-cpp-b9173-win32-x64-cuda-12.4',
    'llama-cpp-v0.3.0-linux-x64-cuda-12.8',
  ]) {
    const runtimeArtifact = getSummaryRuntimeById(id);
    assert.ok(runtimeArtifact, id);
    assert.equal(getSummaryKvCacheType({ artifact, runtimeArtifact }), null, id);
  }
  assert.equal(getSummaryKvCacheType({ artifact, runtimeArtifact: null }), null);
  assert.equal(getSummaryKvCacheType(), null);
});

test('the runner descriptor carries the cache type only when it applies and leaves the catalog untouched', () => {
  const options = pair(QUANTIZED_KV_MODEL_IDS[0], 'win32', 'x64');
  assert.equal(withSummaryKvCacheType(options.artifact.inference, options).kvCacheType, 'q8_0');
  assert.equal('kvCacheType' in options.artifact.inference, false);
  assert.equal(withSummaryKvCacheType(options.artifact.inference, { ...options, runtimeArtifact: null }), options.artifact.inference);
});
