'use strict';

/**
 * AI compute-queue service for the AvaNevis main process.
 *
 * Owns the single shared `aiComputeActionQueue` plus wait/abort helpers used by
 * transcription, diarization, summary generation, and AI add-on setup validation.
 * No IPC is registered here — consumers receive the queue API via deps.
 *
 * `download-model` and AI add-on setup downloads must stay OFF this queue
 * (see AGENTS.md / Phase 0.2 compute-queue membership tests).
 */

/**
 * Create a serial async action queue (FIFO, one active job at a time).
 * Exported so `ai-addon-ipc.js` can build the separate `aiAddonActionQueue`
 * without duplicating the queue implementation.
 * `keepAwake` gets the promise of every action when it is added, so waiting actions count too.
 *
 * `runInBackground` is for work that nobody asked for. It starts only on an empty queue and is no pending work, so
 * nothing is refused and no quit asks because of it. Its signal is aborted as soon as an action is added, which
 * then waits only for it to end.
 */
function createAsyncActionQueue({ keepAwake = (work) => work } = {}) {
  let tail = Promise.resolve();
  let pendingWorkCount = 0;
  let background = null;

  function enqueue(action) {
    background?.controller.abort();
    pendingWorkCount += 1;
    const run = tail.then(() => action()).finally(() => {
      pendingWorkCount -= 1;
    });
    tail = run.catch(() => {});
    return keepAwake(run);
  }

  /** Returns null, without a call of `action`, when anything runs or waits. */
  function runInBackground(action) {
    if (pendingWorkCount > 0 || background) {
      return null;
    }
    const controller = new AbortController();
    background = { controller, ended: null };
    const run = tail.then(() => action(controller.signal)).finally(() => {
      background = null;
    });
    tail = run.catch(() => {});
    background.ended = tail;
    return run;
  }

  /** Resolves when the background work has ended, whatever waits behind it. Its signal is aborted before this returns. */
  function stopBackground() {
    if (!background) {
      return Promise.resolve();
    }
    background.controller.abort();
    return background.ended;
  }

  function drain() {
    return tail;
  }

  function hasPendingWork() {
    return pendingWorkCount > 0;
  }

  return { enqueue, runInBackground, stopBackground, drain, hasPendingWork };
}

/**
 * @param {object} deps
 * @param {Function} deps.createAiAddonCancelError - Builds an AbortError-shaped cancel error.
 * @param {{ enqueue: Function, drain: Function, hasPendingWork: Function }} [deps.actionQueue]
 *   Optional injected queue (for tests). Defaults to a new `createAsyncActionQueue()`.
 */
function createAiComputeQueue(deps = {}) {
  const {
    createAiAddonCancelError,
    actionQueue = createAsyncActionQueue(),
  } = deps;

  if (typeof createAiAddonCancelError !== 'function') {
    throw new Error('createAiComputeQueue requires createAiAddonCancelError');
  }

  // Single shared compute-queue reference. Never copy this object; callers must
  // use the same enqueue/drain/hasPendingWork methods.
  const aiComputeActionQueue = actionQueue;
  const enqueueAiComputeAction = aiComputeActionQueue.enqueue;

  function waitForAiComputeQueueIdle({
    cancelSignal,
    cancelMessage,
    pollIntervalMs = 250,
    timeoutMs = null,
    timeoutMessage = 'Timed out waiting for local AI work to finish.',
    onWaiting = null,
  } = {}) {
    return new Promise((resolve, reject) => {
      if (cancelSignal && cancelSignal.aborted) {
        reject(createAiAddonCancelError(cancelMessage));
        return;
      }

      let timer = null;
      let timeoutHandle = null;
      let settled = false;
      let waitingNotified = false;
      const cleanupAbort = cancelSignal && typeof cancelSignal.addEventListener === 'function'
        ? (() => {
          const handleAbort = () => {
            if (settled) {
              return;
            }
            settled = true;
            if (timer) {
              clearInterval(timer);
              timer = null;
            }
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
              timeoutHandle = null;
            }
            reject(createAiAddonCancelError(cancelMessage));
          };
          cancelSignal.addEventListener('abort', handleAbort, { once: true });
          return () => cancelSignal.removeEventListener('abort', handleAbort);
        })()
        : () => {};

      const finish = (callback, value) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        cleanupAbort();
        callback(value);
      };

      const checkIdle = () => {
        if (cancelSignal && cancelSignal.aborted) {
          finish(reject, createAiAddonCancelError(cancelMessage));
          return;
        }
        if (!aiComputeActionQueue.hasPendingWork()) {
          finish(resolve);
          return;
        }
        if (!waitingNotified && typeof onWaiting === 'function') {
          waitingNotified = true;
          try {
            onWaiting();
          } catch (error) {
            // Progress callbacks must not break the idle wait.
          }
        }
      };

      checkIdle();
      if (settled) {
        return;
      }

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          finish(reject, new Error(timeoutMessage));
        }, timeoutMs);
        timeoutHandle.unref?.();
      }

      timer = setInterval(checkIdle, pollIntervalMs);
      timer.unref?.();
    });
  }

  return {
    aiComputeActionQueue,
    enqueueAiComputeAction,
    waitForAiComputeQueueIdle,
  };
}

