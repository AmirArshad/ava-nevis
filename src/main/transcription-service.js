'use strict';

/**
 * Transcription, diarization, and retry IPC service for the AvaNevis main
 * process.
 *
 * Owns Parakeet v3 engine setup/status, the per-recording transcription queue
 * (record, import, Retry, resume), speaker-guided Parakeet transcription,
 * post-pass diarization and retry-transcription IPC channels plus related spawn
 * helpers. Whisper was removed in H-3: a request that names it fails closed with
 * WHISPER_RETIRED. Cross-module dependencies are injected via `deps`.
 */

const {
  isSafeRecordingsMarkdownPath,
  runWallClockComputeAction: defaultRunWallClockComputeAction,
  getActiveWallClockComputeJobs,
  QUEUE_JOB_STATUSES,
  isTranscriptionJobCancelled,
  resolveMeetingDurationSeconds,
  isTranscriptionJobDeleted,
  getTranscriptionCancelGuardGeneration,
  getTranscriptionDeleteGuardGeneration,
} = require('../main-process-helpers');
const { checkAiAddonSetupStatus: defaultCheckAiAddonSetupStatus } = require('../ai-addon-setup');
const crypto = require('crypto');
const {
  getStatus: getParakeetStatus,
  getComputeStatus: getParakeetComputeStatus,
  resolveDefaultParakeetAdapterId: defaultResolveDefaultParakeetAdapterId,
  setupParakeet,
  validateParakeet,
} = require('./parakeet-setup');
const {
  resolveParakeetReplacementRequest,
  resolveTranscriptionRequest,
  validateStoredRequest,
} = require('./transcription-engine-resolver');
const {
  canStartGuidedDiarization,
} = require('../ai-addon/manifest-store');
const { normalizeTagStrict } = require('../renderer/tag-helpers');
const { AUDIO_ONLY_TRANSCRIPTION_ERROR } = require('../main-process/transcription-placeholder');
const {
  ENGINE_QWEN3_ASR,
} = require('./qwen3-asr-catalog');
const {
  verifyQwen3AsrModelFiles,
  verifyQwen3AsrRuntimeFiles,
} = require('./qwen3-asr-runtime');
const {
  getStatus: getQwen3AsrStatus,
  removeQwen3Asr,
  setupQwen3Asr,
  validateQwen3Asr,
} = require('./qwen3-asr-setup');
const {
  cleanupQwen3AsrTempDirs,
} = require('./transcription/qwen3-asr-temp');
const { createSpawnArgs } = require('./transcription/spawn-args');
const { createTempDirs } = require('./transcription/temp-dirs');
const { createParakeetProbeCache } = require('./transcription/parakeet-probe-cache');
const { createDiarizationArtifacts } = require('./transcription/diarization-artifacts');
const { registerEngineSetupIpc } = require('./transcription/engine-setup-ipc');
const { registerJobIpc } = require('./transcription/job-ipc');
const { createQwen3AsrDevice } = require('./transcription/qwen3-asr-device');
const { createQueueJobs } = require('./transcription/queue-jobs');
const { createParakeetJob } = require('./transcription/parakeet-job');
const { createQwen3AsrJob } = require('./transcription/qwen3-asr-job');

const QWEN3_ASR_STORE_DISABLED_REASON = 'Qwen3-ASR runtime downloads are not available in Microsoft Store builds.';

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('path')} deps.path
 * @param {typeof import('fs')} deps.fs
 * @param {typeof import('os')} deps.os
 * @param {object} deps.pythonConfig
 * @param {Function} deps.spawnTrackedPython
 * @param {Function} deps.getBackendModuleArgs
 * @param {Function} deps.enqueueAiComputeAction
 * @param {Function} [deps.resolveSummaryCudaStatus] Linux nvidia-smi driver/GPU probe (H-6); gates Linux Speaker ID since H-7
 * @param {Function} deps.buildCudaRuntimeEnv
 * @param {Function} deps.getAiAddonRuntimeOptions
 * @param {Function} deps.collectPythonProcessOutput
 * @param {Function} deps.sendToRenderer
 * @param {Function} deps.appendSpawnLogBuffer
 * @param {Function} deps.appendSpawnJsonStdout
 * @param {Function} deps.assertTrustedRendererSender
 * @param {Function} deps.getRecordingsDir
 * @param {Function} deps.assertSafeExistingRecordingAudioPath
 * @param {Function} deps.assertSafeExistingSegmentsPath
 * @param {Function} deps.assertSafeExistingTranscriptPath
 * @param {Function} deps.terminateProcessBestEffort
 * @param {Function} deps.summarizeDiarizationError
 * @param {Function} deps.sanitizeTranscriptionError
 * @param {Function} deps.buildTranscriptionPlaceholderMarkdown
 * @param {Function} [deps.createAbortableComputeAction]
 * @param {Function} [deps.addMeetingToHistory]
 * @param {Function} [deps.updateMeetingAiMetadata]
 * @param {Function} [deps.listMeetings]
 * @param {Function} [deps.hasPendingAiComputeWork]
 * @param {Function} [deps.isQuitCommitted]
 * @param {Function} [deps.validateAiMetadataPaths]
 */
