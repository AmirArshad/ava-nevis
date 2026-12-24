'use strict';

/**
 * The part of a Chat question that runs in the compute queue: it checks the add-on again, loads the
 * model and generates the answer. Loading and generating stay in one queue slot.
 */

const { createCancellableProcessRegistrar } = require('../../main-process-helpers');
const { getSummaryRuntimeCudaMajor } = require('../../ai-addon-state');
const { withSummaryKvCacheType } = require('../../ai-addon/summary-kv-cache');
const { isLinuxCudaStatusReadyForAdmission } = require('../../main-process/linux-cuda-runtime-helpers');
const { normalizeDistributionCapabilities } = require('../distribution-mode');
const { buildChatLanguage } = require('./answer-language');
const { createQaCancelError, resolveLlamaServerBinary } = require('./llama-server-binary');
const { createSearchWords, needsSearchWords } = require('./search-words');

function createQueuedAnswer(context) {
  const {
    qaState, emitQaProgress, emitModelState, isModelLoaded, resolveEligibility, reportUnloaded,
    confirmSummaryProcessExit, unloadModel, buildRuntimeSpawnEnv, ensureServerRunning, runPythonStdinJson, refreshEvidence, searchWithWords,
    app, path, fs, platform, distributionMode, pinnedLinuxServer, getSummaryArtifactPath, getSummaryRuntimeDir,
    getSummaryDeviceMemory, resolveCudaStatusForTranscription, resolveSummaryCudaStatus,
    terminateProcessBestEffort, qaTimeoutMs,
  } = context;
  const addSearchWords = createSearchWords({ runPythonStdinJson, searchWithWords });

  /** One signal for a stopped question and for the time limit of the queue. */
  function linkAbortSignals(controller, wallClockOpts) {
    const combinedController = new AbortController();
    const forwardAbort = (srcSignal) => {
      if (!combinedController.signal.aborted) {
        combinedController.abort(srcSignal?.reason || createQaCancelError());
      }
    };
    controller.signal.addEventListener('abort', () => forwardAbort(controller.signal), { once: true });
    if (controller.signal.aborted) forwardAbort(controller.signal);
    if (wallClockOpts && wallClockOpts.signal) {
      wallClockOpts.signal.addEventListener('abort', () => forwardAbort(wallClockOpts.signal), { once: true });
      if (wallClockOpts.signal.aborted) forwardAbort(wallClockOpts.signal);
    }
    return combinedController;
  }

  /** Refuses when the add-on changed while the question waited in the queue. */
  async function confirmFrozenModel({ registrar, frozenModelId, frozenArtifact }) {
    const admitted = await resolveEligibility({
      verifyChecksums: true,
      verifyChecksumsIfChanged: true,
      summaryModelId: frozenModelId,
    });
    if (!admitted.eligible || admitted.modelId !== frozenModelId || JSON.stringify([admitted.artifact, admitted.runtimeArtifact, admitted.runtimeDir]) !== frozenArtifact) {
      const err = new Error(admitted.reason || 'Local Summary AI add-on changed while queued.');
      if (admitted.errorCode) {
        err.code = admitted.errorCode;
        if (admitted.errorDetails) err.details = admitted.errorDetails;
      }
      throw err;
    }
    registrar.throwIfCancelled();
    return admitted;
  }

  /** Linux answers only on a GPU that passes the check for the CUDA version of its runtime. */
  async function admitLinuxCuda({ admitted, registrar, cancelSignal }) {
    let cudaStatus;
    let summaryCudaStatus;
    let probe = null;
    const registerProcess = (proc) => { probe = proc; return registrar.register(proc); };
    // The probe has ended. A later cancel must not signal its process number again.
    const forgetProbe = () => {
      registrar.throwIfCancelled();
      if (probe) registrar.register(null);
    };
    if (getSummaryRuntimeCudaMajor(admitted.runtimeArtifact) !== 12) {
      // CUDA 13 (H-6): the llama.cpp build brings its own pinned CUDA
      // 13.5 libraries; admit only a CUDA 13 capable GPU and driver.
      if (typeof resolveSummaryCudaStatus !== 'function') {
        throw new Error('Linux local Q&A requires the CUDA 13 device check.');
      }
      summaryCudaStatus = await resolveSummaryCudaStatus({
        registerProcess,
        cancelSignal,
      });
      forgetProbe();
      if (!isLinuxCudaStatusReadyForAdmission(summaryCudaStatus, 'cuda13')) {
        throw new Error(`Chat on Linux needs an NVIDIA GPU with a driver that supports CUDA 13.${summaryCudaStatus?.error ? ` ${summaryCudaStatus.error}` : ''} CPU mode is not supported.`);
      }
    } else {
      // Legacy CUDA 12 install (before H-6): unchanged managed CUDA 12 gate.
      if (typeof resolveCudaStatusForTranscription !== 'function') {
        throw new Error('Linux local Q&A requires the live CUDA runtime resolver.');
      }
      cudaStatus = await resolveCudaStatusForTranscription({
        registerProcess,
      });
      forgetProbe();
      if (!isLinuxCudaStatusReadyForAdmission(cudaStatus)) {
        throw new Error('Linux local Q&A requires an admitted managed CUDA 12 runtime and NVIDIA GPU.');
      }
    }
    return { cudaStatus, summaryCudaStatus };
  }

  /** The last check before the model takes memory. It runs where the model is loaded. */
  function createLiveAdmissionCheck({ registrar, frozenModelId, frozenArtifact, cudaStatus, summaryCudaStatus }) {
    return async () => {
      registrar.throwIfCancelled();
      const deviceMemory = await getSummaryDeviceMemory({ live: true });
      registrar.throwIfCancelled();
      const live = await resolveEligibility({
        verifyChecksums: true, verifyChecksumsIfChanged: true,
        summaryModelId: frozenModelId, deviceMemory, cudaStatus, summaryCudaStatus, checkFit: true,
      });
      if (!live.eligible || live.modelId !== frozenModelId
        || JSON.stringify([live.artifact, live.runtimeArtifact, live.runtimeDir]) !== frozenArtifact) {
        const err = new Error(live.reason || 'The selected Chat model changed or no longer fits. Check Settings and retry.');
        if (live.errorCode) {
          err.code = live.errorCode;
          if (live.errorDetails) err.details = live.errorDetails;
        }
        throw err;
      }
      registrar.throwIfCancelled();
    };
  }

  /** Loads the server model, or clears the way for the one-shot runner when there is no server. */
  async function loadModel({
    chatTurn, controller, registrar, cancelSignal, admitted, modelPath, runtimeDir, binaryInfo, checkLiveAdmission,
  }) {
    let executionMode = 'cli';
    let serverUrl = null;
    let serverToken = null;
    let transientCliState = false;

    if (binaryInfo.mode === 'server') {
      if (qaState.activeQaRequest && qaState.activeQaRequest.controller === controller) {
        qaState.activeQaRequest.phase = 'loading_model';
      }
      const wasLoaded = isModelLoaded();
      emitQaProgress({
        threadId: chatTurn.thread.id,
        phase: 'loading_model',
        message: wasLoaded ? 'Using loaded local model…' : 'Loading local model into memory…',
        percent: wasLoaded ? 45 : 30,
      });
      const server = await ensureServerRunning({
        modelId: admitted.modelId,
        modelName: admitted.modelName,
        modelPath,
        runtimeDir,
        artifact: admitted.artifact,
        runtimeArtifact: admitted.runtimeArtifact,
        binaryInfo,
        cancelSignal,
        checkLiveAdmission,
      });
      executionMode = 'server';
      serverUrl = server.url;
      serverToken = server.token;
    } else {
      await unloadModel('cli_fallback', { cancelActive: false });
      await confirmSummaryProcessExit();
      await checkLiveAdmission();
      registrar.throwIfCancelled();
      transientCliState = true;
      emitModelState({
        status: 'loading',
        modelId: admitted.modelId,
        modelName: admitted.modelName,
        backend: 'llama-cli',
        loadedAt: null,
        reason: 'cli_fallback_turn',
      });
    }
    return { executionMode, serverUrl, serverToken, transientCliState };
  }

  function buildAnswerPayload({
    thread, question, chatMode, activeContextTokens, retrieved, admitted, modelPath, runtimeDir, executionMode, serverUrl, serverToken,
  }) {
    const chatLanguage = buildChatLanguage(thread, question);
    const runnerContextTokens = Number(admitted.artifact?.inference?.contextTokens) || activeContextTokens || 32768;
    const { evidence, searchedMeetingCount, detectedDateFilter, retrievalMode, historyTurns, ignorePeriod } = retrieved;
    return {
      question,
      chatMode,
      evidence,
      history: historyTurns,
      ...(chatLanguage ? { chatLanguage } : {}),
      searchedMeetingCount,
      detectedDateFilter,
      retrievalMode,
      ...(ignorePeriod ? { ignorePeriod } : {}),
      contextTokens: runnerContextTokens,
      executionMode,
      inferenceDescriptor: withSummaryKvCacheType(
        admitted.artifact.inference || { contextTokens: 32768, family: 'qwen', promptFormat: 'chatml', disableThinking: true },
        { artifact: admitted.artifact, runtimeArtifact: admitted.runtimeArtifact, distributionMode },
      ),
      stream: executionMode === 'server',
      ...(executionMode === 'server' ? { serverUrl, serverToken } : { runtimeDir, modelPath }),
    };
  }

  /** Generates in the session that did the retrieval when it can, else in a new process. */
  async function runAnswer({ chatTurn, registrar, admitted, userDataDir, runtimeDir, executionMode, qaPayload }) {
    if (executionMode === 'server' && chatTurn.twoPhaseSession && chatTurn.twoPhaseSession.isAlive()) {
      const session = chatTurn.twoPhaseSession;
      chatTurn.cleanupQueuedSessionAbort();
      chatTurn.cleanupQueuedSessionAbort = () => {};
      chatTurn.twoPhaseSession = null;
      return await session.answer({
        payload: qaPayload,
        timeoutMs: qaTimeoutMs,
        registrar,
      });
    }
    if (chatTurn.twoPhaseSession) {
      chatTurn.cleanupQueuedSessionAbort();
      chatTurn.cleanupQueuedSessionAbort = () => {};
      chatTurn.twoPhaseSession.dispose();
      chatTurn.twoPhaseSession = null;
    }
    const runnerEnv = await buildRuntimeSpawnEnv({
      userDataDir,
      artifact: admitted.artifact,
      runtimeArtifact: admitted.runtimeArtifact,
      runtimeDir,
    });
    chatTurn.assertFresh();
    const output = await runPythonStdinJson({
      moduleName: 'history_qa.qa_runner',
      args: ['--stdin-json'],
      payload: qaPayload,
      env: runnerEnv,
      timeoutMs: qaTimeoutMs,
      registrar,
      threadId: chatTurn.thread.id,
      emitProgressEvents: true,
      modelBearing: executionMode === 'cli',
    });
    return output;
  }

  async function runQueuedAnswer({
    chatTurn, controller, wallClockRegister, wallClockOpts, question, chatMode, frozenModelId, frozenArtifact,
    activeContextTokens,
  }) {
    chatTurn.checkCurrent();
    const combinedController = linkAbortSignals(controller, wallClockOpts);
    const registrar = createCancellableProcessRegistrar({
      cancelSignal: combinedController.signal,
      terminateProcess: terminateProcessBestEffort,
      registerProcess: (proc) => {
        const reg = wallClockRegister(proc);
        if (qaState.activeQaRequest && qaState.activeQaRequest.controller === controller) {
          qaState.activeQaRequest.process = reg;
        }
        return reg;
      },
      createCancelError: () => createQaCancelError(),
    });

    /**
     * False when there is nothing to answer: the library changed and nothing matches any more, or
     * the search words in the language of the recordings found nothing either.
     */
    const hasCurrentEvidence = async () => {
      await refreshEvidence({ chatTurn, signal: combinedController.signal });
      registrar.throwIfCancelled();
      return chatMode === 'general' || chatTurn.retrieved.evidence.length > 0 || needsSearchWords({ chatTurn });
    };

    try {
      registrar.throwIfCancelled();
      if (!await hasCurrentEvidence()) return null;

      const admitted = await confirmFrozenModel({ registrar, frozenModelId, frozenArtifact });

      const userDataDir = app.getPath('userData');
      const modelPath = getSummaryArtifactPath(userDataDir, admitted.artifact);
      const runtimeDir = admitted.runtimeDir || getSummaryRuntimeDir(userDataDir, admitted.artifact);

      const { cudaStatus, summaryCudaStatus } = platform === 'linux'
        ? await admitLinuxCuda({ admitted, registrar, cancelSignal: combinedController.signal })
        : {};

      const binaryInfo = resolveLlamaServerBinary({
        runtimeDir,
        runtimeArtifact: admitted.runtimeArtifact,
        platform,
        fsModule: fs,
        pathModule: path,
        pinnedLinuxServer,
        bundledRuntime: !normalizeDistributionCapabilities(distributionMode).allowsRuntimeCodeDownload,
      });
      if (binaryInfo.mode === 'none') {
        throw new Error('Local Q&A runtime executable could not be verified.');
      }
      // The one-shot runner would load the model a second time for the search words.
      if (binaryInfo.mode !== 'server' && needsSearchWords({ chatTurn })) {
        await searchWithWords({ chatTurn, words: [], signal: combinedController.signal });
        if (chatTurn.retrieved.evidence.length === 0) return null;
      }

      const checkLiveAdmission = createLiveAdmissionCheck({
        registrar, frozenModelId, frozenArtifact, cudaStatus, summaryCudaStatus,
      });
      const { executionMode, serverUrl, serverToken, transientCliState } = await loadModel({
        chatTurn, controller, registrar, cancelSignal: combinedController.signal, admitted, modelPath, runtimeDir,
        binaryInfo, checkLiveAdmission,
      });

      try {
        // Loading takes long enough for another change.
        if (!await hasCurrentEvidence()) return null;
        if (needsSearchWords({ chatTurn })) {
          await addSearchWords({
            chatTurn, question, registrar, signal: combinedController.signal, serverUrl, serverToken,
            inferenceDescriptor: admitted.artifact.inference,
          });
          if (!await hasCurrentEvidence()) return null;
        }
        if (qaState.activeQaRequest && qaState.activeQaRequest.controller === controller) {
          qaState.activeQaRequest.phase = 'generating';
        }
        chatTurn.assertFresh();
        const qaPayload = buildAnswerPayload({
          thread: chatTurn.thread, question, chatMode, activeContextTokens, retrieved: chatTurn.retrieved, admitted, modelPath, runtimeDir,
          executionMode, serverUrl, serverToken,
        });
        return await runAnswer({ chatTurn, registrar, admitted, userDataDir, runtimeDir, executionMode, qaPayload });
      } finally {
        if (transientCliState && qaState.modelState.status === 'loading') {
          reportUnloaded('cli_turn_finished');
        }
      }
    } finally {
      registrar.cleanup();
    }
  }

  return { runQueuedAnswer };
}

module.exports = { createQueuedAnswer };
