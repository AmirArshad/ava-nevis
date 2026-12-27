'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  PARAKEET_STAGING_OPERATION_PATTERN,
  cleanupStagingLeftovers,
} = require('../../src/main-process/parakeet-staging-cleanup');
const { stagingDir } = require('../../src/main/parakeet-setup');

/** As the start-up clean-up calls it for Parakeet. */
const cleanupParakeetStagingLeftovers = (options) => cleanupStagingLeftovers({
  ...options, segments: ['ai-addons', 'staging', 'parakeet'],
});

const OP_A = '2f0d6b1e-9a4c-4f21-8b77-1c3d5e7f9a01';
const OP_B = '7c91a0d4-33be-4c0a-9f52-6ab8d0e14c22';

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-parakeet-staging-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(filePath, content = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function seedStagingTree(userData, operationId, bytes = 'wheel-bytes') {
  const stage = stagingDir(userData, operationId);
  writeFile(path.join(stage, 'wheels', 'onnxruntime-1.32.0.whl'), bytes);
  writeFile(path.join(stage, 'model', 'model.int8.onnx'), bytes);
  return stage;
}

test('only operation-id folder names are treated as staging trees', () => {
  for (const name of [OP_A, OP_A.toUpperCase(), 'operation']) {
    assert.equal(PARAKEET_STAGING_OPERATION_PATTERN.test(name), true, name);
  }
  for (const name of ['', 'models', 'operation-1', `${OP_A}.tmp`, 'parakeet', '..']) {
    assert.equal(PARAKEET_STAGING_OPERATION_PATTERN.test(name), false, name);
  }
});

test('stale staging trees left by a quit during setup are removed with the empty jail', async (t) => {
  const userData = path.join(makeTemp(t), 'userData');
  const stageA = seedStagingTree(userData, OP_A);
  const stageB = seedStagingTree(userData, OP_B);

  const report = await cleanupParakeetStagingLeftovers({ userDataDir: userData });

  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.refused, []);
  assert.deepEqual(report.kept, []);
  assert.equal(report.stopped, false);
  assert.equal(report.removed.length, 2);
  assert.equal(fs.existsSync(stageA), false);
  assert.equal(fs.existsSync(stageB), false);
  assert.ok(report.freedBytes > 0, 'freed bytes are measured');
  assert.equal(
    fs.existsSync(path.join(userData, 'ai-addons', 'staging', 'parakeet')),
    false,
    'the empty jail folder is removed',
  );
  // userData itself and the add-on root are never touched.
  assert.equal(fs.existsSync(path.join(userData, 'ai-addons', 'staging')), true);
});

test('a tree whose setup is in flight in this process is kept', async (t) => {
  const userData = path.join(makeTemp(t), 'userData');
  const stageActive = seedStagingTree(userData, OP_A);
  const stageStale = seedStagingTree(userData, OP_B);

  const report = await cleanupParakeetStagingLeftovers({
    userDataDir: userData,
    // Shape of transcriptionService.getActiveDownloadsSnapshot().
    activeOperationIds: () => [{ id: 'parakeet', operationId: OP_A }],
  });

  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.removed, [stageStale]);
  assert.deepEqual(report.kept, [stageActive]);
  assert.equal(fs.existsSync(stageActive), true);
  assert.equal(fs.existsSync(stageStale), false);
});

test('everything is kept when the active-operation list cannot be read', async (t) => {
  const userData = path.join(makeTemp(t), 'userData');
  const stage = seedStagingTree(userData, OP_A);

  const report = await cleanupParakeetStagingLeftovers({
    userDataDir: userData,
    activeOperationIds: () => { throw new Error('service not ready'); },
  });

  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.kept, [stage]);
  assert.equal(fs.existsSync(stage), true);
});