/**
 * The queue for the graphics card, and how each kind of work uses the two queues together, so that only one
 * model is loaded at a time.
 *
 * GPU package mutation touches CUDA/loaded model state but deliberately stays outside the compute queue.
 * GPU-exclusive compute also passes through this resource queue so runtime install/removal cannot race a
 * loaded model.
 *
 * @param {object} deps
 * @param {object} deps.aiComputeQueue - The result of `createAiComputeQueue`.
 * @param {(reason: string) => Promise<void>} deps.releaseSummaryModel - Unloads the resident summary model.
 * @param {() => boolean} deps.isQuitCommitted
 * @param {Function} deps.createAiAddonCancelError
 * @param {() => Promise<void>} [deps.endLeftoverModels] - Ends model processes of an earlier session. Every
 *   action waits for it, and fails with its error when a model job may still run. A server of Chat that could not
 *   be checked in 10 seconds is only a warning and is asked about again: stopping every model for it would be worse.
 * @param {Function} [deps.keepAwake] - See `createAsyncActionQueue`.
 */
function createGpuResourceQueue({
  aiComputeQueue, releaseSummaryModel, isQuitCommitted, createAiAddonCancelError, endLeftoverModels = async () => {}, keepAwake,
}) {
  const { aiComputeActionQueue, enqueueAiComputeAction, waitForAiComputeQueueIdle } = aiComputeQueue;
  const resourceQueue = createAsyncActionQueue({ keepAwake });
  const gpuResourceActionQueue = {
    ...resourceQueue,
    enqueue: (action) => resourceQueue.enqueue(async () => {
      await endLeftoverModels();
      return action();
    }),
  };

  /**
   * Runs `action(signal)` in both queues while nobody needs them. Returns null when something runs or waits.
   * It must end soon after `signal` is aborted. A loaded summary model stays loaded: the caller asks about it first.
   */
  const runBackgroundComputeAction = (action) => {
    if (gpuResourceActionQueue.hasPendingWork()) return null;
    return aiComputeActionQueue.runInBackground((computeSignal) => resourceQueue.runInBackground(async (resourceSignal) => {
      await endLeftoverModels();
      const signal = AbortSignal.any([computeSignal, resourceSignal]);
      return signal.aborted ? undefined : action(signal);
    }));
  };

  const enqueueGpuResourceActionWithUnload = (action) => (
    gpuResourceActionQueue.enqueue(async () => {
      await releaseSummaryModel('gpu_resource_action');
      return action();
    })
  );

  const enqueueGpuExclusiveComputeAction = (action) => (
    enqueueAiComputeAction(() => gpuResourceActionQueue.enqueue(async () => {
      await releaseSummaryModel('competing_compute');
      return action();
    }))
  );

  // Summaries share the resident llama-server slot with Chat when model/artifact/
  // runtime match, and release/confirm exit internally on model switch or CLI fallback (M1).
  const enqueueSummaryCompatibleComputeAction = (action) => (
    enqueueAiComputeAction(() => gpuResourceActionQueue.enqueue(action))
  );

  const createGpuExclusiveAbortableComputeAction = ({ cancelSignal, cancelMessage, onWaiting, action }) => (
    waitForAiComputeQueueIdle({ cancelSignal, cancelMessage, onWaiting })
      .then(() => {
        if (cancelSignal && cancelSignal.aborted) {
          throw createAiAddonCancelError(cancelMessage);
        }
        return enqueueGpuExclusiveComputeAction(action);
      })
  );

  function throwIfQuitting() {
    if (isQuitCommitted()) {
      const error = new Error('Cannot remove local AI files while the app is quitting.');
      error.code = 'QUIT_IN_PROGRESS';
      throw error;
    }
  }

  const enqueueGpuExclusiveRemovalAction = (action) => {
    throwIfQuitting();
    if (aiComputeActionQueue.hasPendingWork() || gpuResourceActionQueue.hasPendingWork()) {
      const error = new Error('Wait for local AI work to finish before removing local AI files.');
      error.code = 'AI_ADDON_REMOVE_COMPUTE_BUSY';
      throw error;
    }
    // Reserve the resource queue synchronously. New compute/preload/runtime work
    // queues behind this deletion instead of racing files that are being removed.
    return gpuResourceActionQueue.enqueue(async () => {
      throwIfQuitting();
      await releaseSummaryModel('addon_removal');
      return action();
    });
  };

  return {
    gpuResourceActionQueue,
    runBackgroundComputeAction,
    stopBackgroundComputeAction: () => aiComputeActionQueue.stopBackground(),
    enqueueGpuResourceActionWithUnload,
    enqueueGpuExclusiveComputeAction,
    enqueueSummaryCompatibleComputeAction,
    createGpuExclusiveAbortableComputeAction,
    enqueueGpuExclusiveRemovalAction,
  };
}

module.exports = {
  createAsyncActionQueue,
  createGpuResourceQueue,
  createAiComputeQueue,
};
