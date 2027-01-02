'use strict';

/**
 * The two queues of `src/main.js` and how each kind of work uses them.
 * Supplements (does not replace) the source-scan in compute-queue-membership.test.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createAsyncActionQueue,
  createGpuResourceQueue,
  createAiComputeQueue,
} = require('../../src/main/ai-compute-queue');

test('behavioral: waitForAiComputeQueueIdle times out and notifies onWaiting', async () => {
  const fakeQueue = createAsyncActionQueue();
  const queue = createAiComputeQueue({
    createAiAddonCancelError: (message) => {
      const error = new Error(message || 'canceled');
      error.name = 'AbortError';
      return error;
    },
    actionQueue: fakeQueue,
  });

  // Keep the queue busy for longer than the idle-wait timeout.
  const blocker = fakeQueue.enqueue(async () => {
    await new Promise((r) => setTimeout(r, 200));
  });

  let waitingCalls = 0;
  await assert.rejects(
    () => queue.waitForAiComputeQueueIdle({
      timeoutMs: 40,
      timeoutMessage: 'idle wait timed out',
      pollIntervalMs: 10,
      onWaiting: () => { waitingCalls += 1; },
    }),
    (error) => error && error.message === 'idle wait timed out',
  );
  assert.ok(waitingCalls >= 1);
  await blocker;
});

/** The real queues around a resident summary model. `log` has every start and end, in order. */
function createQueues() {
  const log = [];
  const state = { quit: false };
  const createAiAddonCancelError = (message) => Object.assign(new Error(message), { name: 'AbortError' });
  const aiComputeQueue = createAiComputeQueue({ createAiAddonCancelError });
  const queues = createGpuResourceQueue({
    aiComputeQueue,
    createAiAddonCancelError,
    isQuitCommitted: () => state.quit,
    releaseSummaryModel: async (reason) => { await Promise.resolve(); log.push(`unload ${reason}`); },
  });
  /** An action that goes on until `end` is called. */
  const work = (name) => {
    let end;
    const ended = new Promise((resolve) => { end = resolve; });
    const action = async () => { log.push(`${name} starts`); await ended; log.push(`${name} ends`); return name; };
    return { action, end };
  };
  return { ...aiComputeQueue, ...queues, log, state, work };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });
const ENTRIES = {
  'a transcription': ['enqueueGpuExclusiveComputeAction', 'unload competing_compute'],
  'a summary': ['enqueueSummaryCompatibleComputeAction', null],
  'the installation of GPU files': ['enqueueGpuResourceActionWithUnload', 'unload gpu_resource_action'],
};

test('only one kind of model work runs at a time, and other work unloads the summary model first', async () => {
  for (const [firstName, [first, firstUnload]] of Object.entries(ENTRIES)) {
    for (const [secondName, [second, secondUnload]] of Object.entries(ENTRIES)) {
      const queues = createQueues();
      const [one, two] = [queues.work('one'), queues.work('two')];
      const results = [queues[first](one.action)];
      await settle();
      results.push(queues[second](two.action));
      two.end();
      await settle();
      const label = `${firstName}, then ${secondName}`;
      const started = [firstUnload, 'one starts'].filter(Boolean);
      assert.deepEqual(queues.log, started, label);
      one.end();
      assert.deepEqual(await Promise.all(results), ['one', 'two'], label);
      assert.deepEqual(queues.log, [...started, 'one ends', secondUnload, 'two starts', 'two ends'].filter(Boolean), label);
    }
  }
});

test('transcriptions and summaries count as AI work, the installation of GPU files does not', async () => {
  for (const [name, [entry]] of Object.entries(ENTRIES)) {
    const queues = createQueues();
    const { action, end } = queues.work('one');
    const result = queues[entry](action);
    await settle();
    assert.equal(queues.aiComputeActionQueue.hasPendingWork(), name !== 'the installation of GPU files', name);
    assert.equal(queues.gpuResourceActionQueue.hasPendingWork(), true, name);
    end();
    await result;
  }
});

test('AI files are not removed while a model works or waits, or while the app quits', async () => {
  for (const [name, [entry]] of Object.entries(ENTRIES)) {
    const queues = createQueues();
    const { action, end } = queues.work('one');
    const result = queues[entry](action);
    assert.throws(() => queues.enqueueGpuExclusiveRemovalAction(() => queues.log.push('removed')), { code: 'AI_ADDON_REMOVE_COMPUTE_BUSY' }, name);
    end();
    await result;
    assert.equal(queues.log.includes('removed'), false);
  }

  const queues = createQueues();
  const removal = queues.work('removal');
  const removed = queues.enqueueGpuExclusiveRemovalAction(removal.action);
  const next = queues.enqueueGpuExclusiveComputeAction(async () => queues.log.push('transcription'));
  await settle();
  assert.deepEqual(queues.log, ['unload addon_removal', 'removal starts'], 'a new job waits for the removal');
  removal.end();
  await Promise.all([removed, next]);

  queues.state.quit = true;
  assert.throws(() => queues.enqueueGpuExclusiveRemovalAction(async () => 'removed'), { code: 'QUIT_IN_PROGRESS' });
  queues.state.quit = false;
  const late = queues.enqueueGpuExclusiveRemovalAction(async () => queues.log.push('removed'));
  queues.state.quit = true;
  await assert.rejects(late, { code: 'QUIT_IN_PROGRESS' });
  assert.equal(queues.log.includes('removed'), false);
});

