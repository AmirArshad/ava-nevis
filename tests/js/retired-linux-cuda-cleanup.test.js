'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  LINUX_CUDA_RECOVERY_DIR_PATTERN,
  cleanupRetiredLinuxCudaArtifacts,
  hasLegacyCuda12SummaryRuntime,
  listLegacyCuda12SummaryRuntimeIds,
} = require('../../src/main-process/retired-linux-cuda-cleanup');
const { AI_MODEL_CATALOG } = require('../../src/ai-addon-state');

const LEGACY_RUNTIME_ID = 'llama-cpp-b13023-linux-x64-cuda-12.8';

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-h7-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(filePath, content = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function seedManagedTree(userData) {
  const cuda = path.join(userData, 'ai-addons', 'cuda');
  writeFile(path.join(cuda, 'python', 'nvidia', 'cublas', 'lib', 'libcublas.so.12'), 'cublas');
  writeFile(path.join(cuda, 'python', 'nvidia', 'cuda_runtime', 'lib', 'libcudart.so.12'), 'cudart');
  writeFile(path.join(cuda, 'wheelhouse', 'nvidia_cublas_cu12-12.8.4.1-py3-none-manylinux_2_27_x86_64.whl'), 'wheel');
  writeFile(path.join(cuda, 'wheel-stage-123', 'partial.whl'), 'partial');
  writeFile(path.join(cuda, 'python.staging-456', 'nvidia', 'x.so.12'), 'staging');
  writeFile(path.join(cuda, 'python.tombstone-789', 'nvidia', 'y.so.12'), 'tombstone');
  return cuda;
}

test('the legacy CUDA 12 Summaries runtime ids come from the catalog', () => {
  assert.deepEqual(listLegacyCuda12SummaryRuntimeIds(AI_MODEL_CATALOG), [
    'llama-cpp-b12631-linux-x64-cuda-12.8',
    'llama-cpp-b13023-linux-x64-cuda-12.8',
    'llama-cpp-v0.3.0-linux-x64-cuda-12.8',
  ]);
  assert.deepEqual(listLegacyCuda12SummaryRuntimeIds(null), []);
  for (const name of ['wheel-stage-1', 'python.staging-a', 'python.tombstone-b']) {
    assert.equal(LINUX_CUDA_RECOVERY_DIR_PATTERN.test(name), true, name);
  }
  for (const name of ['python', 'wheelhouse', 'windows', 'python.staging', 'python.other-1', 'wheel-stage-']) {
    assert.equal(LINUX_CUDA_RECOVERY_DIR_PATTERN.test(name), false, name);
  }
});

test('with no legacy CUDA 12 Summaries runtime the whole managed tree and its leftovers are removed', async (t) => {
  const userData = path.join(makeTemp(t), 'userData');
  const cuda = seedManagedTree(userData);
  // A CUDA 13 runtime does not need the managed tree.
  writeFile(path.join(userData, 'ai-addons', 'runtimes', 'llama-cpp', 'llama-cpp-b13023-linux-x64-cuda-13.1', 'llama-server'));
  assert.equal(hasLegacyCuda12SummaryRuntime({ userDataDir: userData }), false);

  const report = await cleanupRetiredLinuxCudaArtifacts({ userDataDir: userData, platform: 'linux' });
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.refused, []);
  assert.deepEqual(report.kept, []);
  assert.equal(report.keptManagedRuntimeForLegacySummaries, false);
  assert.equal(report.removed.length, 5);
  assert.equal(path.basename(report.removed.at(-1)), 'python', 'the active tree is removed last');
  assert.equal(fs.existsSync(cuda), false, 'the empty jail folder is removed');
  assert.equal(fs.existsSync(path.join(userData, 'ai-addons', 'runtimes', 'llama-cpp', 'llama-cpp-b13023-linux-x64-cuda-13.1', 'llama-server')), true);

  const again = await cleanupRetiredLinuxCudaArtifacts({ userDataDir: userData, platform: 'linux' });
  assert.deepEqual([again.removed, again.kept, again.errors, again.refused], [[], [], [], []]);
});

