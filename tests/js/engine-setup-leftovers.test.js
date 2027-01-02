'use strict';

// What an interrupted set-up of either speech engine leaves, and what the next start makes of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanupEngineSetupLeftovers } = require('../../src/main/transcription/engine-setup-leftovers');
const { createStartupCleanup } = require('../../src/main/startup-cleanup');
const { createAsyncActionQueue } = require('../../src/main/ai-compute-queue');
const { modelDir, runtimeDir, stagingDir, vadDir } = require('../../src/main/parakeet-setup');
const catalog = require('../../src/main/transcription-engine-catalog');
const { QWEN3_ASR_DEFAULT_MODEL_ID, getQwen3AsrModelSpec } = require('../../src/main/qwen3-asr-catalog');
const { getQwen3AsrModelDir, getQwen3AsrRuntimeDir, getQwen3AsrStagingRoot } = require('../../src/main/qwen3-asr-runtime');
const { tempRoot, write } = require('./parakeet-install-fixture');

const OP_A = '2f0d6b1e-9a4c-4f21-8b77-1c3d5e7f9a01';
const OP_B = '7c91a0d4-33be-4c0a-9f52-6ab8d0e14c22';
const QWEN_MODEL = getQwen3AsrModelSpec(QWEN3_ASR_DEFAULT_MODEL_ID);

/** Every folder that a set-up moves into place, with the name it gives the older copy. */
function partsOf(userDataDir) {
  const qwen = (dir) => [dir, `${dir}.backup-${OP_A}`];
  const parakeet = (dir) => [dir, `${dir}.previous`];
  return [
    qwen(getQwen3AsrModelDir(userDataDir, QWEN_MODEL.id, QWEN_MODEL.revision)),
    qwen(getQwen3AsrRuntimeDir(userDataDir, 'crispasr-win-x64-cpu-avx2-v0.8.61')),
    parakeet(modelDir(userDataDir, catalog.ONNX_MODEL_REVISION, catalog.EXECUTION_PRECISION_INT8)),
    parakeet(vadDir(userDataDir, catalog.VAD_REVISION)),
    parakeet(runtimeDir(userDataDir, catalog.ADAPTERS.WINDOWS_CUDA, 'ab'.repeat(32))),
  ];
}

/** An install as its set-up records it. A Qwen3-ASR runtime lists its files below `extract`. */
function writeInstall(dir, text) {
  const runtime = dir.includes(path.join('runtimes', 'qwen3-asr'));
  const files = [{ path: 'sub/file.bin', sizeBytes: text.length }];
  write(path.join(dir, ...(runtime ? ['extract'] : []), 'sub', 'file.bin'), text);
  write(path.join(dir, 'install.json'), runtime ? { extractedFiles: files } : { files });
}
const textOf = (dir) => fs.readFileSync(path.join(dir, ...(dir.includes(path.join('runtimes', 'qwen3-asr')) ? ['extract'] : []), 'sub', 'file.bin'), 'utf8');

test('a working engine under a backup name is put back when its own folder is missing', async (t) => {
  const { userDataDir } = tempRoot(t);
  const parts = partsOf(userDataDir);
  for (const [, backup] of parts) writeInstall(backup, 'only copy');
  const report = await cleanupEngineSetupLeftovers({ userDataDir });
  assert.deepEqual(report.errors.concat(report.refused, report.removed), []);
  assert.deepEqual(report.restored.sort(), parts.map(([dir]) => dir).sort());
  for (const [dir, backup] of parts) assert.deepEqual([textOf(dir), fs.existsSync(backup)], ['only copy', false]);
});

test('a backup is removed only next to a complete install', async (t) => {
  for (const damage of [null, 'no record', 'missing file', 'short file']) {
    const { userDataDir } = tempRoot(t);
    const parts = partsOf(userDataDir);
    for (const [dir, backup] of parts) {
      writeInstall(dir, 'new');
      writeInstall(backup, 'old');
      const file = path.dirname(path.dirname(path.join(dir, 'x', 'x')));
      if (damage === 'no record') fs.rmSync(path.join(file, 'install.json'));
      if (damage === 'missing file') fs.rmSync(path.join(dir, ...(dir.includes(path.join('runtimes', 'qwen3-asr')) ? ['extract'] : []), 'sub'), { recursive: true });
      if (damage === 'short file') writeInstallText(dir, 'n');
    }
    const report = await cleanupEngineSetupLeftovers({ userDataDir });
    assert.deepEqual([report.errors, report.refused, report.restored], [[], [], []]);
    assert.deepEqual((damage ? report.kept : report.removed).sort(), parts.map(([, backup]) => backup).sort(), String(damage));
    for (const [dir, backup] of parts) assert.deepEqual([fs.existsSync(dir), fs.existsSync(backup)], [true, Boolean(damage)]);
  }
});
function writeInstallText(dir, text) {
  write(path.join(dir, ...(dir.includes(path.join('runtimes', 'qwen3-asr')) ? ['extract'] : []), 'sub', 'file.bin'), text);
}

test('of two backups the complete one is put back', async (t) => {
  const { userDataDir } = tempRoot(t);
  const [[dir, backup]] = partsOf(userDataDir);
  writeInstall(backup, 'complete');
  const damaged = `${dir}.backup-${OP_B}`;
  write(path.join(damaged, 'part.bin'), 'x');
  const report = await cleanupEngineSetupLeftovers({ userDataDir });
  assert.deepEqual([report.restored, report.removed, textOf(dir)], [[dir], [damaged], 'complete']);
});