function createTranscriptionService(deps) {
  const {
    app,
    path,
    fs,
    os,
    pythonConfig,
    spawnTrackedPython,
    getBackendModuleArgs,
    enqueueAiComputeAction,
    enqueueGpuResourceAction = null,
    createAbortableComputeAction = ({ action }) => enqueueAiComputeAction(action),
    hasPendingAiComputeWork = () => false,
    getCachedCudaStatus,
    resolveSummaryCudaStatus = null,
    getCachedSummaryCudaStatus = null,
    buildCudaRuntimeEnv,
    getAiAddonRuntimeOptions,
    collectPythonProcessOutput,
    sendToRenderer,
    appendSpawnLogBuffer,
    appendSpawnJsonStdout,
    assertTrustedRendererSender,
    getRecordingsDir,
    assertSafeExistingRecordingAudioPath,
    assertSafeExistingSegmentsPath,
    assertSafeExistingTranscriptPath,
    terminateProcessBestEffort,
    summarizeDiarizationError,
    sanitizeTranscriptionError,
    buildTranscriptionPlaceholderMarkdown,
    addMeetingToHistory = null,
    stageTranscriptionRequest = null,
    excludeIncompleteTranscription = null,
    commitTranscriptionAttempt = null,
    failTranscriptionAttempt = null,
    spawnParakeetPython = null,
    runParakeetDiarizationProcessForJob = null,
    getParakeetStatusForJob = getParakeetComputeStatus,
    getParakeetStatusForImport = getParakeetStatus,
    getGuidedDiarizationStatusForJob = null,
    probeParakeetRuntime = null,
    runParakeetProcessForJob = null,
    consumeCapturedTranscriptionRequest = null,
    consumeCapturedAudioOnly = null,
    isCapturedAudioOnly = () => false,
    updateMeetingAiMetadata = null,
    listMeetings = async () => [],
    isQuitCommitted = () => false,
    setupParakeetImplementation = setupParakeet,
    validateParakeetImplementation = validateParakeet,
    getActiveWallClockComputeJobs: getActiveWallClockJobs = getActiveWallClockComputeJobs,
    runWallClockComputeAction = defaultRunWallClockComputeAction,
    resolveSpeakrsCliPath = null,
    checkAiAddonSetupStatus = defaultCheckAiAddonSetupStatus,
    resourcesPath = process.resourcesPath,
    distributionMode = null,
    getSystemCudaStatus = null,
    getSystemCudaDllDirs = () => [],
    resolveDefaultParakeetAdapterId = defaultResolveDefaultParakeetAdapterId,
    getQwen3AsrStatusImplementation = getQwen3AsrStatus,
    setupQwen3AsrImplementation = setupQwen3Asr,
    validateQwen3AsrImplementation = validateQwen3Asr,
    removeQwen3AsrImplementation = removeQwen3Asr,
    verifyQwen3AsrModelFilesImplementation = verifyQwen3AsrModelFiles,
    verifyQwen3AsrRuntimeFilesImplementation = verifyQwen3AsrRuntimeFiles,
    detectCpuAvx2SupportImplementation = null,
    detectQwen3AsrCuda13 = null,
    runQwen3AsrProcessForJob = null,
  } = deps;

  const {
    isStoreDistributionMode, requiresStoreParakeetCuda, getParakeetSystemCudaDirs,
    spawnParakeetWithStoreCache, buildManagedModuleShim, buildManagedPythonModuleArgs,
    throwIfPackagedSpeakrsCliMissing, buildDiarizationChildEnv, buildManagedDiarizationArgs,
    buildManagedDiarizationGuidedTranscriptionArgs,
  } = createSpawnArgs({
    app, path, fs, pythonConfig, getBackendModuleArgs, buildCudaRuntimeEnv, spawnParakeetPython,
    resolveSpeakrsCliPath, resourcesPath, distributionMode, getSystemCudaDllDirs,
  });

  const {
    activeParakeetTempDirs, activeQwen3AsrTempDirs, getParakeetTempRootInfo,
    resolveJailedParakeetUserDataTempRoot, cleanupParakeetDecodeTempDirs, cleanupServiceQwen3AsrTempDirs,
    cleanupGuidedTranscriptTempFiles,
  } = createTempDirs({
    app, path, fs, os, getRecordingsDir,
  });

  // Service-scoped so the storage busy gate (hasActiveDownloadsOrSetup) and
  // global download snapshot see in-flight Parakeet setups started through registerIpc.
  const parakeetSetupControllers = new Map();
  const parakeetSetupSnapshots = new Map();

  function getActiveDownloadsSnapshot() {
    const items = [];
    for (const [operationId, snapshot] of parakeetSetupSnapshots.entries()) {
      if (!parakeetSetupControllers.has(operationId)) continue;
      items.push({ ...snapshot });
    }
    return items;
  }

  const {
    verifiedParakeetProbeCache, invalidateParakeetProbeCache, getParakeetRuntimeDirStamp,
    buildCudaProbeFingerprint, buildParakeetProbeCacheKey, recordVerifiedParakeetProbe,
    resolveValidatedPreparedAudioPath,
  } = createParakeetProbeCache({
    path, fs, getCachedCudaStatus, getSystemCudaStatus,
  });

  const {
    enqueueMeetingControl, transcriptionQueueState, inFlightJobsByMeetingId, inFlightAttemptTokenByMeetingId,
    publishTranscriptionQueueState, getBusyTranscriptionJobCount, getTranscriptionQueueStatePayload,
    syncMeetingTitleToQueue, getJobEpoch, bumpJobEpoch, throwIfJobBlocked,
    terminateActiveTranscriptionComputeJobs, awaitInFlightJobSettlement, cancelJobForDelete,
    clearMeetingDeleteGuard, admitMeetingTranscriptionJob, lookupMeetingById,
    updateMeetingTranscriptionStatus, updateMeetingAiMetadataBounded,
  } = createQueueJobs({
    pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput, sendToRenderer,
    getRecordingsDir, terminateProcessBestEffort, sanitizeTranscriptionError, updateMeetingAiMetadata,
    isQuitCommitted, getActiveWallClockJobs, runWallClockComputeAction,
    runParakeetMeetingJob: (options) => runParakeetMeetingJob(options),
    runQwen3AsrMeetingJob: (options) => runQwen3AsrMeetingJob(options),
    snapshotTranscriptionRequest: (request) => snapshotTranscriptionRequest(request),
    createRetiredWhisperError: () => createRetiredWhisperError(),
  });

  const {
    resolveGuidedDiarizationStatus, requireDiarizationComputeAdmission, persistGuidedDiarizationArtifacts,
    persistDiarizationFailureArtifacts, writeAttemptCaptionsSidecar, cleanupAttemptCaptionsSidecar,
  } = createDiarizationArtifacts({
    path, fs, getCachedCudaStatus, resolveSummaryCudaStatus, getAiAddonRuntimeOptions, sendToRenderer,
    getRecordingsDir, updateMeetingAiMetadata, checkAiAddonSetupStatus, distributionMode,
    isStoreDistributionMode, throwIfPackagedSpeakrsCliMissing, updateMeetingAiMetadataBounded,
  });

  const {
    createQwen3AsrError, createQwen3AsrStoreDisabledError, resolveCpuAvx2Support,
    resolveDefaultQwen3AsrDeviceSync, detectHasCuda13, getQwen3AsrEngineStatus, transcriptionTargetOptions,
    qwen3AsrTargetOptions, newWorkTargetOptions,
  } = createQwen3AsrDevice({
    QWEN3_ASR_STORE_DISABLED_REASON, app, path, fs, os, getCachedCudaStatus, resolveSummaryCudaStatus,
    getCachedSummaryCudaStatus, distributionMode, getSystemCudaStatus, resolveDefaultParakeetAdapterId,
    getQwen3AsrStatusImplementation, detectCpuAvx2SupportImplementation, detectQwen3AsrCuda13,
    isStoreDistributionMode,
    parakeetTargetOptions: (options) => parakeetTargetOptions(options),
  });

  const { resolveParakeetBundledSitePackages, runParakeetMeetingJob } = createParakeetJob({
    app, path, fs, os, pythonConfig, spawnTrackedPython, getBackendModuleArgs, enqueueAiComputeAction,
    collectPythonProcessOutput, sendToRenderer, getRecordingsDir, assertSafeExistingRecordingAudioPath,
    terminateProcessBestEffort, summarizeDiarizationError, sanitizeTranscriptionError,
    commitTranscriptionAttempt, failTranscriptionAttempt, spawnParakeetPython,
    runParakeetDiarizationProcessForJob, getParakeetStatusForJob, getGuidedDiarizationStatusForJob,
    probeParakeetRuntime, runParakeetProcessForJob, isQuitCommitted, runWallClockComputeAction, resourcesPath,
    distributionMode, getParakeetSystemCudaDirs, requiresStoreParakeetCuda, spawnParakeetWithStoreCache,
    buildDiarizationChildEnv, buildManagedDiarizationGuidedTranscriptionArgs, getParakeetTempRootInfo,
    activeParakeetTempDirs, resolveJailedParakeetUserDataTempRoot, getParakeetRuntimeDirStamp,
    invalidateParakeetProbeCache, verifiedParakeetProbeCache, buildCudaProbeFingerprint,
    buildParakeetProbeCacheKey, recordVerifiedParakeetProbe, resolveValidatedPreparedAudioPath,
    transcriptionQueueState, inFlightAttemptTokenByMeetingId, publishTranscriptionQueueState, getJobEpoch,
    throwIfJobBlocked, lookupMeetingById, resolveGuidedDiarizationStatus, persistGuidedDiarizationArtifacts,
    writeAttemptCaptionsSidecar, persistDiarizationFailureArtifacts, cleanupAttemptCaptionsSidecar,
    transcriptionTargetOptions,
  });

  const {
    resolveQwen3AsrModelFilePath, runQwen3AsrBootstrapValidate, runQwen3AsrMeetingJob,
  } = createQwen3AsrJob({
    app, path, fs, pythonConfig, spawnTrackedPython, getBackendModuleArgs, enqueueAiComputeAction,
    collectPythonProcessOutput, sendToRenderer, getRecordingsDir, assertSafeExistingRecordingAudioPath,
    terminateProcessBestEffort, sanitizeTranscriptionError, commitTranscriptionAttempt,
    failTranscriptionAttempt, isQuitCommitted, runWallClockComputeAction,
    verifyQwen3AsrModelFilesImplementation, verifyQwen3AsrRuntimeFilesImplementation,
    runQwen3AsrProcessForJob, isStoreDistributionMode, activeQwen3AsrTempDirs, transcriptionQueueState,
    inFlightAttemptTokenByMeetingId, publishTranscriptionQueueState, getJobEpoch, throwIfJobBlocked,
    lookupMeetingById, writeAttemptCaptionsSidecar, cleanupAttemptCaptionsSidecar, createQwen3AsrError,
    createQwen3AsrStoreDisabledError, resolveCpuAvx2Support, detectHasCuda13, qwen3AsrTargetOptions,
    requestsHaveSameIdentity,
  });

  function createRetiredWhisperError() {
    const error = new Error('Whisper has been replaced by Parakeet v3 for new transcriptions. Existing Whisper transcripts stay readable.');
    error.code = 'WHISPER_RETIRED';
    return error;
  }

  function resolveReplacementParakeetRequest(language) {
    const resolved = resolveParakeetReplacementRequest({ language }, newWorkTargetOptions());
    if (!resolved.ok) {
      const error = new Error(resolved.message);
      error.code = resolved.code;
      throw error;
    }
    return resolved.request;
  }

  function requestModelLabel(request) {
    if (request && (request.engine === 'parakeet' || request.engine === ENGINE_QWEN3_ASR)) {
      return request.modelId;
    }
    return request && request.modelSize;
  }

  function snapshotTranscriptionRequest(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
    // Requests are flat, allowlisted scalar records. Copy synchronously at the
    // admission boundary so renderer/caller mutation cannot change queued work.
    return Object.freeze({ ...request });
  }

  function requestsHaveSameIdentity(left, right) {
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
    if (left.engine === ENGINE_QWEN3_ASR && right.engine === ENGINE_QWEN3_ASR) {
      const coreKeys = [
        'schemaVersion',
        'attemptId',
        'engine',
        'modelId',
        'artifactRevision',
        'language',
        'boundaryPolicy',
      ];
      if (!coreKeys.every((key) => left[key] === right[key])) {
        return false;
      }
      if (left.runtimeId && right.runtimeId && left.runtimeId !== right.runtimeId) {
        return false;
      }
      if (left.device && right.device && left.device !== right.device) {
        return false;
      }
      return true;
    }
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
  }

  async function canonicalStoredRequest(meeting) {
    if (!meeting || !meeting.transcriptionRequest) return null;
    const isQwen3 = String(meeting.transcriptionRequest.engine || '').trim().toLowerCase() === ENGINE_QWEN3_ASR;
    const targetOpts = isQwen3 ? await qwen3AsrTargetOptions() : transcriptionTargetOptions();
    const stored = validateStoredRequest(meeting.transcriptionRequest, targetOpts);
    if (!stored.ok) {
      const error = new Error(stored.message);
      error.code = stored.code;
      throw error;
    }
    return stored.request;
  }

  async function stageTranscriptionRequestForAttempt(meetingId, request) {
    if (typeof stageTranscriptionRequest !== 'function') {
      const error = new Error('Transcription request was not saved.');
      error.code = 'PENDING_MEETING_PERSIST_FAILED';
      throw error;
    }
    let staged;
    try {
      staged = await stageTranscriptionRequest(meetingId, request, {
        cancelGeneration: getTranscriptionCancelGuardGeneration(transcriptionQueueState, meetingId),
        deleteGeneration: getTranscriptionDeleteGuardGeneration(transcriptionQueueState, meetingId),
      });
    } catch (stageError) {
      if (stageError && (
        stageError.code === 'TRANSCRIPTION_DELETED'
        || stageError.code === 'TRANSCRIPTION_CANCELLED'
      )) {
        throw stageError;
      }
      const error = new Error('Transcription request was not saved.');
      error.code = 'PENDING_MEETING_PERSIST_FAILED';
      throw error;
    }
    const canonical = await canonicalStoredRequest(staged);
    if (!staged || staged.id !== meetingId || !requestsHaveSameIdentity(canonical, request)) {
      const error = new Error('Transcription request was not saved.');
      error.code = 'PENDING_MEETING_PERSIST_FAILED';
      throw error;
    }
    return staged;
  }

  function choiceSelection(selection) {
    if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
      return null;
    }
    const choices = {};
    for (const key of ['engine', 'language', 'modelSize', 'model', 'modelId', 'variant', 'adapterId', 'device', 'contextTerms']) {
      if (selection[key] != null && String(selection[key]).trim() !== '') {
        choices[key] = selection[key];
      }
    }
    return Object.keys(choices).length ? choices : null;
  }

  async function resolveFinalizeTranscriptionRequest({
    audioPath,
    language,
    modelSize,
    transcriptionSelection,
  }) {
    if (typeof consumeCapturedTranscriptionRequest === 'function') {
      const captured = consumeCapturedTranscriptionRequest(audioPath);
      if (captured) {
        const isQwen3 = String(captured.engine || '').trim().toLowerCase() === ENGINE_QWEN3_ASR;
        const targetOpts = isQwen3 ? await qwen3AsrTargetOptions() : transcriptionTargetOptions();
        const stored = validateStoredRequest(captured, targetOpts);
        if (!stored.ok) {
          const error = new Error(stored.message);
          error.code = stored.code;
          throw error;
        }
        return stored.request;
      }
    }
    const supplied = choiceSelection(transcriptionSelection);
    if (supplied && (supplied.engine || supplied.adapterId || supplied.device)) {
      const isQwen3 = String(supplied.engine || '').trim().toLowerCase() === ENGINE_QWEN3_ASR;
      const targetOpts = isQwen3 ? await qwen3AsrTargetOptions() : newWorkTargetOptions();
      const resolved = resolveTranscriptionRequest(
        supplied.language == null && language ? { ...supplied, language } : supplied,
        targetOpts,
      );
      if (!resolved.ok) {
        const error = new Error(resolved.message);
        error.code = resolved.code;
        throw error;
      }
      return resolved.request;
    }
    // No engine/adapter/device named: Parakeet v3 (Decision T1). The language
    // label carries over, and a language Parakeet cannot transcribe is refused.
    return resolveReplacementParakeetRequest(supplied?.language || language);
  }

  async function validateImportSelection(options = {}) {
    const request = await resolveFinalizeTranscriptionRequest({
      audioPath: '', language: options.language, modelSize: options.modelSize,
      transcriptionSelection: options.transcriptionSelection,
    });
    if (request.engine === ENGINE_QWEN3_ASR) {
      if (isStoreDistributionMode()) {
        throw createQwen3AsrStoreDisabledError();
      }
      const status = await getQwen3AsrEngineStatus({
        modelId: request.modelId,
        device: request.device || null,
        includeStorage: false,
        verifyChecksums: false,
      });
      const modelEntry = Array.isArray(status?.models)
        ? status.models.find((entry) => entry && entry.id === request.modelId)
        : null;
      if (!status || status.status !== 'ready' || !modelEntry || modelEntry.status !== 'ready') {
        throw Object.assign(new Error('Qwen3-ASR needs setup in Settings.'), { code: 'IMPORT_SETUP_REQUIRED' });
      }
      return request;
    }
    if (request.engine !== 'parakeet') {
      throw createRetiredWhisperError();
    }
    const status = await getParakeetStatusForImport({
      ...parakeetTargetOptions({ adapterId: request.adapterId }),
      includeStorage: false,
    });
    if (status.status !== 'ready') throw Object.assign(new Error('Parakeet needs setup in Settings.'), { code: 'IMPORT_SETUP_REQUIRED' });
    return request;
  }

  async function finalizeRecordingTranscription({
    audioPath,
    duration = 0,
    language = 'en',
    modelSize = 'small',
    transcriptionErrorNote = '',
    title = '',
    tag = null,
    transcriptionSelection = null,
    skipTranscription = false,
  } = {}) {
    if (typeof addMeetingToHistory !== 'function') {
      throw new Error('finalize-recording-transcription requires addMeetingToHistory');
    }
    // Main knows how the capture was started, so an audio-only recording stays audio only whatever the
    // renderer remembers. The choice is dropped only once the recording is saved, so a failed save can
    // be finalized again without transcribing it.
    const isAudioOnly = skipTranscription === true || isCapturedAudioOnly(audioPath) === true;
    const normalizedTag = (tag === null || tag === undefined || (typeof tag === 'string' && !tag.trim()))
      ? null
      : normalizeTagStrict(tag);

    const request = await resolveFinalizeTranscriptionRequest({
      audioPath,
      language,
      modelSize,
      transcriptionSelection,
    });
    const normalizedModel = requestModelLabel(request);
    const normalizedLanguage = request.language;
    const resolvedAudioPath = assertSafeExistingRecordingAudioPath(audioPath);
    const transcriptPath = resolvedAudioPath.replace(/\.[^/.]+$/, '.md');
    if (!isSafeRecordingsMarkdownPath({ filePath: transcriptPath, recordingsDir: getRecordingsDir() })) {
      throw new Error('Transcript must be a Markdown file in the recordings directory.');
    }

    const placeholderMarkdown = buildTranscriptionPlaceholderMarkdown({
      audioPath: resolvedAudioPath,
      duration,
      status: isAudioOnly ? 'failed' : 'pending',
      errorMessage: transcriptionErrorNote,
      audioOnly: isAudioOnly,
    });
    await fs.promises.writeFile(transcriptPath, placeholderMarkdown, 'utf8');

    let savedMeeting;
    try {
      savedMeeting = await addMeetingToHistory({
        audioPath: resolvedAudioPath,
        transcriptPath,
        duration: Number(duration) || 0,
        language: normalizedLanguage,
        model: normalizedModel,
        title: title || undefined,
        ...(normalizedTag ? { tag: normalizedTag } : {}),
        transcriptionStatus: isAudioOnly ? 'failed' : 'pending',
        transcriptionError: isAudioOnly ? AUDIO_ONLY_TRANSCRIPTION_ERROR : (transcriptionErrorNote || undefined),
        ...(isAudioOnly ? {} : { transcriptionRequest: request }),
      });
    } catch (persistError) {
      return {
        success: false,
        code: persistError?.code === 'ENOSPC' ? 'ENOSPC' : 'PENDING_MEETING_PERSIST_FAILED',
        error: (persistError && persistError.message) || 'Failed to save pending meeting.',
      };
    }

    if (!savedMeeting || !savedMeeting.id || !savedMeeting.audioPath) {
      return {
        success: false,
        code: 'PENDING_MEETING_PERSIST_FAILED',
        error: 'Pending meeting save returned an incomplete meeting record.',
      };
    }

    if (isAudioOnly) {
      if (typeof consumeCapturedAudioOnly === 'function') {
        consumeCapturedAudioOnly(audioPath);
      }
      return {
        success: true,
        enqueued: false,
        audioOnly: true,
        meeting: savedMeeting,
        pendingMeeting: savedMeeting,
      };
    }

    const requestSaved = savedMeeting.transcriptionRequest
      && savedMeeting.transcriptionRequest.attemptId === request.attemptId;
    if (!requestSaved) {
      let staged = false;
      if (typeof stageTranscriptionRequest === 'function') {
        try {
          const stagedMeeting = await stageTranscriptionRequest(savedMeeting.id, request, {
            cancelGeneration: getTranscriptionCancelGuardGeneration(transcriptionQueueState, savedMeeting.id),
            deleteGeneration: getTranscriptionDeleteGuardGeneration(transcriptionQueueState, savedMeeting.id),
          });
          if (stagedMeeting && stagedMeeting.id) {
            savedMeeting = stagedMeeting;
          }
          staged = Boolean(savedMeeting.transcriptionRequest
            && savedMeeting.transcriptionRequest.attemptId === request.attemptId);
        } catch (stageError) {
          staged = false;
        }
      }
      if (!staged) {
        if (typeof excludeIncompleteTranscription === 'function') {
          try {
            const excluded = await excludeIncompleteTranscription(savedMeeting.id);
            if (excluded && excluded.id) {
              savedMeeting = excluded;
            }
          } catch (excludeError) {
            // The pending row could not be blocked. Resume also ignores
            // transcriptionResumeExcluded when that flag is already stored.
          }
        }
        return {
          success: false,
          code: 'PENDING_MEETING_PERSIST_FAILED',
          error: 'Failed to save the transcription request.',
          meeting: savedMeeting,
          pendingMeeting: savedMeeting,
        };
      }
    }

    // PR2: return as soon as pending persist succeeds so Start unlocks.
    // Admission upserts the Activity row synchronously before returning the job promise.
    try {
      const jobPromise = admitMeetingTranscriptionJob({
        meetingId: savedMeeting.id,
        language: normalizedLanguage,
        modelSize: normalizedModel,
        title: savedMeeting.title || '',
        durationSeconds: resolveMeetingDurationSeconds(savedMeeting, duration),
        jobLabel: 'Transcription',
        request,
      });
      void jobPromise.catch((jobError) => {
        if (jobError && (
          jobError.code === 'TRANSCRIPTION_QUIT_SKIPPED'
          || jobError.code === 'TRANSCRIPTION_CANCELLED'
          || jobError.code === 'TRANSCRIPTION_DELETED'
          || jobError.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT'
        )) {
          return;
        }
        console.warn(
          'Background transcription job failed:',
          (jobError && jobError.message) || jobError,
        );
      });
    } catch (admitError) {
      if (admitError && (
        admitError.code === 'TRANSCRIPTION_DELETED'
        || admitError.code === 'TRANSCRIPTION_CANCELLED'
        || admitError.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT'
      )) {
        return {
          success: false,
          code: admitError.code,
          error: admitError.message,
          meeting: savedMeeting,
          pendingMeeting: savedMeeting,
        };
      }
      return { success: false, code: admitError.code || 'TRANSCRIPTION_ADMISSION_FAILED',
        error: admitError.message || 'Transcription could not be queued.',
        meeting: savedMeeting, pendingMeeting: savedMeeting };
    }

    return {
      success: true,
      enqueued: true,
      meeting: savedMeeting,
      pendingMeeting: savedMeeting,
    };
  }

  async function resumePendingTranscriptions(_options = {}) {
    if (isQuitCommitted()) {
      return { success: true, enqueuedCount: 0, meetingIds: [], skipped: [], quitSkipped: true };
    }
    // Locked snapshot contract: always use each meeting's persisted language/model.
    // Renderer must not send Settings overrides (changing dropdowns must not rewrite old jobs).
    const meetings = await listMeetings();
    const pending = (Array.isArray(meetings) ? meetings : []).filter((meeting) => (
      meeting
      && meeting.id
      && String(meeting.transcriptionStatus || '') === 'pending'
    ));

    const enqueued = [];
    const skipped = [];
    for (const meeting of pending) {
      if (isQuitCommitted()) {
        break;
      }
      const meetingId = String(meeting.id);
      if (inFlightJobsByMeetingId.has(meetingId)) {
        continue;
      }
      if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
        || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)) {
        continue;
      }
      if (meeting.transcriptionResumeExcluded === true) {
        skipped.push({
          meetingId,
          code: 'PENDING_MEETING_PERSIST_FAILED',
          error: 'Transcription request was not saved.',
        });
        continue;
      }
      const existing = transcriptionQueueState.jobsByMeetingId.get(meetingId);
      if (existing && (existing.status === QUEUE_JOB_STATUSES.queued
        || existing.status === QUEUE_JOB_STATUSES.active)) {
        continue;
      }

      try {
        const admission = await enqueueMeetingControl(meetingId, async () => {
          if (isQuitCommitted()
            || isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
            || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
            || inFlightJobsByMeetingId.has(meetingId)) {
            return null;
          }
          const current = transcriptionQueueState.jobsByMeetingId.get(meetingId);
          if (current && (current.status === QUEUE_JOB_STATUSES.queued
            || current.status === QUEUE_JOB_STATUSES.active)) {
            return null;
          }

          // Resume uses a persisted Parakeet or Qwen3-ASR request exactly. A pending Whisper
          // request or an older row without one gets a durable Parakeet request
          // (H-1); a language Parakeet cannot transcribe is refused.
          const storedEngine = meeting.transcriptionRequest
            ? String(meeting.transcriptionRequest.engine || '').trim().toLowerCase()
            : '';
          const storedRequest = (storedEngine === 'parakeet' || storedEngine === ENGINE_QWEN3_ASR)
            ? await canonicalStoredRequest(meeting)
            : null;
          let request = storedRequest ? { ...storedRequest } : null;
          let needsStage = !storedRequest;
          if (!request) {
            request = {
              ...resolveReplacementParakeetRequest(
                (meeting.transcriptionRequest && meeting.transcriptionRequest.language) || meeting.language || '',
              ),
            };
          }
          if (!request.attemptId) {
            request.attemptId = crypto.randomUUID();
            needsStage = true;
          }
          request = snapshotTranscriptionRequest(request);
          if (needsStage) {
            await stageTranscriptionRequestForAttempt(meetingId, request);
          }
          if (isQuitCommitted()
            || isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
            || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
            || inFlightJobsByMeetingId.has(meetingId)) {
            return null;
          }
          const jobPromise = admitMeetingTranscriptionJob({
            meetingId,
            language: request.language,
            modelSize: requestModelLabel(request),
            title: meeting.title || '',
            durationSeconds: resolveMeetingDurationSeconds(meeting),
            jobLabel: 'Transcription',
            request,
          });
          return { jobPromise };
        });
        if (!admission) continue;
        const jobPromise = admission.jobPromise;
        enqueued.push(meetingId);
        void jobPromise.catch((jobError) => {
          if (jobError && (
            jobError.code === 'TRANSCRIPTION_QUIT_SKIPPED'
            || jobError.code === 'TRANSCRIPTION_CANCELLED'
            || jobError.code === 'TRANSCRIPTION_DELETED'
            || jobError.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT'
          )) {
            return;
          }
          console.warn(
            'Resumed transcription job failed:',
            (jobError && jobError.message) || jobError,
          );
        });
      } catch (admitError) {
        if (admitError && (
          admitError.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT'
          || admitError.code === 'TRANSCRIPTION_DELETED'
          || admitError.code === 'TRANSCRIPTION_CANCELLED'
        )) {
          continue;
        }
        if (admitError && (
          admitError.code === 'UNSUPPORTED_LANGUAGE'
          || admitError.code === 'UNSUPPORTED_MODEL'
          || admitError.code === 'PARAKEET_SELECTION_UNAVAILABLE'
          || admitError.code === 'PARAKEET_UNSUPPORTED_LANGUAGE'
          || admitError.code === 'QWEN3_ASR_SELECTION_UNAVAILABLE'
          || admitError.code === 'QWEN3_ASR_UNSUPPORTED_LANGUAGE'
          || admitError.code === 'QWEN3_ASR_UNSUPPORTED_TARGET'
          || admitError.code === 'QWEN3_ASR_GPU_UNAVAILABLE'
          || admitError.code === 'WHISPER_RETIRED'
        )) {
          // Persisted values outside even legacy compat: surface the reason
          // instead of silently retrying the row on every startup.
          skipped.push({
            meetingId,
            code: admitError.code,
            error: admitError.message,
          });
          continue;
        }
        if (admitError && admitError.code === 'PENDING_MEETING_PERSIST_FAILED') {
          skipped.push({
            meetingId,
            code: 'PENDING_MEETING_PERSIST_FAILED',
            error: 'Transcription request was not saved.',
          });
          continue;
        }
        console.warn(
          `Skipping resume for meeting ${meetingId}:`,
          (admitError && admitError.message) || admitError,
        );
        continue;
      }
    }

    return {
      success: true,
      enqueuedCount: enqueued.length,
      meetingIds: enqueued,
      skipped,
    };
  }

  function parakeetTargetOptions(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    let storeSystemCuda;
    if (opts.systemCuda !== undefined) {
      storeSystemCuda = opts.systemCuda;
    } else if (process.platform === 'win32' && isStoreDistributionMode() && typeof getCachedCudaStatus === 'function') {
      const cached = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
      storeSystemCuda = cached && cached.systemCuda ? cached.systemCuda : null;
    }
    return {
      userDataDir: app.getPath('userData'),
      platform: process.platform,
      arch: process.arch,
      osRelease: typeof os.release === 'function' ? os.release() : '',
      distributionMode,
      resourcesPath,
      packaged: Boolean(app && app.isPackaged),
      ...(opts.adapterId ? { adapterId: opts.adapterId } : {}),
      ...(opts.device ? { device: opts.device } : {}),
      ...(typeof opts.gpuAvailable === 'boolean' ? { gpuAvailable: opts.gpuAvailable } : {}),
      ...(opts.preferCpu === true ? { preferCpu: true } : {}),
      ...(opts.includeStorage === false ? { includeStorage: false } : {}),
      ...(storeSystemCuda !== undefined ? { systemCuda: storeSystemCuda } : {}),
    };
  }

  function registerIpc(ipcMain) {
    registerEngineSetupIpc(ipcMain, {
      QWEN3_ASR_STORE_DISABLED_REASON, app, path, fs, os, pythonConfig, getBackendModuleArgs,
      enqueueAiComputeAction, enqueueGpuResourceAction, createAbortableComputeAction, hasPendingAiComputeWork,
      getCachedCudaStatus, resolveSummaryCudaStatus, sendToRenderer, assertTrustedRendererSender,
      terminateProcessBestEffort, spawnParakeetPython, isQuitCommitted, setupParakeetImplementation,
      validateParakeetImplementation, runWallClockComputeAction, distributionMode, getSystemCudaStatus,
      setupQwen3AsrImplementation, validateQwen3AsrImplementation, removeQwen3AsrImplementation,
      getParakeetSystemCudaDirs, requiresStoreParakeetCuda, isStoreDistributionMode,
      spawnParakeetWithStoreCache, parakeetSetupControllers, parakeetSetupSnapshots,
      invalidateParakeetProbeCache, recordVerifiedParakeetProbe, resolveParakeetBundledSitePackages,
      createQwen3AsrError, resolveCpuAvx2Support, resolveDefaultQwen3AsrDeviceSync, detectHasCuda13,
      getQwen3AsrEngineStatus, resolveQwen3AsrModelFilePath, runQwen3AsrBootstrapValidate,
      parakeetTargetOptions,
    });

    registerJobIpc(ipcMain, {
      path, fs, os, pythonConfig, spawnTrackedPython, enqueueAiComputeAction, getAiAddonRuntimeOptions,
      sendToRenderer, appendSpawnLogBuffer, appendSpawnJsonStdout, assertTrustedRendererSender,
      getRecordingsDir, assertSafeExistingRecordingAudioPath, assertSafeExistingSegmentsPath,
      assertSafeExistingTranscriptPath, terminateProcessBestEffort, summarizeDiarizationError,
      runWallClockComputeAction, checkAiAddonSetupStatus, throwIfPackagedSpeakrsCliMissing,
      buildManagedDiarizationArgs, buildDiarizationChildEnv, enqueueMeetingControl, transcriptionQueueState,
      inFlightJobsByMeetingId, publishTranscriptionQueueState, getTranscriptionQueueStatePayload,
      bumpJobEpoch, terminateActiveTranscriptionComputeJobs, awaitInFlightJobSettlement,
      admitMeetingTranscriptionJob, lookupMeetingById, updateMeetingTranscriptionStatus,
      requireDiarizationComputeAdmission, transcriptionTargetOptions, qwen3AsrTargetOptions,
      newWorkTargetOptions, resolveReplacementParakeetRequest, snapshotTranscriptionRequest,
      stageTranscriptionRequestForAttempt, choiceSelection, finalizeRecordingTranscription,
      resumePendingTranscriptions,
    });
  }

  return {
    buildManagedModuleShim,
    buildManagedPythonModuleArgs,
    buildManagedDiarizationArgs,
    buildManagedDiarizationGuidedTranscriptionArgs,
    buildDiarizationChildEnv,
    canStartGuidedDiarization,
    resolveGuidedDiarizationStatus,
    cleanupGuidedTranscriptTempFiles,
    cleanupParakeetDecodeTempDirs,
    cleanupQwen3AsrTempDirs: cleanupServiceQwen3AsrTempDirs,
    invalidateParakeetProbeCache,
    admitMeetingTranscriptionJob,
    finalizeRecordingTranscription,
    validateImportSelection,
    resumePendingTranscriptions,
    getNewWorkTargetOptions: newWorkTargetOptions,
    cancelJobForDelete,
    clearMeetingDeleteGuard,
    getBusyTranscriptionJobCount,
    hasActiveDownloadsOrSetup: () => parakeetSetupControllers.size > 0,
    getActiveDownloadsSnapshot,
    getTranscriptionQueueStatePayload,
    publishTranscriptionQueueState,
    syncMeetingTitleToQueue,
    registerIpc,
  };
}

/**
 * Convenience wiring helper: build the transcription service and register IPC.
 */
function registerTranscriptionService(ipcMain, deps) {
  const service = createTranscriptionService(deps);
  service.registerIpc(ipcMain);
  return service;
}

module.exports = {
  cleanupQwen3AsrTempDirs,
  createTranscriptionService,
  registerTranscriptionService,
};
