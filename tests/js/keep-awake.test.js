const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const { createKeepAwake } = require('../../src/main/keep-awake');
const { createAiComputeQueue, createAsyncActionQueue, createGpuResourceQueue } = require('../../src/main/ai-compute-queue');

function createBlocker() {
  const active = new Map();
  let next = 0;
  return {
    active,
    start(type) { next += 1; active.set(next, type); return next; },
    stop(id) { assert.ok(active.delete(id), `blocker ${id} was not active`); },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const settle = () => new Promise((resolve) => { setImmediate(resolve); });

test('overlapping work holds one blocker until the last of it ends', async () => {
  const blocker = createBlocker();
  const keepAwake = createKeepAwake({ powerSaveBlocker: blocker, platform: 'win32' });
  const recorderId = blocker.start('prevent-display-sleep');
  const [first, second] = [deferred(), deferred()];

  const firstResult = keepAwake(first.promise);
  const secondResult = keepAwake(second.promise);
  assert.deepEqual([...blocker.active.values()], ['prevent-display-sleep', 'prevent-app-suspension']);

  first.resolve('done');
  assert.equal(await firstResult, 'done');
  await settle();
  assert.equal(blocker.active.size, 2, 'the second work still runs');

  second.reject(new Error('failed'));
  await assert.rejects(secondResult, /failed/);
  await settle();
  assert.deepEqual([...blocker.active.keys()], [recorderId], 'only the blocker of the recorder is left');

  const third = deferred();
  keepAwake(third.promise);
  assert.equal(blocker.active.size, 2, 'later work takes a new one');
  third.resolve();
  await settle();
  assert.equal(blocker.active.size, 1);
});

test('a computer that refuses the blocker does not stop the work', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const keepAwake = createKeepAwake({
    platform: 'win32',
    powerSaveBlocker: { start() { throw new Error('no session bus'); }, stop() { assert.fail('nothing was started'); } },
  });
  assert.equal(await keepAwake(Promise.resolve(7)), 7);
  await settle();
  assert.equal(warn.mock.callCount(), 1);
});

test('waiting, failed and cancelled jobs of the queues neither release early nor leak', async () => {
  const blocker = createBlocker();
  const keepAwake = createKeepAwake({ powerSaveBlocker: blocker, platform: 'win32' });
  const createAiAddonCancelError = (message) => Object.assign(new Error(message), { code: 'CANCELLED' });
  const aiComputeQueue = createAiComputeQueue({ createAiAddonCancelError, actionQueue: createAsyncActionQueue({ keepAwake }) });
  const gpu = createGpuResourceQueue({
    aiComputeQueue, keepAwake, createAiAddonCancelError, releaseSummaryModel: async () => {}, isQuitCommitted: () => false,
  });
  const [transcription, summary, check] = [deferred(), deferred(), deferred()];

  const failed = gpu.enqueueGpuExclusiveComputeAction(() => transcription.promise);
  const waiting = gpu.enqueueSummaryCompatibleComputeAction(() => summary.promise);
  await settle();
  assert.equal(blocker.active.size, 1);

  transcription.reject(createAiAddonCancelError('cancelled'));
  await assert.rejects(failed, { code: 'CANCELLED' });
  await settle();
  assert.equal(blocker.active.size, 1, 'the job that waited runs now');

  summary.resolve();
  await waiting;
  await settle();
  assert.equal(blocker.active.size, 0);

  const checked = gpu.gpuResourceActionQueue.enqueue(() => check.promise);
  assert.equal(blocker.active.size, 1, 'work that only uses the graphics card counts too');
  check.resolve();
  await checked;
  await settle();
  assert.equal(blocker.active.size, 0);
});

test('on Linux systemd holds the sleep back too, for exactly as long as work runs', { skip: process.platform === 'win32' }, async () => {
  const children = [];
  const asked = [];
  // `cat` itself stands in for systemd-inhibit, which runs it.
  const startCat = (command, args, options) => {
    asked.push([command, args[0], args.at(-1)]);
    children.push(spawn(args.at(-1), [], options));
    return children.at(-1);
  };
  const keepAwake = createKeepAwake({ powerSaveBlocker: createBlocker(), spawn: startCat, platform: 'linux' });
  const [first, second] = [deferred(), deferred()];
  keepAwake(first.promise);
  keepAwake(second.promise);
  first.resolve();
  await settle();
  assert.deepEqual(asked, [['systemd-inhibit', '--what=sleep', 'cat']]);
  assert.equal(children[0].exitCode, null);
  const ended = once(children[0], 'exit');
  second.resolve();
  assert.deepEqual(await ended, [0, null]);
});

test('a Linux computer without systemd still works', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const blocker = createBlocker();
  const startMissing = (_command, _args, options) => spawn('avanevis-no-such-program', [], options);
  const keepAwake = createKeepAwake({ powerSaveBlocker: blocker, spawn: startMissing, platform: 'linux' });
  const work = deferred();
  keepAwake(work.promise);
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(blocker.active.size, 1);
  work.resolve();
  await settle();
  assert.deepEqual([blocker.active.size, warn.mock.callCount()], [0, 1]);
});
