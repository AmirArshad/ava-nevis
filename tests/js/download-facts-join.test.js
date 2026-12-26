'use strict';

// End-to-end join: real main-process status calls fed directly into the renderer's describeDownloadFacts.

const test = require('node:test');
const assert = require('node:assert/strict');

const { getStatus: getParakeetStatus } = require('../../src/main/parakeet-setup');
const qwen = require('../../src/main/qwen3-asr-setup');
const { checkAiAddonSetupStatus } = require('../../src/ai-addon/manifest-store');
const { describeDownloadFacts } = require('../../src/renderer/download-facts-helpers');
const { DIRECT, tempRoot } = require('./parakeet-install-fixture');

function assertCleanRenderedView(view, label) {
  assert.ok(view && typeof view === 'object', label);
  const texts = [
    view.total.text,
    view.total.label,
    view.total.exact,
    view.breakdown,
    ...view.sources,
    ...view.parts.flatMap((part) => [part.heading, ...part.lines.flatMap((line) => [line.text, line.code])]),
  ];
  for (const text of texts) {
    assert.equal(typeof text, 'string', `${label}: expected string`);
    assert.doesNotMatch(text, /\b(undefined|null|NaN)\b/, `${label}: bad token in "${text}"`);
    assert.doesNotMatch(text, /[\r\n]/, `${label}: unexpected newline in "${text}"`);
  }
  assert.match(view.total.text, /^Download (up to )?\d/, `${label}: total should be known, got "${view.total.text}"`);
  assert.ok(view.total.exact.endsWith('bytes') || view.total.exact.endsWith('byte'), `${label}: exact bytes missing`);
  assert.ok(view.sources.length >= 1, `${label}: at least one source line`);
  assert.ok(view.parts.length >= 1, `${label}: at least one detail part`);
}

test('join: real Parakeet status (CPU and CUDA) renders exact size, CC BY 4.0, and AvaNevis copy + original', (t) => {
  const { userDataDir } = tempRoot(t);
  const status = getParakeetStatus({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    distributionMode: DIRECT,
    cudaAvailable: true,
    preferredDevice: 'cpu',
  });

  const cpuView = describeDownloadFacts(status.downloadFacts);
  assertCleanRenderedView(cpuView, 'parakeet-cpu');
  assert.ok(cpuView.sources.some((line) => line.includes('huggingface.co') && line.includes('CC BY 4.0')));
  assert.ok(!cpuView.sources.some((line) => /apache/i.test(line)), 'desktop Parakeet must not claim Apache');
  const modelPart = cpuView.parts.find((part) => part.heading.startsWith('Model:'));
  assert.ok(modelPart, 'Parakeet CPU should have a Model part');
  assert.ok(modelPart.lines.some((line) => line.text.startsWith("From AvaNevis's copy")));
  assert.ok(modelPart.lines.some((line) => line.text.startsWith('Original:')));
  assert.equal(modelPart.lines.at(-1).text, 'License: CC BY 4.0');

  const cudaAdapter = status.availableAdapters.find((adapter) => adapter.device === 'cuda');
  assert.ok(cudaAdapter && cudaAdapter.downloadFacts, 'CUDA adapter should carry downloadFacts');
  const cudaView = describeDownloadFacts(cudaAdapter.downloadFacts);
  assertCleanRenderedView(cudaView, 'parakeet-cuda');
  assert.match(cudaView.breakdown, /Runtime /);
  assert.ok(cudaView.sources.some((line) => line.startsWith('Runtime · files.pythonhosted.org')));
});

test('join: real Qwen3-ASR status renders exact 0.6B byte count (1,006,809,760 bytes) and confirmed licences', async (t) => {
  const { userDataDir } = tempRoot(t);
  const status = await qwen.getStatus({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    device: 'cpu',
    cpuSupportsAvx2: true,
    hasCuda13: true,
    totalRamBytes: 2 ** 35,
    freeRamBytes: 2 ** 34,
    distributionMode: DIRECT,
  });

  const smallModel = status.models.find((model) => model.id === 'qwen3-asr-0.6b');
  assert.ok(smallModel && smallModel.downloadFacts, 'Qwen3-ASR 0.6B should carry downloadFacts');
  const view = describeDownloadFacts(smallModel.downloadFacts);
  assertCleanRenderedView(view, 'qwen3-asr-0.6b');
  assert.ok(view.sources.some((line) => line.includes('huggingface.co') && line.includes('Apache 2.0')));
  assert.ok(view.sources.some((line) => line.includes('github.com') && line.includes('MIT')));
  const modelPart = view.parts.find((part) => part.heading.startsWith('Model:'));
  assert.ok(modelPart, 'Qwen3-ASR 0.6B should have a Model part');
  assert.ok(modelPart.heading.includes('1,006,809,760 bytes'), `expected exact 0.6B bytes in "${modelPart.heading}"`);
  assert.ok(modelPart.lines.some((line) => line.text.startsWith("From AvaNevis's copy")));
  assert.ok(modelPart.lines.some((line) => line.text.startsWith('Original:')));
  assert.equal(modelPart.lines.at(-1).text, 'License: Apache 2.0');
});

test('join: real Speaker Identification and Summaries & Chat status render expected sources and licence confirmation', async (t) => {
  const { userDataDir } = tempRoot(t);
  const status = await checkAiAddonSetupStatus({
    userDataDir,
    platform: 'win32',
    arch: 'x64',
    distributionMode: DIRECT,
    env: {},
  });

  const diarView = describeDownloadFacts(status.features.diarization.storage.downloadFacts);
  assertCleanRenderedView(diarView, 'diarization');
  assert.ok(diarView.sources.some((line) => line.startsWith('huggingface.co')));
  assert.ok(diarView.parts[0].lines.some((line) => line.text.startsWith("From AvaNevis's copy")));
  assert.ok(diarView.parts[0].lines.some((line) => line.text.startsWith('Original:')));
  assert.notEqual(diarView.parts[0].lines.at(-1).text, 'License: see third-party notices');

  const offeredModels = status.summaryLibrary.models.filter((row) => row.downloadFacts);
  assert.ok(offeredModels.length >= 1, 'expected at least one offered Summaries & Chat model');
  for (const row of offeredModels) {
    const view = describeDownloadFacts(row.downloadFacts);
    assertCleanRenderedView(view, `summary:${row.modelId}`);
    // Model licences are unconfirmed until the owner verifies each model; never show Apache 2.0 yet.
    assert.ok(!view.sources.some((line) => /apache/i.test(line)), `${row.modelId}: must not name unconfirmed Apache`);
    const modelPart = view.parts.find((part) => part.heading.startsWith('Model:'));
    assert.ok(modelPart, `${row.modelId}: missing Model part`);
    assert.equal(modelPart.lines.at(-1).text, 'License: see third-party notices');
    const runtimePart = view.parts.find((part) => part.heading.startsWith('Runtime:'));
    if (runtimePart) {
      assert.ok(view.sources.some((line) => line.startsWith('Runtime · api.github.com') && !/MIT|Apache|NVIDIA/i.test(line)));
      assert.equal(runtimePart.lines.at(-1).text, 'License: see third-party notices');
    }
  }
});
