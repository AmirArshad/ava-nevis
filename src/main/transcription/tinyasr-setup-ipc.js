'use strict';

// Status, set-up or Repair, check and removal of one TinyASR model. A cancel goes through the handler of all engines,
// and the progress through the same channel and list. One operation of any engine runs at a time. The files of the
// language check are set up here too, under their own ID, when they are to come without a model.

const crypto = require('crypto');
const { AI_COMPUTE_TIMEOUT_MS } = require('../../main-process-helpers');
const { ENGINE_TINYASR, LANGUAGE_DETECTOR, getTinyAsrModelSpec } = require('../tinyasr-catalog');

/** For a set-up that did not start for lack of space: the two numbers that the page shows. */
const spaceNumbers = (error) => (error?.code === 'INSUFFICIENT_DISK_SPACE'
  ? { requiredBytes: error.requiredBytes, availableBytes: error.availableBytes }
  : {});

function createTinyAsrSetupHandlers(context, { busyMessage, describeSetupFailure, runInGpuSlot, sendEngineProgress, addLanguageDetector }) {
  const {
    app, fs, enqueueAiComputeAction, hasPendingAiComputeWork, isQuitCommitted, terminateProcessBestEffort,
    runWallClockComputeAction, parakeetSetupControllers, parakeetSetupSnapshots, setupTinyAsrImplementation,
    removeTinyAsrImplementation, verifyTinyAsrImplementation, getTinyAsrResourcesPath, getTinyAsrEngineStatus, runTinyAsrCheck, languageDetector,
  } = context;

  const refuse = (code, message, modelId) => ({ ok: false, engine: ENGINE_TINYASR, ...(modelId ? { modelId } : {}), code, message });

  function refuseBeforeStart(opts, word) {
    if (isQuitCommitted()) {
      return refuse('QUIT_IN_PROGRESS', `TinyASR ${word} was skipped because the app is quitting.`);
    }
    // Every model is one that somebody asked for, so there is no default.
    return getTinyAsrModelSpec(opts.modelId)
      ? null
      : refuse('TINYASR_SELECTION_UNAVAILABLE', `Unknown TinyASR model "${opts.modelId}".`);
  }

  function assertAllowed(cancelSignal, word) {
    if (cancelSignal.aborted) {
      throw Object.assign(new Error(`TinyASR ${word} was cancelled.`), { code: 'AI_ADDON_SETUP_CANCELLED' });
    }
    if (isQuitCommitted()) {
      throw Object.assign(new Error(`TinyASR ${word} was skipped because the app is quitting.`), { code: 'QUIT_IN_PROGRESS' });
    }
  }

  const tryProgram = (files) => runWallClockComputeAction({
    timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
    label: 'TinyASR validation',
    terminateProcess: terminateProcessBestEffort,
    action: (registerProcess) => runTinyAsrCheck({ ...files, registerProcess }),
  });

  /** Runs `action` as the one operation, which the downloads list shows and a cancel finds. */
  async function runOperation({ modelId, label = '', operation, word, phase }, action) {
    if (parakeetSetupControllers.size > 0) {
      return refuse('TINYASR_SETUP_BUSY', busyMessage, modelId);
    }
    const operationId = crypto.randomUUID();
    const controller = new AbortController();
    const startedAt = Date.now();
    parakeetSetupControllers.set(operationId, controller);
    parakeetSetupSnapshots.set(operationId, {
      id: `${ENGINE_TINYASR}:${modelId}`,
      source: ENGINE_TINYASR,
      feature: ENGINE_TINYASR,
      engine: ENGINE_TINYASR,
      label: label || getTinyAsrModelSpec(modelId).displayName,
      modelId,
      operationId,
      operation,
      phase,
      status: 'active',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBytesPerSec: null,
      etaSeconds: null,
      cancellable: true,
      startedAt,
      updatedAt: startedAt,
    });
    try {
      sendEngineProgress(operationId, phase, { modelId, percent: 0 });
      await action({
        operationId,
        cancelSignal: controller.signal,
        runInSlot: ({ onWaiting = null, action: work }) => runInGpuSlot({
          cancelSignal: controller.signal, onWaiting, action: work, assertAllowed: () => assertAllowed(controller.signal, word),
        }),
      });
      const status = await getTinyAsrEngineStatus();
      sendEngineProgress(operationId, 'completed', { modelId, percent: 100, status: 'ready' });
      return { ...status, ok: true, operationId, modelId };
    } catch (error) {
      const { isCancelled, code } = describeSetupFailure(error, controller, 'TINYASR_RUNTIME_INVALID');
      sendEngineProgress(operationId, isCancelled ? 'cancelled' : 'error', { modelId, code, message: error.message });
      return { ...refuse(code, error.message, modelId), ...spaceNumbers(error), operationId };
    } finally {
      parakeetSetupControllers.delete(operationId);
      parakeetSetupSnapshots.delete(operationId);
    }
  }

  const describeInstall = () => ({ userDataDir: app.getPath('userData'), resourcesPath: getTinyAsrResourcesPath(), fsModule: fs });

  const setUpLanguageCheck = (opts) => runOperation(
    { modelId: LANGUAGE_DETECTOR.id, label: 'Language check', operation: opts.operation === 'repair' ? 'repair' : 'install', word: 'setup', phase: 'downloading' },
    ({ operationId, cancelSignal, runInSlot }) => {
      assertAllowed(cancelSignal, 'setup');
      return languageDetector.setUp({
        operationId, cancelSignal, isQuitCommitted, runPromotion: runInSlot,
        onProgress: ({ phase, ...progress }) => sendEngineProgress(operationId, phase, progress),
      });
    },
  );

  /** Repair is a set-up that keeps what is good. */
  async function setUp(opts) {
    const { modelId } = opts;
    if (modelId === LANGUAGE_DETECTOR.id) return setUpLanguageCheck(opts);
    return refuseBeforeStart(opts, 'setup') || runOperation(
      { modelId, operation: opts.operation === 'repair' ? 'repair' : 'install', word: 'setup', phase: 'downloading' },
      async ({ operationId, cancelSignal, runInSlot }) => {
        await setupTinyAsrImplementation({
          ...describeInstall(),
          modelId,
          operationId,
          cancelSignal,
          isQuitCommitted,
          runSmokeValidation: tryProgram,
          runPromotion: runInSlot,
          onProgress: ({ phase, ...progress }) => sendEngineProgress(operationId, phase, progress),
        });
        await addLanguageDetector(operationId, cancelSignal, sendEngineProgress);
      },
    );
  }

  /** Reads the installed files in full and tries them. */
  async function validate(opts) {
    const { modelId } = opts;
    return refuseBeforeStart(opts, 'validation') || runOperation(
      { modelId, operation: 'validate', word: 'validation', phase: 'waiting-for-validation' },
      ({ operationId, cancelSignal, runInSlot }) => runInSlot({
        action: async () => {
          sendEngineProgress(operationId, 'validating', { modelId, percent: 50 });
          const files = await verifyTinyAsrImplementation({ ...describeInstall(), modelId, cancelSignal });
          return tryProgram({ ...files, modelId, cancelSignal });
        },
      }),
    );
  }

  async function remove(opts) {
    const refused = refuseBeforeStart(opts, 'removal');
    if (refused) return refused;
    const { modelId } = opts;
    if (hasPendingAiComputeWork() || parakeetSetupControllers.size > 0) {
      return refuse('TINYASR_SETUP_BUSY', 'Wait for active transcription or setup work to finish before removing TinyASR.', modelId);
    }
    try {
      const { removedModels, removedShared } = await enqueueAiComputeAction(async () => {
        assertAllowed({ aborted: false }, 'removal');
        return removeTinyAsrImplementation({ ...describeInstall(), modelId });
      });
      languageDetector.removeWhenUnused();
      return { ...await getTinyAsrEngineStatus(), ok: true, removedModels, removedShared };
    } catch (error) {
      return refuse(error.code || 'TINYASR_REMOVE_REFUSED', error.message, modelId);
    }
  }

  return {
    getStatus: ({ includeStorage } = {}) => getTinyAsrEngineStatus({ includeStorage: includeStorage !== false }),
    remove,
    setUp,
    validate,
  };
}

module.exports = { createTinyAsrSetupHandlers, spaceNumbers };
