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
  runWallClockComputeAction: defaultRunWallClockComputeAction,
  getActiveWallClockComputeJobs,
} = require('../main-process-helpers');
const { checkAiAddonSetupStatus: defaultCheckAiAddonSetupStatus } = require('../ai-addon-setup');
const {
  getStatus: getParakeetStatus,
  getComputeStatus: getParakeetComputeStatus,
  resolveDefaultParakeetAdapterId: defaultResolveDefaultParakeetAdapterId,
  setupParakeet,
  validateParakeet,
} = require('./parakeet-setup');
const {
  canStartGuidedDiarization,
} = require('../ai-addon/manifest-store');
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
const { createTinyAsrJob } = require('./transcription/tinyasr-job');
const { getStatus: getTinyAsrStatus, removeTinyAsrModel, setupTinyAsr, verifyTinyAsrForJob } = require('./tinyasr-setup');
const { createLanguageDetector } = require('./language-detector');
const { createRequestResolution } = require('./transcription/request-resolution');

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
 * @param {Function} [deps.addMeetingToHistory]
 * @param {Function} [deps.updateMeetingAiMetadata]
 * @param {Function} [deps.waitForLibraryCommands] - ends when no delete, restore or permanent delete runs
 * @param {Function} [deps.trackLibraryChange] - lets a quit wait a moment for a recording that is being saved
 * @param {Function} [deps.listMeetings]
 * @param {Function} [deps.runBackgroundComputeAction] - see createGpuResourceQueue; without it no start copy is made
 * @param {Function} [deps.stopBackgroundComputeAction]
 * @param {Function} [deps.mayRunInBackground] - false while a recording runs or a summary model is loaded
 * @param {Function} [deps.hasPendingAiComputeWork]
 * @param {Function} [deps.isQuitCommitted]
 * @param {Function} [deps.reportWork] - is told of a transcript or a set-up that ended; see work-notices.js
 * @param {Function} [deps.keepAwake] - gets the promise of a set-up, which downloads outside the queues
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
    runBackgroundComputeAction = null,
    stopBackgroundComputeAction = async () => {},
    mayRunInBackground = () => false,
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
    saveLanguageDoubt = null,
    failTranscriptionAttempt = null,
    spawnParakeetPython = null,
    runParakeetDiarizationProcessForJob = null,
    getParakeetStatusForJob = getParakeetComputeStatus,
    getParakeetStatusForImport = getParakeetStatus,
    getTinyAsrStatusImplementation = getTinyAsrStatus,
    getGuidedDiarizationStatusForJob = null,
    probeParakeetRuntime = null,
    runParakeetProcessForJob = null,
    consumeCapturedTranscriptionRequest = null,
    consumeCapturedAudioOnly = null,
    isCapturedAudioOnly = () => false,
    updateMeetingAiMetadata = null,
    waitForLibraryCommands = async () => {},
    trackLibraryChange = (change) => change,
    listMeetings = async () => [],
    getMeetingMeta = null,
    isWindowVisible = () => true,
    isQuitCommitted = () => false,
    setupParakeetImplementation = setupParakeet,
    validateParakeetImplementation = validateParakeet,
    getActiveWallClockComputeJobs: getActiveWallClockJobs = getActiveWallClockComputeJobs,
    runWallClockComputeAction = defaultRunWallClockComputeAction,
    resolveSpeakrsCliPath = null,
    checkAiAddonSetupStatus = defaultCheckAiAddonSetupStatus,
    resourcesPath = process.resourcesPath,
    distributionMode = null,
    keepAwake = (work) => work,
    reportWork = () => {},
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
    setupTinyAsrImplementation = setupTinyAsr,
    removeTinyAsrImplementation = removeTinyAsrModel,
    verifyTinyAsrImplementation = verifyTinyAsrForJob,
    languageDetectorDownloader = undefined,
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

  /** The folder of the program that ships with the app. In development it is the one that the build makes. */
  const getTinyAsrResourcesPath = () => (app.isPackaged ? resourcesPath : path.join(__dirname, '..', '..', 'build', 'resources'));
  const getTinyAsrEngineStatus = async ({ includeStorage = true } = {}) => getTinyAsrStatusImplementation({
    userDataDir: app.getPath('userData'), resourcesPath: getTinyAsrResourcesPath(), includeStorage, fsModule: fs,
  });

  const languageDetector = createLanguageDetector({
    getUserDataDir: () => app.getPath('userData'), getResourcesPath: getTinyAsrResourcesPath, fsModule: fs, downloader: languageDetectorDownloader,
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
    publishTranscriptionQueueState, publishTranscriptionJobProgress, getBusyTranscriptionJobCount, getTranscriptionQueueStatePayload,
    syncMeetingTitleToQueue, getJobEpoch, bumpJobEpoch, throwIfJobBlocked,
    terminateActiveTranscriptionComputeJobs, awaitInFlightJobSettlement, cancelJobForDelete,
    clearMeetingDeleteGuard, admitMeetingTranscriptionJob, lookupMeetingById,
    updateMeetingTranscriptionStatus, updateMeetingAiMetadataBounded, runMeetingManagerAction,
  } = createQueueJobs({
    pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput, sendToRenderer,
    getRecordingsDir, terminateProcessBestEffort, sanitizeTranscriptionError, updateMeetingAiMetadata,
    waitForLibraryCommands, isQuitCommitted, getActiveWallClockJobs, runWallClockComputeAction, reportWork,
    isWindowVisible,
    runParakeetMeetingJob: (options) => runParakeetMeetingJob(options),
    runQwen3AsrMeetingJob: (options) => runQwen3AsrMeetingJob(options),
    runTinyAsrMeetingJob: (options) => runTinyAsrMeetingJob(options),
    snapshotTranscriptionRequest: (request) => snapshotTranscriptionRequest(request),
    createRetiredWhisperError: () => createRetiredWhisperError(),
    resumePendingTranscriptions: (options) => resumePendingTranscriptions(options),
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

  const {
    createRetiredWhisperError, resolveReplacementParakeetRequest, snapshotTranscriptionRequest,
    requestsHaveSameIdentity, stageTranscriptionRequestForAttempt, choiceSelection, getKeptRequest, validateImportSelection,
    finalizeRecordingTranscription, resumePendingTranscriptions, parakeetTargetOptions,
  } = createRequestResolution({
    app, fs, os, getCachedCudaStatus, getRecordingsDir, assertSafeExistingRecordingAudioPath,
    buildTranscriptionPlaceholderMarkdown, addMeetingToHistory, stageTranscriptionRequest,
    excludeIncompleteTranscription, getParakeetStatusForImport, consumeCapturedTranscriptionRequest,
    consumeCapturedAudioOnly, isCapturedAudioOnly, listMeetings, getMeetingMeta, isQuitCommitted, resourcesPath,
    distributionMode, isStoreDistributionMode, transcriptionQueueState, inFlightJobsByMeetingId,
    enqueueMeetingControl, admitMeetingTranscriptionJob, createQwen3AsrStoreDisabledError,
    transcriptionTargetOptions, getQwen3AsrEngineStatus, newWorkTargetOptions, qwen3AsrTargetOptions,
    lookupMeetingById, publishTranscriptionQueueState, getTinyAsrEngineStatus,
  });

  const { resolveParakeetBundledSitePackages, runParakeetMeetingJob } = createParakeetJob({
    app, path, fs, os, pythonConfig, spawnTrackedPython, getBackendModuleArgs, enqueueAiComputeAction,
    collectPythonProcessOutput, sendToRenderer, getRecordingsDir, assertSafeExistingRecordingAudioPath,
    terminateProcessBestEffort, summarizeDiarizationError, sanitizeTranscriptionError,
    commitTranscriptionAttempt, failTranscriptionAttempt, saveLanguageDoubt, languageDetector, activeEngineTempDirs: activeQwen3AsrTempDirs, spawnParakeetPython,
    runParakeetDiarizationProcessForJob, getParakeetStatusForJob, getGuidedDiarizationStatusForJob,
    probeParakeetRuntime, runParakeetProcessForJob, isQuitCommitted, runWallClockComputeAction, resourcesPath,
    distributionMode, getParakeetSystemCudaDirs, requiresStoreParakeetCuda, spawnParakeetWithStoreCache,
    buildDiarizationChildEnv, buildManagedDiarizationGuidedTranscriptionArgs, getParakeetTempRootInfo,
    activeParakeetTempDirs, resolveJailedParakeetUserDataTempRoot, getParakeetRuntimeDirStamp,
    invalidateParakeetProbeCache, verifiedParakeetProbeCache, buildCudaProbeFingerprint,
    buildParakeetProbeCacheKey, recordVerifiedParakeetProbe, resolveValidatedPreparedAudioPath,
    transcriptionQueueState, inFlightAttemptTokenByMeetingId, publishTranscriptionQueueState, publishTranscriptionJobProgress, getJobEpoch,
    throwIfJobBlocked, lookupMeetingById, runMeetingManagerAction, resolveGuidedDiarizationStatus, persistGuidedDiarizationArtifacts,
    writeAttemptCaptionsSidecar, persistDiarizationFailureArtifacts, cleanupAttemptCaptionsSidecar,
    transcriptionTargetOptions, runBackgroundComputeAction, mayRunInBackground, isWindowVisible,
  });

  const {
    resolveQwen3AsrModelFilePath, runQwen3AsrBootstrapValidate, runQwen3AsrMeetingJob,
  } = createQwen3AsrJob({
    app, path, fs, pythonConfig, spawnTrackedPython, getBackendModuleArgs, enqueueAiComputeAction,
    collectPythonProcessOutput, sendToRenderer, getRecordingsDir, assertSafeExistingRecordingAudioPath,
    terminateProcessBestEffort, sanitizeTranscriptionError, commitTranscriptionAttempt, saveLanguageDoubt, languageDetector,
    failTranscriptionAttempt, isQuitCommitted, runWallClockComputeAction, activeEngineTempDirs: activeQwen3AsrTempDirs,
    verifyQwen3AsrModelFilesImplementation, verifyQwen3AsrRuntimeFilesImplementation,
    runQwen3AsrProcessForJob, isStoreDistributionMode, activeQwen3AsrTempDirs, transcriptionQueueState,
    inFlightAttemptTokenByMeetingId, publishTranscriptionQueueState, publishTranscriptionJobProgress, getJobEpoch, throwIfJobBlocked,
    lookupMeetingById, runMeetingManagerAction, writeAttemptCaptionsSidecar, cleanupAttemptCaptionsSidecar, createQwen3AsrError,
    createQwen3AsrStoreDisabledError, resolveCpuAvx2Support, detectHasCuda13, qwen3AsrTargetOptions,
    requestsHaveSameIdentity, isWindowVisible,
  });

  const { runTinyAsrCheck, runTinyAsrMeetingJob } = createTinyAsrJob({
    app, path, fs, pythonConfig, spawnTrackedPython, getBackendModuleArgs, enqueueAiComputeAction,
    collectPythonProcessOutput, sendToRenderer, getRecordingsDir, assertSafeExistingRecordingAudioPath,
    terminateProcessBestEffort, summarizeDiarizationError, sanitizeTranscriptionError, commitTranscriptionAttempt,
    failTranscriptionAttempt, saveLanguageDoubt, languageDetector, isQuitCommitted, runWallClockComputeAction, verifyTinyAsrImplementation,
    getTinyAsrResourcesPath, activeEngineTempDirs: activeQwen3AsrTempDirs, transcriptionQueueState,
    inFlightAttemptTokenByMeetingId, publishTranscriptionQueueState, publishTranscriptionJobProgress, getJobEpoch, throwIfJobBlocked,
    lookupMeetingById, runMeetingManagerAction, writeAttemptCaptionsSidecar, cleanupAttemptCaptionsSidecar,
    transcriptionTargetOptions, requestsHaveSameIdentity, runParakeetDiarizationProcessForJob,
    getGuidedDiarizationStatusForJob, buildDiarizationChildEnv, buildManagedDiarizationGuidedTranscriptionArgs,
    resolveValidatedPreparedAudioPath, resolveGuidedDiarizationStatus, persistGuidedDiarizationArtifacts,
    persistDiarizationFailureArtifacts, isWindowVisible,
  });

  function registerIpc(ipcMain) {
    registerEngineSetupIpc(ipcMain, {
      QWEN3_ASR_STORE_DISABLED_REASON, app, path, fs, os, pythonConfig, getBackendModuleArgs,
      enqueueAiComputeAction, enqueueGpuResourceAction, hasPendingAiComputeWork, stopBackgroundComputeAction,
      getCachedCudaStatus, resolveSummaryCudaStatus, sendToRenderer, assertTrustedRendererSender,
      terminateProcessBestEffort, spawnParakeetPython, isQuitCommitted, setupParakeetImplementation,
      validateParakeetImplementation, runWallClockComputeAction, distributionMode, getSystemCudaStatus,
      setupQwen3AsrImplementation, validateQwen3AsrImplementation, removeQwen3AsrImplementation,
      getParakeetSystemCudaDirs, requiresStoreParakeetCuda, isStoreDistributionMode,
      spawnParakeetWithStoreCache, parakeetSetupControllers, parakeetSetupSnapshots,
      invalidateParakeetProbeCache, resolveParakeetBundledSitePackages,
      createQwen3AsrError, resolveCpuAvx2Support, resolveDefaultQwen3AsrDeviceSync, detectHasCuda13,
      getQwen3AsrEngineStatus, resolveQwen3AsrModelFilePath, runQwen3AsrBootstrapValidate,
      parakeetTargetOptions, setupTinyAsrImplementation, removeTinyAsrImplementation, verifyTinyAsrImplementation,
      getTinyAsrResourcesPath, getTinyAsrEngineStatus, runTinyAsrCheck, languageDetector, keepAwake, reportWork,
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
      stageTranscriptionRequestForAttempt, choiceSelection, getKeptRequest, finalizeRecordingTranscription, trackLibraryChange,
      resumePendingTranscriptions, listMeetings, isWindowVisible,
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