test('unexpected entries are kept and reported, and the jail stays', async (t) => {
  const userData = path.join(makeTemp(t), 'userData');
  const stage = seedStagingTree(userData, OP_A);
  const jail = path.join(userData, 'ai-addons', 'staging', 'parakeet');
  writeFile(path.join(jail, 'notes.txt'), 'not ours');
  fs.mkdirSync(path.join(jail, 'wheelhouse'), { recursive: true });

  const report = await cleanupParakeetStagingLeftovers({ userDataDir: userData });

  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.removed, [stage]);
  assert.deepEqual(report.kept.map((entry) => path.basename(entry)).sort(), ['notes.txt', 'wheelhouse']);
  assert.equal(fs.existsSync(jail), true);
});

test('a missing profile, a missing staging folder and a second run are all no-ops', async (t) => {
  const userData = path.join(makeTemp(t), 'userData');
  const empty = await cleanupParakeetStagingLeftovers({ userDataDir: userData });
  assert.deepEqual(empty, {
    removed: [], refused: [], errors: [], kept: [], freedBytes: 0, stopped: false,
  });
  assert.deepEqual(
    await cleanupParakeetStagingLeftovers({ userDataDir: '' }),
    { removed: [], refused: [], errors: [], kept: [], freedBytes: 0, stopped: false },
  );

  seedStagingTree(userData, OP_A);
  const first = await cleanupParakeetStagingLeftovers({ userDataDir: userData });
  assert.equal(first.removed.length, 1);
  const second = await cleanupParakeetStagingLeftovers({ userDataDir: userData });
  assert.deepEqual(second.removed, []);
  assert.deepEqual(second.errors, []);
});

test('a setup that starts while the folder is being listed keeps its tree', async (t) => {
  const userData = path.join(makeTemp(t), 'userData');
  seedStagingTree(userData, OP_A);
  const active = [];
  const report = await cleanupParakeetStagingLeftovers({
    userDataDir: userData,
    activeOperationIds: () => active,
    fsModule: {
      ...fs,
      promises: {
        ...fs.promises,
        readdir: async (...args) => {
          if (!active.length) {
            // Setup registers its id first, then creates its tree.
            active.push({ operationId: OP_B });
            seedStagingTree(userData, OP_B);
          }
          return fs.promises.readdir(...args);
        },
      },
    },
  });
  assert.deepEqual(report.removed.map((entry) => path.basename(entry)), [OP_A]);
  assert.deepEqual(report.kept.map((entry) => path.basename(entry)), [OP_B]);
});

test('shouldContinue stops the sweep before the next removal', async (t) => {
  const userData = path.join(makeTemp(t), 'userData');
  seedStagingTree(userData, OP_A);
  seedStagingTree(userData, OP_B);

  let calls = 0;
  const report = await cleanupParakeetStagingLeftovers({
    userDataDir: userData,
    shouldContinue: () => {
      calls += 1;
      return calls <= 1;
    },
  });

  assert.equal(report.stopped, true);
  assert.equal(report.removed.length, 1);
  assert.equal(fs.existsSync(path.join(userData, 'ai-addons', 'staging', 'parakeet')), true);
});

test('a linked staging tree is refused, not followed', async (t) => {
  const root = makeTemp(t);
  const userData = path.join(root, 'userData');
  const outside = path.join(root, 'outside');
  writeFile(path.join(outside, 'precious.bin'), 'keep me');
  const jail = path.join(userData, 'ai-addons', 'staging', 'parakeet');
  fs.mkdirSync(jail, { recursive: true });
  // Windows junctions need no elevation, unlike symlinks.
  fs.symlinkSync(outside, path.join(jail, OP_A), process.platform === 'win32' ? 'junction' : 'dir');

  const report = await cleanupParakeetStagingLeftovers({ userDataDir: userData });

  assert.deepEqual(report.removed, []);
  assert.equal(report.refused.length, 1);
  assert.equal(fs.existsSync(path.join(outside, 'precious.bin')), true, 'the link target is untouched');
});
