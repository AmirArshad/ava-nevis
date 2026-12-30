'use strict';

/**
 * Main-process service for grounded local History Q&A and resident `llama-server` lifecycle.
 *
 * Invariants:
 * - Never starts a model on app startup or when opening the Chat tab (`unloaded` until first hit).
 * - Syncs SQLite FTS5 index & runs `history_qa.retrieval` preflight BEFORE queuing GPU compute or
 *   allocating VRAM; 0-hit queries return `insufficient_evidence` without starting `llama-server`.
 * - Launches `llama-server` strictly on `127.0.0.1:<ephemeralPort>` authenticated with a per-launch
 *   256-bit `LLAMA_API_KEY` env var (never argv, never logged, never exposed to renderer).
 * - Automatically unloads before any competing GPU/CUDA/summary-mutation job, after 10 minutes idle,
 *   and during quit drain / force-quit.
 */

const http = require('http');
const net = require('net');

const {
  AI_COMPUTE_TIMEOUT_MS,
  runWallClockComputeAction,
} = require('../main-process-helpers');
const {
  SUMMARY_ERROR_CODES,
  sanitizeSummaryErrorDetails,
} = require('../main-process/ai-progress-helpers');
const {
  checkAiAddonSetupStatus: defaultCheckAiAddonSetupStatus,
  getSummaryArtifactPath: defaultGetSummaryArtifactPath,
  getSummaryRuntimeDir: defaultGetSummaryRuntimeDir,
} = require('../ai-addon-setup');
const {
  getSummaryArtifactForPlatform: defaultGetSummaryArtifactForPlatform,
  getSummaryRuntimeArtifactForPlatform: defaultGetSummaryRuntimeArtifactForPlatform,
  getModelById: defaultGetModelById,
  getRetiredSummaryModelById: defaultGetRetiredSummaryModelById,
} = require('../ai-addon-state');
const {
  buildSummaryRuntimeEnv: defaultBuildSummaryRuntimeEnv,
} = require('../ai-addon/manifest-store');
const { verifyLinuxLlamaCudaMaps } = require('../main-process/linux-summary-cuda');
const { redactSensitiveText } = require('../ai-progress-sanitizer');
const { MAX_QUESTION_CHARS } = require('../renderer/chat-helpers');
const { normalizeDistributionCapabilities } = require('./distribution-mode');
const { getSummarySlotCoordinator } = require('./summary-process-slot');
const {
  sliceMessagesSinceModeSwitch,
  buildChatHistoryTurns,
} = require('./history-qa/chat-history');
const {
  HISTORY_QA_CANCEL_CODE,
  PINNED_LINUX_LLAMA_SERVER,
  createQaCancelError,
  defaultAllocateLoopbackPort,
  defaultSpawnServerProcess,
  resolveLlamaServerBinary,
  defaultHttpHealthProbe,
  awaitAbortable,
} = require('./history-qa/llama-server-binary');
const { createQueuedAnswer } = require('./history-qa/ask-history-queue');
const { createAskHistorySteps } = require('./history-qa/ask-history-steps');
const { createLlamaServerLifecycle } = require('./history-qa/llama-server-lifecycle');
const { createQaSession } = require('./history-qa/qa-session');
const { needsSearchWords } = require('./history-qa/search-words');

const HISTORY_QA_MODEL_STATE_CHANNEL = 'history-qa-model-state';
const HISTORY_QA_PROGRESS_CHANNEL = 'history-qa-progress';
const DEFAULT_IDLE_UNLOAD_MS = 10 * 60 * 1000;
const DEFAULT_SERVER_STARTUP_TIMEOUT_MS = 120 * 1000;

/**
 * @param {object} deps
 */