test('stale staging folders of both engines go, and running set-ups, other names and links stay', async (t) => {
  const { root, userDataDir } = tempRoot(t);
  const qwen = getQwen3AsrStagingRoot(userDataDir);
  const stale = [path.join(qwen, OP_A), stagingDir(userDataDir, OP_A)];
  const kept = [path.join(qwen, 'notes')];
  for (const dir of [...stale, ...kept]) write(path.join(dir, 'file.bin'), 'x');
  const outside = path.join(root, 'outside');
  write(path.join(outside, 'precious.bin'), 'keep');
  const link = (target) => { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.symlinkSync(outside, target, process.platform === 'win32' ? 'junction' : 'dir'); };
  link(path.join(qwen, OP_B));
  const [[model, linkedBackup], [runtime]] = partsOf(userDataDir);
  link(linkedBackup);

  const report = await cleanupEngineSetupLeftovers({ userDataDir });
  assert.deepEqual(report.removed.sort(), stale.sort());
  assert.deepEqual([report.kept, report.refused.length, report.restored], [kept, 2, []]);
  assert.deepEqual([fs.existsSync(model), fs.existsSync(path.join(outside, 'precious.bin'))], [false, true]);

  // A set-up that runs owns its staging folder and may be moving folders, so every backup waits too.
  const active = `${runtime}.backup-${OP_B}`;
  writeInstall(active, 'x');
  write(path.join(qwen, OP_A, 'file.bin'), 'x');
  for (const activeOperationIds of [() => [{ operationId: OP_A }], () => { throw new Error('not ready'); }]) {
    const busy = await cleanupEngineSetupLeftovers({ userDataDir, activeOperationIds });
    assert.deepEqual([busy.removed, busy.restored], [[], []]);
    assert.deepEqual([fs.existsSync(active), fs.existsSync(path.join(qwen, OP_A))], [true, true]);
  }
  const stopped = await cleanupEngineSetupLeftovers({ userDataDir, shouldContinue: () => false });
  assert.deepEqual([stopped.stopped, stopped.removed, stopped.restored], [true, [], []]);
  assert.deepEqual((await cleanupEngineSetupLeftovers({ userDataDir: '' })).removed, []);
});

test('the start of the app runs the clean-up, and not while the app is busy', async (t) => {
  for (const { busy, noteIsFolder } of [{ busy: false }, { busy: true }, { busy: false, noteIsFolder: true }]) {
    const { userDataDir } = tempRoot(t);
    const [[dir, backup]] = partsOf(userDataDir);
    writeInstall(backup, 'only copy');
    const gpuResourceActionQueue = createAsyncActionQueue();
    const note = path.join(userDataDir, 'gpu-runtime-repair-recommended.json');
    const written = noteIsFolder ? path.join(note, 'kept.txt') : note;
    write(written, '{}');
    const { scheduleStaleParakeetStagingCleanup } = createStartupCleanup({
      app: { getPath: () => userDataDir },
      appState: { transcriptionService: { hasActiveDownloadsOrSetup: () => busy, getActiveDownloadsSnapshot: () => [] } },
      summaryProcessSlot: { hasOutstandingProcess: () => false },
      aiComputeActionQueue: createAsyncActionQueue(),
      gpuResourceActionQueue,
      isQuitCommitted: () => false,
    });
    t.mock.method(console, 'log', () => {});
    const warn = t.mock.method(console, 'warn', () => {});
    scheduleStaleParakeetStagingCleanup();
    await gpuResourceActionQueue.drain();
    t.mock.restoreAll();
    assert.equal(fs.existsSync(dir), !busy);
    // The note that a forced quit of an older version left. One that cannot be removed is only logged.
    assert.equal(fs.existsSync(written), busy || Boolean(noteIsFolder));
    assert.equal(warn.mock.callCount(), noteIsFolder ? 1 : 0);
  }
});

test('the start of the app removes a half-made copy for a faster start, and waits with that beside other work', async (t) => {
  const isHost = { platform: process.platform, arch: process.arch };
  const adapterId = catalog.getBaseAdapterId(isHost);
  if (!adapterId || catalog.getAdapterSpec(adapterId).executionPrecision !== catalog.EXECUTION_PRECISION_INT8) return t.skip('there is no such copy here');
  t.mock.method(console, 'log', () => {});
  for (const busy of [true, false]) {
    const { userDataDir } = tempRoot(t);
    const model = modelDir(userDataDir, catalog.ONNX_MODEL_REVISION, catalog.EXECUTION_PRECISION_INT8);
    write(path.join(model, 'encoder-model.int8.onnx'), 'pinned');
    const half = path.join(model, 'start-copy', `making-${OP_A}`, 'encoder-model.int8.onnx');
    write(half, 'half');
    const gpuResourceActionQueue = createAsyncActionQueue();
    createStartupCleanup({
      app: { getPath: () => userDataDir },
      appState: { transcriptionService: { hasActiveDownloadsOrSetup: () => busy, getActiveDownloadsSnapshot: () => [] } },
      summaryProcessSlot: { hasOutstandingProcess: () => false }, aiComputeActionQueue: createAsyncActionQueue(), gpuResourceActionQueue,
      isQuitCommitted: () => false,
    }).scheduleStaleParakeetStagingCleanup();
    await gpuResourceActionQueue.drain();
    assert.deepEqual([fs.existsSync(half), fs.existsSync(path.join(model, 'encoder-model.int8.onnx'))], [busy, true]);
  }
});