test('a legacy CUDA 12 Summaries runtime keeps the managed tree until Repair removes that runtime', async (t) => {
  for (const legacyPath of [
    ['ai-addons', 'runtimes', 'llama-cpp', LEGACY_RUNTIME_ID, 'llama-server'],
    ['ai-addons', 'models', 'summary', 'qwen3-4b', 'runtime', 'linux-x64', 'llama-server'],
  ]) {
    const userData = path.join(makeTemp(t), 'userData');
    const cuda = seedManagedTree(userData);
    writeFile(path.join(cuda, 'windows', 'keep.txt'));
    writeFile(path.join(userData, ...legacyPath));
    assert.equal(hasLegacyCuda12SummaryRuntime({ userDataDir: userData }), true);

    const report = await cleanupRetiredLinuxCudaArtifacts({ userDataDir: userData, platform: 'linux' });
    assert.deepEqual(report.errors, []);
    assert.equal(report.keptManagedRuntimeForLegacySummaries, true);
    assert.deepEqual(report.removed.map((entry) => path.basename(entry)).sort(), [
      'python.staging-456', 'python.tombstone-789', 'wheel-stage-123', 'wheelhouse',
    ]);
    assert.deepEqual(report.kept.map((entry) => path.basename(entry)).sort(), ['python', 'windows']);
    assert.equal(fs.readFileSync(path.join(cuda, 'python', 'nvidia', 'cublas', 'lib', 'libcublas.so.12'), 'utf8'), 'cublas');
    assert.equal(fs.existsSync(path.join(cuda, 'windows', 'keep.txt')), true, 'unknown entries are kept');

    // Repair deletes the legacy runtime; the next start removes the tree.
    fs.rmSync(path.join(userData, ...legacyPath.slice(0, -1)), { recursive: true });
    const after = await cleanupRetiredLinuxCudaArtifacts({ userDataDir: userData, platform: 'linux' });
    assert.equal(after.keptManagedRuntimeForLegacySummaries, false);
    assert.deepEqual(after.removed.map((entry) => path.basename(entry)), ['python']);
    assert.deepEqual(after.kept.map((entry) => path.basename(entry)), ['windows']);
    assert.equal(fs.existsSync(cuda), true, 'the jail stays while another entry is kept');
  }
});

test('the cleanup refuses a linked jail, stops when asked and does nothing off Linux', async (t) => {
  const root = makeTemp(t);
  const userData = path.join(root, 'userData');
  const outside = path.join(root, 'outside');
  writeFile(path.join(outside, 'python', 'precious.txt'), 'keep');
  fs.mkdirSync(path.join(userData, 'ai-addons'), { recursive: true });
  fs.symlinkSync(outside, path.join(userData, 'ai-addons', 'cuda'));

  const linked = await cleanupRetiredLinuxCudaArtifacts({ userDataDir: userData, platform: 'linux' });
  assert.deepEqual(linked.removed, []);
  assert.equal(linked.refused.length, 1);
  assert.equal(fs.readFileSync(path.join(outside, 'python', 'precious.txt'), 'utf8'), 'keep');

  const linkedEntry = path.join(makeTemp(t), 'userData');
  const cuda = path.join(linkedEntry, 'ai-addons', 'cuda');
  fs.mkdirSync(cuda, { recursive: true });
  fs.symlinkSync(path.join(outside, 'python'), path.join(cuda, 'python'));
  const entryReport = await cleanupRetiredLinuxCudaArtifacts({ userDataDir: linkedEntry, platform: 'linux' });
  assert.deepEqual(entryReport.removed, []);
  assert.equal(entryReport.refused.length, 1);
  assert.equal(fs.readFileSync(path.join(outside, 'python', 'precious.txt'), 'utf8'), 'keep');

  const stopped = path.join(makeTemp(t), 'userData');
  seedManagedTree(stopped);
  const stopReport = await cleanupRetiredLinuxCudaArtifacts({
    userDataDir: stopped, platform: 'linux', shouldContinue: () => false,
  });
  assert.equal(stopReport.stopped, true);
  assert.deepEqual(stopReport.removed, []);
  assert.equal(fs.existsSync(path.join(stopped, 'ai-addons', 'cuda', 'python')), true);

  for (const platform of ['win32', 'darwin']) {
    const report = await cleanupRetiredLinuxCudaArtifacts({ userDataDir: stopped, platform });
    assert.deepEqual([report.removed, report.refused, report.errors], [[], [], []]);
  }
  assert.equal(fs.existsSync(path.join(stopped, 'ai-addons', 'cuda', 'wheelhouse')), true);
  const missing = await cleanupRetiredLinuxCudaArtifacts({ userDataDir: path.join(root, 'none'), platform: 'linux' });
  assert.deepEqual([missing.removed, missing.refused, missing.errors], [[], [], []]);
});
