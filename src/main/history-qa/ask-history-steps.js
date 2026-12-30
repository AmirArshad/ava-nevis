'use strict';

/**
 * The steps of one Chat question outside the compute queue: its thread and model, the retrieval,
 * the saved answer and the failure event. A step that awaits does so on every way to success.
 */

const {
  createCancellableProcessRegistrar,
  buildClearedHuggingFaceTokenEnv,
  buildHuggingFaceOfflineEnv,
} = require('../../main-process-helpers');
const {
  SUMMARY_ERROR_CODES,
  sanitizeSummaryErrorDetails,
} = require('../../main-process/ai-progress-helpers');
const { redactSensitiveText } = require('../../ai-progress-sanitizer');
const { buildChatLanguage, pickLanguageHint } = require('./answer-language');
const { buildChatHistoryTurns } = require('./chat-history');
const { HISTORY_QA_CANCEL_CODE, createQaCancelError, awaitAbortable } = require('./llama-server-binary');
const { buildRecordingsLanguageHint } = require('./search-words');
const { filterMessagesToScope, summarizePriorTurns } = require('./retrieval-context');
const { createUsedRecordings } = require('./used-recordings');

/** How often one question searches when the library changes during the search itself. */
const MAX_SEARCHES = 3;

function createAskHistorySteps(context) {
  const {
    qaState, emitQaProgress, isModelLoaded, resolveRetiredReplacementEligibility, startTwoPhaseQaSession,
    runPythonStdinJson, app, path, fs, getModelById, getRetiredSummaryModelById, historySearchService,
    chatThreadStore, terminateProcessBestEffort, retrievalTimeoutMs,
  } = context;
  const usedRecordings = createUsedRecordings({
    fs, getLibraryPath: () => path.join(app.getPath('userData'), 'recordings', 'meetings.json'),
  });

  /** The model a new chat asks for, or null for the default one. */
  function readRequestedModelId(options) {
    const requestedThreadModelId = options.threadModelId == null ? null : String(options.threadModelId).trim() || null;
    if (
      requestedThreadModelId !== null
      && (typeof options.threadModelId !== 'string'
        || (!getModelById('summary', requestedThreadModelId) && !getRetiredSummaryModelById(requestedThreadModelId)))
    ) {
      throw new Error('Invalid Chat model selection.');
    }
    return requestedThreadModelId;
  }

  /** Finds the thread, or makes a new one, once its model may answer. A new one is stored with its answer. */
  async function resolveTurnThread({ chatTurn, options, requestedScope, requestedThreadModelId, signal }) {
    if (options.threadId) {
      chatTurn.thread = await chatThreadStore.getThread(options.threadId);
    }
    const targetModelId = (chatTurn.thread ? chatTurn.thread.modelId : requestedThreadModelId) || null;
    const allowRetiredMigration = Boolean(chatTurn.thread && targetModelId);
    const { eligibility, migratedFromModelId } = await awaitAbortable(resolveRetiredReplacementEligibility(targetModelId, {
      verifyChecksums: true,
      verifyChecksumsIfChanged: true,
    }, { allowMigration: allowRetiredMigration }), signal);
    if (!eligibility.eligible || (targetModelId && eligibility.modelId !== targetModelId && migratedFromModelId !== targetModelId)) {
      if (targetModelId && !getModelById('summary', targetModelId) && !allowRetiredMigration) {
        throw new Error('Invalid Chat model selection.');
      }
      const err = new Error(eligibility.reason || 'The selected Chat model is unavailable. Choose another model in Settings.');
      if (eligibility.errorCode) {
        err.code = eligibility.errorCode;
        if (eligibility.errorDetails) {
          err.details = eligibility.errorDetails;
        }
      }
      throw err;
    }
    if (options.modelId && options.modelId !== eligibility.modelId && options.modelId !== migratedFromModelId) {
      throw new Error('The Chat model changed. Review the model selection and retry.');
    }
    if (chatTurn.thread && migratedFromModelId) {
      chatTurn.thread = await chatThreadStore.updateThreadModel(chatTurn.thread.id, eligibility.modelId);
    }
    if (!chatTurn.thread) {
      chatTurn.newThread = chatThreadStore.buildThread({ scope: requestedScope, modelId: requestedThreadModelId });
      chatTurn.thread = chatTurn.newThread;
    }
    const frozenModelId = eligibility.modelId;
    const frozenArtifact = JSON.stringify([eligibility.artifact, eligibility.runtimeArtifact, eligibility.runtimeDir]);
    const activeContextTokens = Number(eligibility.artifact?.inference?.contextTokens) || 32768;
    return { eligibility, frozenModelId, frozenArtifact, activeContextTokens };
  }

  /** Finds the evidence for a grounded question, and again when the library changes meanwhile. */
  async function retrieveEvidence({ chatTurn, ...search }) {
    chatTurn.search = search;
    for (let searches = 1; ; searches += 1) {
      chatTurn.retrieved = await searchOnce({ chatTurn, ...search }); // eslint-disable-line no-await-in-loop
      if (searches === MAX_SEARCHES || chatTurn.retrieved.generation === historySearchService.getGeneration()) return;
    }
  }

  /** A question that waited searches again when any recording changed. */
  async function refreshEvidence({ chatTurn, signal }) {
    if (!chatTurn.search || chatTurn.retrieved.generation === historySearchService.getGeneration()) return;
    await retrieveEvidence({ chatTurn, ...chatTurn.search, signal });
  }

  /** Searches again with the words of the model. When that fails, the evidence of the first search stays. */
  async function searchWithWords({ chatTurn, words, signal }) {
    const search = chatTurn.search;
    const retrieved = chatTurn.retrieved;
    if (words.length > 0) {
      try {
        await retrieveEvidence({ chatTurn, ...search, signal, extraSearchWords: words });
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn('The search with words in the language of the recordings failed:', error?.message || error);
        endWaitingSession({ chatTurn });
      }
    }
    chatTurn.search = { ...search, extraSearchWords: [] };
    chatTurn.retrieved = retrieved;
  }

  /** Refuses an answer when a recording it uses changed after the search. */
  function assertEvidenceCurrent({ chatTurn }) {
    const retrieved = chatTurn.retrieved;
    if (!retrieved?.records) return;
    const generation = historySearchService.getGeneration();
    if (generation === retrieved.checkedGeneration) return;
    if (!usedRecordings.areUnchanged(retrieved.records, retrieved.evidence)) {
      throw new Error('A recording used for this answer changed. Ask again.');
    }
    retrieved.checkedGeneration = generation;
  }

  /** Ends the Python session that waits with the evidence of an earlier search. */
  function endWaitingSession({ chatTurn }) {
    chatTurn.cleanupQueuedSessionAbort();
    chatTurn.cleanupQueuedSessionAbort = () => {};
    chatTurn.twoPhaseSession?.dispose();
    chatTurn.twoPhaseSession = null;
  }

  /** One search. The Python session stays open for the answer when there is any evidence. */
  async function searchOnce({
    chatTurn, controller, signal = controller.signal, question, effectiveScope, modeIsolatedMessages, chatMode, activeContextTokens,
    ignorePeriod, searchInOtherLanguages, extraSearchWords = [],
  }) {
    endWaitingSession({ chatTurn });
    chatTurn.retrieved = null;
    if (qaState.activeQaRequest?.controller === controller) qaState.activeQaRequest.phase = 'retrieving';
    const preflightRegistrar = createCancellableProcessRegistrar({
      cancelSignal: signal,
      terminateProcess: terminateProcessBestEffort,
      registerProcess: (proc) => {
        if (qaState.activeQaRequest && qaState.activeQaRequest.controller === controller) {
          qaState.activeQaRequest.process = proc;
        }
        return proc;
      },
      createCancelError: () => createQaCancelError(),
    });

    emitQaProgress({
      threadId: chatTurn.thread.id,
      phase: 'retrieving',
      message: 'Searching your transcripts…',
      percent: 10,
    });

    const generation = historySearchService.getGeneration();
    // Read before the sync: a later change can then only look like a change, never go unseen.
    const records = await usedRecordings.snapshot() || new Map();
    await awaitAbortable(historySearchService.ensureSynced(), signal);
    preflightRegistrar.throwIfCancelled();
    const existingMessages = filterMessagesToScope(modeIsolatedMessages, effectiveScope);
    const historyTurns = buildChatHistoryTurns(existingMessages, chatMode);

    const { threadContext, priorTurnContext } = summarizePriorTurns(existingMessages);

    // The model gets the question with its lines. The search reads one line.
    const searchQuestion = question.replace(/\s+/g, ' ');
    const chatLanguage = buildChatLanguage(chatTurn.thread, searchQuestion);
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    const indexPath = historySearchService.getIndexPath();
    const retrievalPayload = {
      question: searchQuestion,
      scope: effectiveScope,
      contextTokens: activeContextTokens,
      ...(historyTurns.length > 0 ? { history: historyTurns } : {}),
      ...(threadContext ? { threadContext } : {}),
      ...(priorTurnContext ? { priorTurnContext } : {}),
      ...(chatLanguage ? { chatLanguage } : {}),
      ...(ignorePeriod ? { ignorePeriod } : {}),
      ...(searchInOtherLanguages ? {} : { searchInOtherLanguages }),
      ...(extraSearchWords.length > 0 ? { extraSearchWords } : {}),
      sync: false,
    };
    const runRetrieval = () => {
      const preflightEnv = buildClearedHuggingFaceTokenEnv(buildHuggingFaceOfflineEnv());
      const session = startTwoPhaseQaSession({
        env: preflightEnv,
        threadId: chatTurn.thread.id,
      });
      if (session) {
        chatTurn.twoPhaseSession = session;
        return session.retrieve({
          payload: {
            recordingsDir,
            indexPath,
            ...retrievalPayload,
          },
          timeoutMs: retrievalTimeoutMs,
          registrar: preflightRegistrar,
        });
      }
      return runPythonStdinJson({
        moduleName: 'history_qa.retrieval',
        args: [
          '--recordings-dir',
          recordingsDir,
          '--index-path',
          indexPath,
          '--stdin-json',
        ],
        payload: retrievalPayload,
        timeoutMs: retrievalTimeoutMs,
        registrar: preflightRegistrar,
        threadId: chatTurn.thread.id,
      });
    };
    const retrieval = await awaitAbortable(historySearchService.enqueueOperation(async () => {
      chatTurn.assertFresh();
      try {
        return await runRetrieval();
      } catch (error) {
        if (!signal.aborted && /^history_qa\.retrieval timed out/.test(error?.message)) historySearchService.repairBeforeNextSync();
        throw error;
      }
    }), signal);
    chatTurn.assertFresh();
    preflightRegistrar.cleanup();
    preflightRegistrar.throwIfCancelled();

    const evidence = Array.isArray(retrieval.evidence) ? retrieval.evidence : [];
    const searchedMeetingCount = Number(retrieval.searchedMeetingCount) || 0;
    const scopeMeetingCount = Number(retrieval.scopeMeetingCount) || 0;
    const detectedDateFilter = typeof retrieval.detectedDateFilter === 'string'
      ? retrieval.detectedDateFilter
      : '';
    const retrievalMode = typeof retrieval.retrievalMode === 'string'
      ? retrieval.retrievalMode
      : '';

    if (chatTurn.twoPhaseSession && evidence.length > 0) {
      const handleQueuedAbort = () => {
        chatTurn.twoPhaseSession?.dispose();
      };
      controller.signal.addEventListener('abort', handleQueuedAbort, { once: true });
      chatTurn.cleanupQueuedSessionAbort = () => controller.signal.removeEventListener('abort', handleQueuedAbort);
    }

    return {
      evidence, searchedMeetingCount, scopeMeetingCount, detectedDateFilter, retrievalMode, historyTurns, records, generation, checkedGeneration: generation,
      ignorePeriod, wordRequest: retrieval.wordRequest || null, mostlyIn: retrieval.mostlyIn || null,
    };
  }

  /** Saves and returns the answer of a question without evidence. The model writes none of it. */
  async function answerNoMatch({ chatTurn, options, question }) {
    const { searchedMeetingCount, scopeMeetingCount, detectedDateFilter, retrievalMode, ignorePeriod } = chatTurn.retrieved;
    const noMatchAnswer = searchedMeetingCount === 0
      ? 'No indexed recordings match the selected filter yet.'
      : (detectedDateFilter
        ? `No matching excerpts were found for ${detectedDateFilter} in the selected recordings.`
        : 'No matching excerpts were found in the selected recordings for that question.');
    const persisted = await chatThreadStore.appendTurn(chatTurn.thread.id, {
      question,
      status: 'no_matching_excerpts',
      failureReason: 'no_matching_excerpts',
      detectedDateFilter: detectedDateFilter || null,
      chatMode: 'grounded',
      retrievalMode: retrievalMode || null,
      answerMarkdown: noMatchAnswer,
      citations: [],
      searchedMeetingCount,
      ...(scopeMeetingCount ? { scopeMeetingCount } : {}),
      evidenceCount: 0,
      ...(ignorePeriod ? { ignorePeriod } : {}),
      ...buildRecordingsLanguageHint(chatTurn.retrieved),
      scope: options.scope || null,
    }, { beforeCommit: chatTurn.assertFresh, newThread: chatTurn.newThread });
    emitQaProgress({
      threadId: chatTurn.thread.id,
      phase: 'completed',
      message: 'Done.',
      percent: 100,
    });
    return {
      ...persisted,
      status: 'no_matching_excerpts',
      chatMode: 'grounded',
      failureReason: 'no_matching_excerpts',
      detectedDateFilter: detectedDateFilter || null,
      retrievalMode: retrievalMode || null,
      modelLoaded: isModelLoaded(),
      searchedMeetingCount,
      evidenceCount: 0,
    };
  }

  /** Saves and returns the answer. A General chat keeps no citations, sources or counts. */
  async function saveAnswer({ chatTurn, options, question, chatMode, isGeneralChat, eligibility, frozenModelId, qaResult }) {
    const { evidence, searchedMeetingCount, detectedDateFilter, retrievalMode, ignorePeriod } = chatTurn.retrieved;
    const finalStatus = qaResult.status || 'answered';
    const finalFailureReason = qaResult.failureReason || null;
    const finalDateFilter = isGeneralChat ? null : (qaResult.detectedDateFilter || detectedDateFilter || null);
    const finalRetrievalMode = isGeneralChat ? null : (qaResult.retrievalMode || retrievalMode || null);
    const finalInspectedSources = isGeneralChat
      ? []
      : (Array.isArray(qaResult.inspectedSources) ? qaResult.inspectedSources : []);
    const finalCitations = isGeneralChat
      ? []
      : (Array.isArray(qaResult.citations) ? qaResult.citations : []);
    const finalSearchedMeetingCount = isGeneralChat
      ? 0
      : (Number(qaResult.searchedMeetingCount) || searchedMeetingCount);
    const finalEvidenceCount = isGeneralChat
      ? 0
      : (Number(qaResult.evidenceCount) || evidence.length);
    const model = getModelById('summary', frozenModelId) || getRetiredSummaryModelById(frozenModelId);
    const languageHint = pickLanguageHint({ thread: chatTurn.thread, model, qaResult });
    const persisted = await chatThreadStore.appendTurn(chatTurn.thread.id, {
      question,
      status: finalStatus,
      chatMode,
      failureReason: finalFailureReason,
      detectedDateFilter: finalDateFilter,
      retrievalMode: finalRetrievalMode,
      answerMarkdown: qaResult.answerMarkdown || '',
      citations: finalCitations,
      inspectedSources: finalInspectedSources,
      modelId: frozenModelId,
      modelName: eligibility.modelName,
      searchedMeetingCount: finalSearchedMeetingCount,
      ...(!isGeneralChat && chatTurn.retrieved.scopeMeetingCount ? { scopeMeetingCount: chatTurn.retrieved.scopeMeetingCount } : {}),
      evidenceCount: finalEvidenceCount,
      ...(qaResult.leftOutLines ? { leftOutLines: qaResult.leftOutLines } : {}),
      ...(ignorePeriod ? { ignorePeriod } : {}),
      ...(qaResult.languageRequest ? { languageRequest: qaResult.languageRequest } : {}),
      ...(languageHint ? { languageHint } : {}),
      scope: options.scope || null,
    }, { beforeCommit: chatTurn.assertFresh, newThread: chatTurn.newThread });

    emitQaProgress({
      threadId: chatTurn.thread.id,
      phase: 'completed',
      message: 'Done.',
      percent: 100,
    });

    return {
      ...persisted,
      status: finalStatus,
      chatMode,
      failureReason: finalFailureReason,
      detectedDateFilter: finalDateFilter,
      retrievalMode: finalRetrievalMode,
      modelLoaded: isModelLoaded(),
      searchedMeetingCount: finalSearchedMeetingCount,
      evidenceCount: finalEvidenceCount,
    };
  }

  /** Sends the one event of a question that was stopped or failed. */
  function reportFailure({ chatTurn, error }) {
    if (error && (error.name === 'AbortError' || error.code === HISTORY_QA_CANCEL_CODE)) {
      emitQaProgress({
        threadId: chatTurn.thread?.id || null,
        phase: 'cancelled',
        message: 'Response generation was stopped.',
      });
    } else {
      const errorCode = error && SUMMARY_ERROR_CODES.has(error.code) ? error.code : null;
      const errorDetails = errorCode ? sanitizeSummaryErrorDetails(error.details) : null;
      emitQaProgress({
        threadId: chatTurn.thread?.id || null,
        phase: 'error',
        message: redactSensitiveText(error?.message || 'Local Q&A failed.'),
        ...(errorCode ? { errorCode } : {}),
        ...(errorDetails ? { errorDetails } : {}),
      });
    }
  }

  return {
    readRequestedModelId, resolveTurnThread, retrieveEvidence, refreshEvidence, searchWithWords, assertEvidenceCurrent, answerNoMatch,
    saveAnswer, reportFailure,
  };
}

module.exports = { createAskHistorySteps };