function createHistoryQaService(deps) {
  const {
    app,
    path,
    fs,
    net: netModule = net,
    http: httpModule = http,
    pythonConfig,
    spawnTrackedPython,
    spawnSummaryPython = spawnTrackedPython,
    ensureSummaryProcessExited = async () => {},
    getOutstandingSummaryProcess = () => null,
    hasActiveSummaryGeneration = () => false,
    getSummaryDeviceMemory = async () => null,
    spawnServerProcess = defaultSpawnServerProcess,
    getBackendModuleArgs,
    collectPythonProcessOutput,
    enqueueAiComputeAction,
    enqueueGpuResourceActionForQa = (action) => action(),
    hasPendingAiComputeWork = () => false,
    getAiAddonRuntimeOptions,
    checkAiAddonSetupStatus = defaultCheckAiAddonSetupStatus,
    getSummaryArtifactForPlatform = defaultGetSummaryArtifactForPlatform,
    getSummaryRuntimeArtifactForPlatform = defaultGetSummaryRuntimeArtifactForPlatform,
    getModelById = defaultGetModelById,
    getRetiredSummaryModelById = defaultGetRetiredSummaryModelById,
    getSummaryArtifactPath = defaultGetSummaryArtifactPath,
    getSummaryRuntimeDir = defaultGetSummaryRuntimeDir,
    buildSummaryRuntimeEnv = defaultBuildSummaryRuntimeEnv,
    resolveCudaStatusForTranscription = null,
    resolveSummaryCudaStatus = null,
    verifyLlamaCudaMaps = verifyLinuxLlamaCudaMaps,
    historySearchService,
    chatThreadStore,
    sendToRenderer = () => {},
    assertTrustedRendererSender = () => {},
    terminateProcessBestEffort = async (proc) => proc?.kill?.(),
    isQuitCommitted = () => false,
    hasInFlightAiAddonSetup = () => false,
    platform = process.platform,
    arch = process.arch,
    distributionMode = null,
    getSystemCudaDllDirs = () => [],
    resourcesPath = process.resourcesPath,
    idleTimeoutMs = DEFAULT_IDLE_UNLOAD_MS,
    serverStartupTimeoutMs = DEFAULT_SERVER_STARTUP_TIMEOUT_MS,
    serverStopTimeoutMs = 6000,
    allocateLoopbackPort = () => defaultAllocateLoopbackPort(netModule),
    probeServerHealth = ({ port, token }) => defaultHttpHealthProbe({ port, token, httpModule }),
    pinnedLinuxServer = PINNED_LINUX_LLAMA_SERVER,
    baseEnv = process.env,
    retrievalTimeoutMs = 30 * 1000,
    qaTimeoutMs = AI_COMPUTE_TIMEOUT_MS.historyQa,
    answerCloseGraceMs = 3000,
  } = deps;

  const qaState = { modelState: {
      status: 'unloaded',
      modelId: null,
      modelName: null,
      backend: null,
      loadedAt: null,
      reason: 'initial',
    },

    residentServer: null,
    idleTimer: null,
    activeUnloadPromise: null,
    activeQaRequest: null,
    summaryBorrowCount: 0,
    deferredUnloadReason: null };

  function sanitizeModelStatePayload(state) {
    return {
      status: state.status,
      modelId: state.modelId || null,
      modelName: state.modelName || null,
      backend: state.backend || null,
      loadedAt: state.loadedAt || null,
      reason: state.reason || null,
    };
  }

  function emitModelState(patch) {
    qaState.modelState = {
      ...qaState.modelState,
      ...patch,
    };
    sendToRenderer('history-qa-model-state', sanitizeModelStatePayload(qaState.modelState));
  }

  function emitQaProgress(payload) {
    const validErrorCode = payload.phase === 'error' && SUMMARY_ERROR_CODES.has(payload.errorCode)
      ? payload.errorCode
      : null;
    const safeErrorDetails = validErrorCode ? sanitizeSummaryErrorDetails(payload.errorDetails) : null;
    sendToRenderer('history-qa-progress', {
      threadId: payload.threadId || null,
      phase: String(payload.phase || 'status'),
      message: redactSensitiveText(String(payload.message || '')).slice(0, 600),
      ...(Number.isFinite(payload.percent) ? { percent: payload.percent } : {}),
      ...(typeof payload.draftMarkdown === 'string' && payload.draftMarkdown
        ? { draftMarkdown: redactSensitiveText(payload.draftMarkdown).slice(0, 16000) }
        : {}),
      ...(validErrorCode ? { errorCode: validErrorCode } : {}),
      ...(safeErrorDetails ? { errorDetails: safeErrorDetails } : {}),
    });
  }

  function getModelState() {
    return sanitizeModelStatePayload(qaState.modelState);
  }

  function isModelLoaded() {
    return qaState.modelState.status === 'loaded' && Boolean(qaState.residentServer);
  }

  function hasLoadedOrActiveWork() {
    return Boolean(qaState.residentServer || qaState.activeQaRequest || qaState.summaryBorrowCount > 0 || qaState.modelState.status !== 'unloaded');
  }

  function clearIdleTimer() {
    if (qaState.idleTimer) {
      clearTimeout(qaState.idleTimer);
      qaState.idleTimer = null;
    }
  }

  function resetIdleTimer() {
    clearIdleTimer();
    if (!qaState.residentServer || qaState.summaryBorrowCount > 0 || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
      return;
    }
    qaState.idleTimer = setTimeout(() => {
      qaState.idleTimer = null;
      void unloadModel('idle_timeout').catch((err) => {
        console.warn('Idle unload of local Q&A model failed:', err?.message || err);
      });
    }, idleTimeoutMs);
    qaState.idleTimer.unref?.();
  }

  const {
    resolveEligibility, resolveRetiredReplacementEligibility, sanitizeEligibilityResponse,
    cancelActiveQuestion, reportUnloaded, confirmSummaryProcessExit, unloadModel,
    ensureUnloadedForCompetingWork, abortActiveAndUnloadForQuit, forceKillOnShutdown, buildRuntimeSpawnEnv,
    createSetupInProgressError, ensureServerRunning, endLeftoverServer,
  } = createLlamaServerLifecycle({
    qaState, emitModelState, clearIdleTimer, app, path, fs, platform, arch, distributionMode, resourcesPath,
    baseEnv, getAiAddonRuntimeOptions, checkAiAddonSetupStatus, getSummaryArtifactForPlatform,
    getSummaryRuntimeArtifactForPlatform, getModelById, getRetiredSummaryModelById, buildSummaryRuntimeEnv,
    getSystemCudaDllDirs, verifyLlamaCudaMaps, spawnServerProcess, allocateLoopbackPort, probeServerHealth,
    serverStartupTimeoutMs, serverStopTimeoutMs, terminateProcessBestEffort, ensureSummaryProcessExited,
    getOutstandingSummaryProcess, hasActiveSummaryGeneration, hasInFlightAiAddonSetup, isQuitCommitted,
  });

  const { startTwoPhaseQaSession, runPythonStdinJson } = createQaSession({
    qaState, emitQaProgress, confirmSummaryProcessExit, app, pythonConfig, spawnTrackedPython,
    spawnSummaryPython, getBackendModuleArgs, collectPythonProcessOutput, historySearchService,
    terminateProcessBestEffort, answerCloseGraceMs,
  });

  const {
    readRequestedModelId, resolveTurnThread, retrieveEvidence, refreshEvidence, searchWithWords, assertEvidenceCurrent, answerNoMatch,
    saveAnswer, reportFailure,
  } = createAskHistorySteps({
    qaState, emitQaProgress, isModelLoaded, resolveRetiredReplacementEligibility, startTwoPhaseQaSession,
    runPythonStdinJson, app, path, fs, getModelById, getRetiredSummaryModelById, historySearchService,
    chatThreadStore, terminateProcessBestEffort, retrievalTimeoutMs,
  });

  const { runQueuedAnswer } = createQueuedAnswer({
    qaState, emitQaProgress, emitModelState, isModelLoaded, resolveEligibility, reportUnloaded,
    confirmSummaryProcessExit, unloadModel, buildRuntimeSpawnEnv, ensureServerRunning, runPythonStdinJson, refreshEvidence, searchWithWords,
    app, path, fs, platform, distributionMode, pinnedLinuxServer, getSummaryArtifactPath, getSummaryRuntimeDir,
    getSummaryDeviceMemory, resolveCudaStatusForTranscription, resolveSummaryCudaStatus,
    terminateProcessBestEffort, qaTimeoutMs,
  });

  async function askHistory(options = {}, { runQueuedCompute = null } = {}) {
    if (isQuitCommitted()) {
      throw new Error('Cannot answer questions while the app is quitting.');
    }
    if (qaState.activeQaRequest) {
      throw new Error('A local Q&A response is already being generated. Stop it or wait for it to finish.');
    }

    const question = typeof options.question === 'string'
      ? options.question.replace(/\r\n?/g, '\n').trim().slice(0, MAX_QUESTION_CHARS).toWellFormed()
      : '';
    if (!question) {
      throw new Error('Enter a question to search your recordings.');
    }

    const requestedScope = options.scope == null ? null : chatThreadStore.sanitizeScope(options.scope);
    const controller = new AbortController();
    qaState.activeQaRequest = { threadId: null, controller, phase: 'admitting', process: null };
    clearIdleTimer();
    const checkCurrent = () => {
      if (controller.signal.aborted || isQuitCommitted()) throw controller.signal.reason || createQaCancelError();
      if (hasInFlightAiAddonSetup()) throw createSetupInProgressError();
    };
    // What the question has so far. The queued answer, the catch and the finally read the same object.
    const chatTurn = {
      thread: null,
      newThread: null,
      twoPhaseSession: null,
      cleanupQueuedSessionAbort: () => {},
      search: null,
      retrieved: null,
      checkCurrent,
      assertFresh: () => {
        checkCurrent();
        assertEvidenceCurrent({ chatTurn });
      },
    };
    try {
    checkCurrent();
    const requestedThreadModelId = readRequestedModelId(options);
    const { eligibility, frozenModelId, frozenArtifact, activeContextTokens } = await resolveTurnThread({
      chatTurn, options, requestedScope, requestedThreadModelId, signal: controller.signal,
    });
    checkCurrent();
    const effectiveScope = requestedScope ?? chatTurn.thread.scope;
    const isGeneralChat = effectiveScope?.type === 'none';
    const chatMode = isGeneralChat ? 'general' : 'grounded';

    qaState.activeQaRequest.threadId = chatTurn.thread.id;

      const messages = Array.isArray(chatTurn.thread.messages) ? chatTurn.thread.messages : [];
      const modeIsolatedMessages = sliceMessagesSinceModeSwitch(messages, chatMode);

      // General chat skips the retrieval and keeps these.
      chatTurn.retrieved = {
        evidence: [],
        searchedMeetingCount: 0,
        detectedDateFilter: '',
        retrievalMode: '',
        historyTurns: isGeneralChat ? buildChatHistoryTurns(modeIsolatedMessages, chatMode) : [],
      };

      if (!isGeneralChat) {
        await retrieveEvidence({
          chatTurn, controller, question, effectiveScope, modeIsolatedMessages, chatMode, activeContextTokens,
          ignorePeriod: options.ignorePeriod === true,
          searchInOtherLanguages: options.searchInOtherLanguages !== false,
        });

        // Zero-hit preflight gate: NEVER acquire compute queue or allocate VRAM! The one exception is
        // a question in another language than the recordings: only the model can name their words.
        if (chatTurn.retrieved.evidence.length === 0 && !needsSearchWords({ chatTurn })) {
          chatTurn.assertFresh();
          return await answerNoMatch({ chatTurn, options, question });
        }
      }

      if (qaState.activeQaRequest && qaState.activeQaRequest.controller === controller) {
        qaState.activeQaRequest.phase = 'queued';
      }
      emitQaProgress({
        threadId: chatTurn.thread.id,
        phase: 'queued',
        message: hasPendingAiComputeWork()
          ? 'Queued behind active local AI work…'
          : 'Preparing local AI model…',
        percent: 20,
      });

      const queueRunner = runQueuedCompute || ((action) => enqueueAiComputeAction(() => enqueueGpuResourceActionForQa(action)));

      const firstRetrieved = chatTurn.retrieved;
      let qaResult = null;
      try {
        qaResult = await awaitAbortable(queueRunner(async () => runWallClockComputeAction({
          timeoutMs: qaTimeoutMs,
          label: 'Local Library Q&A',
          terminateProcess: terminateProcessBestEffort,
          action: (wallClockRegister, wallClockOpts) => runQueuedAnswer({
            chatTurn, controller, wallClockRegister, wallClockOpts, question, chatMode, frozenModelId, frozenArtifact,
            activeContextTokens,
          }),
        })), controller.signal);
      } catch (error) {
        // A question that found nothing needed no model, so it does not fail when the model does.
        const nothingFound = [firstRetrieved, chatTurn.retrieved].every((retrieved) => !retrieved?.evidence.length);
        if (controller.signal.aborted || isGeneralChat || !nothingFound) throw error;
        console.warn('Could not search in the language of the recordings:', error?.message || error);
        chatTurn.retrieved = firstRetrieved;
      }

      chatTurn.assertFresh();
      // A second search in the queue found nothing.
      if (!qaResult) return await answerNoMatch({ chatTurn, options, question });
      return await saveAnswer({
        chatTurn, options, question, chatMode, isGeneralChat, eligibility, frozenModelId, qaResult,
      });
    } catch (caught) {
      // Whatever failed after a cancel, the user stopped the question.
      const error = controller.signal.aborted ? controller.signal.reason : caught;
      reportFailure({ chatTurn, error });
      throw error;
    } finally {
      chatTurn.cleanupQueuedSessionAbort();
      if (chatTurn.twoPhaseSession) {
        chatTurn.twoPhaseSession.dispose();
        chatTurn.twoPhaseSession = null;
      }
      if (qaState.activeQaRequest?.controller === controller) qaState.activeQaRequest = null;
      if (!qaState.activeQaRequest && qaState.residentServer && !qaState.residentServer.unloading && !qaState.residentServer.exited) resetIdleTimer();
    }
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('get-history-qa-eligibility', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const requestedModelId = typeof options?.modelId === 'string' && options.modelId.trim()
        ? options.modelId.trim()
        : null;
      if (requestedModelId !== null && !getModelById('summary', requestedModelId) && !getRetiredSummaryModelById(requestedModelId)) {
        throw new Error('Invalid Chat model selection.');
      }
      const result = requestedModelId
        ? (await resolveRetiredReplacementEligibility(requestedModelId, {
          verifyChecksums: false,
          verifyChecksumsIfChanged: true,
        })).eligibility
        : await resolveEligibility({
          verifyChecksums: false,
          verifyChecksumsIfChanged: true,
          summaryModelId: null,
          fallbackToUsableLibraryModel: true,
        });
      return sanitizeEligibilityResponse(result);
    });

    ipcMain.handle('get-history-qa-model-state', async (event) => {
      assertTrustedRendererSender(event);
      return getModelState();
    });

    ipcMain.handle('unload-history-qa-model', async (event) => {
      assertTrustedRendererSender(event);
      const outcome = await unloadModel('manual');
      return {
        unloaded: Boolean(outcome && outcome.unloaded),
        ...(outcome && outcome.deferred ? { deferred: true } : {}),
        ...(outcome && outcome.busy ? { busy: true } : {}),
        ...(outcome && outcome.reason ? { reason: outcome.reason } : {}),
        modelState: getModelState(),
      };
    });

    ipcMain.handle('ask-history', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      return askHistory(options || {}, {
        runQueuedCompute: (action) => enqueueAiComputeAction(() => enqueueGpuResourceActionForQa(action)),
      });
    });

    ipcMain.handle('cancel-history-qa', async (event) => {
      assertTrustedRendererSender(event);
      return cancelActiveQuestion('Response generation was stopped.');
    });

    ipcMain.handle('list-chat-threads', async (event, options) => {
      assertTrustedRendererSender(event);
      const threads = await chatThreadStore.listThreads({ readOnly: options?.readOnly === true });
      return { threads };
    });

    ipcMain.handle('get-chat-thread', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const threadId = typeof options === 'string' ? options : options?.threadId;
      const thread = await chatThreadStore.getThread(threadId);
      return { thread };
    });

    ipcMain.handle('create-chat-thread', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const modelId = options?.modelId ?? null;
      if (modelId !== null) {
        if (typeof modelId !== 'string') {
          throw new Error('Invalid Chat model selection.');
        }
        if (!getModelById('summary', modelId)) {
          if (!getRetiredSummaryModelById(modelId)) {
            throw new Error('Invalid Chat model selection.');
          }
          const retiredStatus = await resolveEligibility({ verifyChecksums: false, summaryModelId: modelId });
          if (!retiredStatus.eligible) {
            throw new Error('Invalid Chat model selection.');
          }
        }
      }
      const thread = await chatThreadStore.createThread({ ...(options || {}), modelId });
      return { thread };
    });

    ipcMain.handle('rename-chat-thread', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const thread = await chatThreadStore.renameThread(options?.threadId, options?.title);
      return { thread };
    });

    ipcMain.handle('delete-chat-thread', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const threadId = typeof options === 'string' ? options : options?.threadId;
      return chatThreadStore.deleteThread(threadId);
    });

    ipcMain.handle('update-chat-thread-model', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const modelId = options?.modelId;
      if (modelId !== null) {
        if (typeof modelId !== 'string') {
          throw new Error('Invalid Chat model selection.');
        }
        if (!getModelById('summary', modelId)) {
          if (!getRetiredSummaryModelById(modelId)) {
            throw new Error('Invalid Chat model selection.');
          }
          const retiredStatus = await resolveEligibility({ verifyChecksums: false, summaryModelId: modelId });
          if (!retiredStatus.eligible) {
            throw new Error('Invalid Chat model selection.');
          }
        }
      }
      const thread = await chatThreadStore.updateThreadModel(options?.threadId, modelId);
      return { thread };
    });

    ipcMain.handle('update-chat-thread-scope', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const thread = await chatThreadStore.updateThreadScope(options?.threadId, options?.scope);
      return { thread };
    });
  }

  async function acquireServerForSummary({
    modelId,
    modelName,
    modelPath,
    runtimeDir,
    artifact,
    runtimeArtifact,
    binaryInfo,
    cancelSignal,
    checkLiveAdmission,
  }) {
    clearIdleTimer();
    qaState.summaryBorrowCount += 1;
    let released = false;
    const release = ({ aborted = false } = {}) => {
      if (released) {
        return Promise.resolve();
      }
      released = true;
      qaState.summaryBorrowCount = Math.max(0, qaState.summaryBorrowCount - 1);
      if (aborted && qaState.summaryBorrowCount === 0 && qaState.residentServer && !qaState.residentServer.exited) {
        qaState.deferredUnloadReason = null;
        return unloadModel('summary_aborted', { cancelActive: false }).catch((err) => {
          console.warn('Unload of local Q&A model after aborted summary failed:', err?.message || err);
        });
      }
      if (qaState.summaryBorrowCount === 0 && qaState.deferredUnloadReason && qaState.residentServer && !qaState.residentServer.unloading && !qaState.residentServer.exited) {
        const pendingReason = qaState.deferredUnloadReason;
        qaState.deferredUnloadReason = null;
        void unloadModel(pendingReason, { cancelActive: false }).catch((err) => {
          console.warn('Deferred unload of local Q&A model failed:', err?.message || err);
        });
        return Promise.resolve();
      }
      if (qaState.summaryBorrowCount === 0 && !qaState.activeQaRequest && qaState.residentServer && !qaState.residentServer.unloading && !qaState.residentServer.exited) {
        resetIdleTimer();
      }
      return Promise.resolve();
    };
    try {
      const server = await ensureServerRunning({
        modelId,
        modelName,
        modelPath,
        runtimeDir,
        artifact,
        runtimeArtifact,
        binaryInfo,
        cancelSignal,
        checkLiveAdmission: checkLiveAdmission || (async () => {}),
      });
      return {
        url: server.url,
        token: server.token,
        release,
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  function resolveServerBinaryForSummary({ runtimeDir, runtimeArtifact }) {
    return resolveLlamaServerBinary({
      runtimeDir,
      runtimeArtifact,
      platform,
      fsModule: fs,
      pathModule: path,
      pinnedLinuxServer,
      bundledRuntime: !normalizeDistributionCapabilities(distributionMode).allowsRuntimeCodeDownload,
    });
  }

  const slotCoordinator = getSummarySlotCoordinator(ensureSummaryProcessExited);
  if (slotCoordinator) {
    slotCoordinator.setServerHost({
      resolveServerBinary: resolveServerBinaryForSummary,
      acquireServerForSummary,
      isModelLoaded,
      releaseForCompetingCompute: (reason = 'competing_compute') => ensureUnloadedForCompetingWork(reason),
    });
  }

  return {
    getModelState,
    isModelLoaded,
    hasLoadedOrActiveWork,
    unloadModel,
    ensureUnloadedForCompetingWork,
    abortActiveAndUnloadForQuit,
    forceKillOnShutdown,
    endLeftoverServer,
    cancelActiveQuestion,
    askHistory,
    registerIpc,
  };
}

module.exports = {
  createHistoryQaService,
  resolveLlamaServerBinary,
  HISTORY_QA_MODEL_STATE_CHANNEL,
  HISTORY_QA_PROGRESS_CHANNEL,
  HISTORY_QA_CANCEL_CODE,
  PINNED_LINUX_LLAMA_SERVER,
};