test('background work starts only on empty queues, is no pending work and gives way to everything', async () => {
  const entries = { ...ENTRIES, 'the removal of files': ['enqueueGpuExclusiveRemovalAction', 'unload addon_removal'] };
  for (const [name, [entry, unload]] of Object.entries(entries)) {
    const queues = createQueues();
    const other = queues.work('other');
    if (entry !== 'enqueueGpuExclusiveRemovalAction') {
      const busy = queues[entry](other.action);
      assert.equal(queues.runBackgroundComputeAction(() => queues.log.push('background')), null, name);
      other.end();
      await busy;
      queues.log.length = 0;
    }
    const background = queues.runBackgroundComputeAction((signal) => new Promise((resolve) => {
      queues.log.push('background starts');
      signal.addEventListener('abort', () => setTimeout(() => { queues.log.push('background ends'); resolve(); }, 5));
    }));
    await settle();
    assert.equal(queues.runBackgroundComputeAction(() => {}), null, name);
    assert.deepEqual([queues.aiComputeActionQueue.hasPendingWork(), queues.gpuResourceActionQueue.hasPendingWork()], [false, false], name);
    await queues[entry](async () => queues.log.push('other'));
    await background;
    assert.deepEqual(queues.log, ['background starts', 'background ends', unload, 'other'].filter(Boolean), name);
  }
});

test('background work is told to stop before the call returns, and a stop waits for its end', async () => {
  const queues = createQueues();
  await queues.stopBackgroundComputeAction();
  let isTold = false;
  let hasEnded = false;
  void queues.runBackgroundComputeAction((signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => { isTold = true; setTimeout(() => { hasEnded = true; resolve(); }, 5); });
  }));
  await settle();
  const stopped = queues.stopBackgroundComputeAction();
  assert.deepEqual([isTold, hasEnded], [true, false]);
  await stopped;
  assert.equal(hasEnded, true);
});

test('a stop of background work does not wait for work that was added since', async () => {
  const queues = createQueues();
  void queues.runBackgroundComputeAction((signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => setTimeout(() => { queues.log.push('background ends'); resolve(); }, 5));
  }));
  await settle();
  const next = queues.work('transcription');
  const added = queues.enqueueGpuExclusiveComputeAction(next.action);
  await queues.stopBackgroundComputeAction();
  assert.equal(queues.log.includes('background ends'), true);
  assert.equal(queues.aiComputeActionQueue.hasPendingWork(), true, 'the caller still sees the transcription');
  next.end();
  await added;
});

test('no background work starts beside a model of an earlier session that could not be ended', async () => {
  const createAiAddonCancelError = (message) => new Error(message);
  const aiComputeQueue = createAiComputeQueue({ createAiAddonCancelError });
  let hasStarted = false;
  const { runBackgroundComputeAction } = createGpuResourceQueue({
    aiComputeQueue, createAiAddonCancelError, isQuitCommitted: () => false, releaseSummaryModel: async () => {},
    endLeftoverModels: async () => { throw new Error('still running'); },
  });
  await assert.rejects(runBackgroundComputeAction(() => { hasStarted = true; }), { message: 'still running' });
  assert.equal(hasStarted, false);
});

test('the check of an add-on waits for the AI work, and a cancel while it waits ends it', async (t) => {
  // The service's timers do not keep Node running, and nothing else here does.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  const queues = createQueues();
  const job = queues.work('job');
  const running = queues.enqueueGpuExclusiveComputeAction(job.action);
  const controller = new AbortController();
  let waiting = 0;
  const check = (cancelSignal) => queues.createGpuExclusiveAbortableComputeAction({
    cancelSignal, cancelMessage: 'cancelled', onWaiting: () => { waiting += 1; }, action: async () => { queues.log.push('check'); return 'checked'; },
  });
  const cancelled = check(controller.signal);
  const kept = check(new AbortController().signal);
  await settle();
  assert.equal(waiting, 2);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await assert.rejects(check(controller.signal), { name: 'AbortError' });
  assert.equal(queues.log.includes('check'), false);
  job.end();
  await running;
  assert.equal(await kept, 'checked');
  assert.deepEqual(queues.log.slice(-2), ['unload competing_compute', 'check']);
});

test('a job that fails does not stop the jobs behind it', async () => {
  const queues = createQueues();
  const failed = queues.enqueueGpuExclusiveComputeAction(async () => { throw new Error('failed'); });
  const next = queues.enqueueGpuExclusiveComputeAction(async () => 'next');
  await assert.rejects(failed, /failed/);
  assert.equal(await next, 'next');
  assert.equal(queues.aiComputeActionQueue.hasPendingWork() || queues.gpuResourceActionQueue.hasPendingWork(), false);
});
