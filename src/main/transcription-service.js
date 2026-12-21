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
  buildDiarizationOutputPath,
  isSafeRecordingsJsonPath,
  isSafeRecordingsMarkdownPath,
  parseAiBackendProgressLine,
  redactSensitiveText,
  AI_COMPUTE_TIMEOUT_MS,
  runWallClockComputeAction: defaultRunWallClockComputeAction,
  getActiveWallClockComputeJobs,
  USER_CANCELLED_TRANSCRIPTION_ERROR,
  QUEUE_JOB_STATUSES,
  QUEUE_JOB_PHASES,
  createTranscriptionQueueState,
  upsertQueueJob,
  removeQueueJob,
  setActiveQueueMeeting,
  markTranscriptionJobCancelled,
  isTranscriptionJobCancelled,
  clearTranscriptionJobCancelFlag,
  countBusyTranscriptionJobs,
  buildTranscriptionQueueStatePayload,
  resolveMeetingDurationSeconds,
  markTranscriptionJobDeleted,
  isTranscriptionJobDeleted,
  clearTranscriptionJobDeleteTombstone,
  getTranscriptionCancelGuardGeneration,
  getTranscriptionDeleteGuardGeneration,
  shouldTerminateComputeJobsForMeeting,
} = require('../main-process-helpers');
const { checkAiAddonSetupStatus: defaultCheckAiAddonSetupStatus } = require('../ai-addon-setup');
const crypto = require('crypto');
const {
  getStatus: getParakeetStatus,
  getComputeStatus: getParakeetComputeStatus,
  invalidateStatusCache: invalidateParakeetStatusCache,
  modelDir: parakeetModelDir,
  resolveDefaultParakeetAdapterId: defaultResolveDefaultParakeetAdapterId,
  resolveEffectiveRuntimeDir,
  setupParakeet,
  vadDir: parakeetVadDir,
  validateParakeet,
} = require('./parakeet-setup');
const {
  STORE_RUNTIME_DOWNLOAD_DISABLED,
} = require('./distribution-mode');
const {
  PARAKEET_SUPPORTED_LANGUAGES,
  getAdapterSpec,
} = require('./transcription-engine-catalog');
const {
  buildParakeetBootstrapArgs,
  buildParakeetDeviceProbeArgs,
  buildParakeetProcessError,
  isCpuParakeetAdapter,
  launchParakeetBootstrap,
  parakeetInterpreterCacheRoot,
  parseDeviceProbeStdout,
  resolveBundledSitePackagesDir,
  resolveEmbeddedPythonPth,
  resolveParakeetPythonExecutable,
} = require('./parakeet-runtime');
const {
  resolveParakeetReplacementRequest,
  resolveTranscriptionRequest,
  validateStoredRequest,
} = require('./transcription-engine-resolver');
const {
  getDiarizationModelRef,
} = require('../ai-addon-state');
const {
  canStartGuidedDiarization,
  resolveSpawnDiarizationEngine,
} = require('../ai-addon/manifest-store');
const { normalizeTagStrict } = require('../renderer/tag-helpers');
const {
  runDiarizationOnlyProcess,
} = require('../main-process/transcription-runtime-helpers');
const { AUDIO_ONLY_TRANSCRIPTION_ERROR } = require('../main-process/transcription-placeholder');
const {
  resolveFeatureGpuRuntime,
} = require('../main-process/gpu-runtime-resolver');
const {
  ENGINE_QWEN3_ASR,
  QWEN3_ASR_DEFAULT_MODEL_ID,
  getQwen3AsrModelSpec,
  resolveQwen3AsrRuntimeSpec,
  sanitizeContextTerms,
} = require('./qwen3-asr-catalog');
const {
  INSTALL_RECORD: QWEN3_ASR_INSTALL_RECORD,
  buildQwen3AsrChildEnv,
  detectCpuAvx2SupportAsync,
  getCachedCpuAvx2Support,
  getQwen3AsrModelDir,
  getQwen3AsrRuntimeDir,
  getQwen3AsrRuntimeExecutablePath,
  resolveQwen3AsrDeviceAdmission,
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
  resolveJailedQwen3AsrTempRoot,
  cleanupQwen3AsrTempDirs,
} = require('./transcription/qwen3-asr-temp');
const { createSpawnArgs } = require('./transcription/spawn-args');
const { createTempDirs } = require('./transcription/temp-dirs');
const { createParakeetProbeCache } = require('./transcription/parakeet-probe-cache');
const { createDiarizationArtifacts } = require('./transcription/diarization-artifacts');
const { registerEngineSetupIpc } = require('./transcription/engine-setup-ipc');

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

  // Serialize cancel/delete control ops per meeting so concurrent clears cannot
  // drop a newer reservation while an older status write is still in flight.
  const meetingControlTailById = new Map();

  function enqueueMeetingControl(meetingId, fn) {
    const id = String(meetingId || '').trim();
    const previous = meetingControlTailById.get(id) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    meetingControlTailById.set(id, run.catch(() => {}));
    return run;
  }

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

  const transcriptionQueueState = createTranscriptionQueueState();
  // meetingId → in-flight job promise (admission lock; reject duplicate retry/resume).
  const inFlightJobsByMeetingId = new Map();
  const inFlightAttemptTokenByMeetingId = new Map();
  // Bumped on cancel/delete so mid-preflight awaits observe abortion without a child yet.
  const jobEpochByMeetingId = new Map();

  function publishTranscriptionQueueState() {
    // String literal keeps Phase 0 push-channel source scans honest.
    sendToRenderer(
      'transcription-queue-state',
      buildTranscriptionQueueStatePayload(transcriptionQueueState),
    );
  }

  function getBusyTranscriptionJobCount() {
    return countBusyTranscriptionJobs(transcriptionQueueState);
  }

  function getTranscriptionQueueStatePayload() {
    return buildTranscriptionQueueStatePayload(transcriptionQueueState);
  }

  /**
   * Patch an in-memory Activity job title after History/Activity rename.
   * Metadata remains source of truth; queue title is a cache for Home.
   */
  function syncMeetingTitleToQueue(meetingId, title) {
    const id = String(meetingId || '').trim();
    if (!id || !transcriptionQueueState.jobsByMeetingId.has(id)) {
      return { updated: false };
    }
    upsertQueueJob(transcriptionQueueState, {
      meetingId: id,
      title: String(title || '').trim(),
    });
    publishTranscriptionQueueState();
    return { updated: true };
  }

  function getJobEpoch(meetingId) {
    return jobEpochByMeetingId.get(String(meetingId || '').trim()) || 0;
  }

  function bumpJobEpoch(meetingId) {
    const id = String(meetingId || '').trim();
    const next = getJobEpoch(id) + 1;
    jobEpochByMeetingId.set(id, next);
    return next;
  }

  function throwIfJobBlocked(meetingId, epoch) {
    if (isQuitCommitted()) {
      const quitError = new Error('Transcription was skipped because the app is quitting.');
      quitError.code = 'TRANSCRIPTION_QUIT_SKIPPED';
      throw quitError;
    }
    if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
      const deletedError = new Error('Meeting was deleted before transcription finished.');
      deletedError.code = 'TRANSCRIPTION_DELETED';
      throw deletedError;
    }
    if (
      isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
      || getJobEpoch(meetingId) !== epoch
    ) {
      const cancelError = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
      cancelError.code = 'TRANSCRIPTION_CANCELLED';
      throw cancelError;
    }
  }

  async function terminateActiveTranscriptionComputeJobs(meetingId) {
    const targetMeetingId = String(meetingId || '').trim();
    if (!targetMeetingId) {
      return 0;
    }
    const jobs = getActiveWallClockJobs().filter((job) => {
      if (!job || typeof job.label !== 'string') {
        return false;
      }
      if (String(job.meetingId || '').trim() !== targetMeetingId) {
        return false;
      }
      return /^(Transcription|Speaker-guided transcription|Speaker identification|Transcription retry|Meeting lookup|Meeting status update)(\b|$)/i
        .test(job.label.trim());
    });
    await Promise.all(jobs.map(async (job) => {
      if (typeof job.terminate !== 'function') {
        return;
      }
      try {
        await job.terminate();
      } catch (_error) {
        // Best-effort.
      }
    }));
    return jobs.length;
  }

  async function awaitInFlightJobSettlement(meetingId) {
    const inflight = inFlightJobsByMeetingId.get(String(meetingId || '').trim());
    if (!inflight) {
      return;
    }
    try {
      await inflight;
    } catch (_error) {
      // Settlement only — errors are handled by the job catch path.
    }
  }

  /**
   * Establish a delete tombstone. Active jobs are terminated and awaited;
   * queued jobs retain the guard asynchronously so delete IPC cannot hang
   * behind an unrelated FIFO head (30–120 minute transcription).
   * Tombstone stays until clearMeetingDeleteGuard (generation-owned).
   */
  async function cancelJobForDelete(meetingId) {
    const id = String(meetingId || '').trim();
    if (!id) {
      return { cancelled: false, tombstoned: false, generation: null };
    }

    return enqueueMeetingControl(id, async () => {
      // Unconditional — even with no in-memory job — so concurrent Retry/Resume
      // cannot admit while meeting_manager delete is still running.
      const generation = markTranscriptionJobDeleted(transcriptionQueueState, id);
      bumpJobEpoch(id);

      const job = transcriptionQueueState.jobsByMeetingId.get(id);
      const hasInflight = inFlightJobsByMeetingId.has(id);
      const isActiveTarget = shouldTerminateComputeJobsForMeeting({
        activeMeetingId: transcriptionQueueState.activeMeetingId,
        targetMeetingId: id,
      });

      if (isActiveTarget) {
        await terminateActiveTranscriptionComputeJobs(id);
      }

      if (job) {
        removeQueueJob(transcriptionQueueState, id, { clearCancelFlag: false });
        publishTranscriptionQueueState();
      }

      if (isActiveTarget) {
        // Active: await settlement so artifact writes stop before meeting_manager delete.
        await awaitInFlightJobSettlement(id);
        publishTranscriptionQueueState();
        return {
          cancelled: Boolean(job || hasInflight),
          tombstoned: true,
          generation,
          deferredSettlement: false,
        };
      }

      // Queued / no active slot: return immediately. Guard stays until
      // clearMeetingDeleteGuard after delete (and deferred settlement if needed).
      publishTranscriptionQueueState();
      return {
        cancelled: Boolean(job || hasInflight),
        tombstoned: true,
        generation,
        deferredSettlement: hasInflight,
      };
    });
  }

  function clearMeetingDeleteGuard(meetingId, expectedGeneration = null) {
    const id = String(meetingId || '').trim();
    if (!id) {
      return Promise.resolve({ cleared: false, deferred: false });
    }

    return enqueueMeetingControl(id, async () => {
      const currentGeneration = getTranscriptionDeleteGuardGeneration(
        transcriptionQueueState,
        id,
      );
      if (expectedGeneration != null && currentGeneration !== expectedGeneration) {
        return { cleared: false, deferred: false, stale: true };
      }
      if (currentGeneration == null && !isTranscriptionJobDeleted(transcriptionQueueState, id)) {
        return { cleared: false, deferred: false };
      }

      const generationToClear = expectedGeneration != null
        ? expectedGeneration
        : currentGeneration;

      const finishClear = () => {
        if (generationToClear != null
          && getTranscriptionDeleteGuardGeneration(transcriptionQueueState, id) !== generationToClear) {
          return false;
        }
        const clearedTombstone = clearTranscriptionJobDeleteTombstone(
          transcriptionQueueState,
          id,
          generationToClear,
        );
        const clearedCancel = clearTranscriptionJobCancelFlag(transcriptionQueueState, id);
        if (clearedTombstone || clearedCancel) {
          publishTranscriptionQueueState();
        }
        return clearedTombstone || clearedCancel;
      };

      if (inFlightJobsByMeetingId.has(id)) {
        // Do not block delete IPC on FIFO wait — clear after the closure settles.
        void awaitInFlightJobSettlement(id).then(() => {
          void enqueueMeetingControl(id, async () => {
            finishClear();
          });
        });
        return { cleared: false, deferred: true, generation: generationToClear };
      }

      return { cleared: finishClear(), deferred: false, generation: generationToClear };
    });
  }

  /**
   * Single admission point: reject duplicate jobs and delete tombstones.
   * Queue row mutation happens only after admission checks pass.
   */
  function admitMeetingTranscriptionJob(options = {}) {
    const request = snapshotTranscriptionRequest(options.request);
    if (!request || (request.engine !== 'parakeet' && request.engine !== ENGINE_QWEN3_ASR)) {
      // Whisper was removed in H-3; only Parakeet v3 or Qwen3-ASR requests can be queued.
      throw createRetiredWhisperError();
    }
    const jobOptions = { ...options, request };
    const meetingId = String(jobOptions.meetingId || '').trim();
    if (!meetingId) {
      throw new Error('Transcription job requires meetingId');
    }
    if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
      const error = new Error('Meeting was deleted before transcription finished.');
      error.code = 'TRANSCRIPTION_DELETED';
      throw error;
    }
    if (isTranscriptionJobCancelled(transcriptionQueueState, meetingId)) {
      const error = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
      error.code = 'TRANSCRIPTION_CANCELLED';
      throw error;
    }
    if (inFlightJobsByMeetingId.has(meetingId)) {
      const error = new Error('A transcription job is already in progress for this meeting.');
      error.code = 'TRANSCRIPTION_ALREADY_IN_FLIGHT';
      throw error;
    }

    upsertQueueJob(transcriptionQueueState, {
      meetingId,
      status: QUEUE_JOB_STATUSES.queued,
      phase: QUEUE_JOB_PHASES.queued,
      title: jobOptions.title || '',
      durationSeconds: Number(jobOptions.durationSeconds) || 0,
      percent: null,
    });
    publishTranscriptionQueueState();

    const epoch = getJobEpoch(meetingId);
    const attemptToken = {};
    inFlightAttemptTokenByMeetingId.set(meetingId, attemptToken);
    const runMeetingJob = request.engine === ENGINE_QWEN3_ASR
      ? runQwen3AsrMeetingJob
      : runParakeetMeetingJob;
    const promise = runMeetingJob({ ...jobOptions, meetingId, epoch, attemptToken })
      .finally(() => {
        const isCurrentInFlight = inFlightJobsByMeetingId.get(meetingId) === promise;
        if (isCurrentInFlight) {
          inFlightJobsByMeetingId.delete(meetingId);
          if (inFlightAttemptTokenByMeetingId.get(meetingId) === attemptToken) {
            inFlightAttemptTokenByMeetingId.delete(meetingId);
          }
          // Delete tombstones stay until clearMeetingDeleteGuard after delete settles.
          // Only clear cancel flags for the active attempt so a superseded queued-cancel
          // closure settling after an immediate Retry cannot clear the new Retry's flag.
          if (!isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
            clearTranscriptionJobCancelFlag(transcriptionQueueState, meetingId);
          }
        }
      });
    inFlightJobsByMeetingId.set(meetingId, promise);
    return promise;
  }

  function getMeetingDetails(meetingId, registerProcess = null) {
    const recordingsDir = getRecordingsDir();
    return new Promise((resolve, reject) => {
      let python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
        '--recordings-dir', recordingsDir,
        'get',
        meetingId,
      ]), { cwd: pythonConfig.backendPath });
      if (typeof registerProcess === 'function') {
        python = registerProcess(python);
      }
      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

      python.on('close', (code) => {
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          reject(error);
          return;
        }
        if (code !== 0) {
          reject(new Error(processOutput.getStderr().trim() || 'Meeting not found.'));
          return;
        }
        try {
          resolve(JSON.parse(processOutput.getStdout()));
        } catch (error) {
          reject(new Error(`Failed to parse meeting details: ${error.message}`));
        }
      });
      python.on('error', reject);
    });
  }

  /**
   * Bounded meeting lookup. Every meeting_manager child spawned inside the
   * compute-queue slot must be wall-clocked so a hung child cannot wedge the
   * queue (AGENTS.md compute-queue invariant).
   */
  function lookupMeetingById(meetingId) {
    return runWallClockComputeAction({
      timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
      label: 'Meeting lookup',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: (registerProcess) => getMeetingDetails(meetingId, registerProcess),
    });
  }

  function updateMeetingTranscriptionStatus(meetingId, {
    status,
    language,
    model,
    duration,
    transcriptionDevice,
    transcriptionComputeType,
    transcriptionError,
    clearError = false,
  } = {}, registerProcess = null) {
    const recordingsDir = getRecordingsDir();
    const args = [
      '--recordings-dir', recordingsDir,
      'update-transcription',
      meetingId,
      '--status', status,
    ];
    if (language) {
      args.push('--language', String(language));
    }
    if (model) {
      args.push('--model', String(model));
    }
    if (duration !== undefined && duration !== null) {
      args.push('--duration', String(duration || 0));
    }
    if (transcriptionDevice) {
      args.push('--device', String(transcriptionDevice));
    }
    if (transcriptionComputeType) {
      args.push('--compute-type', String(transcriptionComputeType));
    }
    if (clearError) {
      args.push('--clear-error');
    } else if (transcriptionError) {
      args.push('--error', sanitizeTranscriptionError(transcriptionError));
    }

    return new Promise((resolve, reject) => {
      let python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', args), {
        cwd: pythonConfig.backendPath,
      });
      if (typeof registerProcess === 'function') {
        python = registerProcess(python);
      }
      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });
      python.on('close', (code) => {
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          reject(error);
          return;
        }
        if (code !== 0) {
          reject(new Error(processOutput.getStderr().trim() || 'Failed to update meeting status.'));
          return;
        }
        try {
          resolve(JSON.parse(processOutput.getStdout()));
        } catch (error) {
          reject(new Error(`Failed to parse updated meeting: ${error.message}`));
        }
      });
      python.on('error', reject);
    });
  }

  /**
   * Bounded durable-status write for use inside the compute-queue slot.
   * Same invariant as lookupMeetingById: no unbounded meeting_manager child
   * may run while holding the queue.
   */
  function updateMeetingTranscriptionStatusBounded(meetingId, updates) {
    return runWallClockComputeAction({
      timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
      label: 'Meeting status update',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: (registerProcess) => updateMeetingTranscriptionStatus(meetingId, updates, registerProcess),
    });
  }

  /**
   * Bounded AI-metadata write for use inside the compute-queue slot.
   * Same invariant as lookupMeetingById / updateMeetingTranscriptionStatusBounded.
   */
  function updateMeetingAiMetadataBounded(meetingId, updates) {
    if (typeof updateMeetingAiMetadata !== 'function') {
      return Promise.resolve(null);
    }
    return runWallClockComputeAction({
      timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
      label: 'Meeting AI metadata update',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: (registerProcess) => updateMeetingAiMetadata(meetingId, updates, registerProcess),
    });
  }

  const {
    resolveGuidedDiarizationStatus, requireDiarizationComputeAdmission, persistGuidedDiarizationArtifacts,
    persistDiarizationFailureArtifacts, writeAttemptCaptionsSidecar, cleanupAttemptCaptionsSidecar,
  } = createDiarizationArtifacts({
    path, fs, getCachedCudaStatus, resolveSummaryCudaStatus, getAiAddonRuntimeOptions, sendToRenderer,
    getRecordingsDir, updateMeetingAiMetadata, checkAiAddonSetupStatus, distributionMode,
    isStoreDistributionMode, throwIfPackagedSpeakrsCliMissing, updateMeetingAiMetadataBounded,
  });

  function resolveParakeetBundledSitePackages(adapterId) {
    if (!isCpuParakeetAdapter(adapterId)) {
      return '';
    }
    return resolveBundledSitePackagesDir({
      pythonExe: pythonConfig.pythonExe,
      platform: process.platform,
      fsModule: fs,
      pathModule: path,
    }) || '';
  }

  async function probeParakeetAtRuntime(
    runtimePath,
    expectedDevice,
    registerProcess,
    { adapterId = null, bypassCache = false, runtimeLockId = '' } = {},
  ) {
    const windowsSystemCudaDirs = await getParakeetSystemCudaDirs(expectedDevice);
    if (requiresStoreParakeetCuda(expectedDevice) && windowsSystemCudaDirs.length === 0) {
      invalidateParakeetProbeCache();
      return { device: 'cpu', deviceAvailable: false };
    }
    const cudaFingerprint = await buildCudaProbeFingerprint(expectedDevice, windowsSystemCudaDirs);
    const cacheKey = buildParakeetProbeCacheKey({
      runtimePath,
      expectedDevice,
      adapterId,
      windowsSystemCudaDirs,
      cudaFingerprint,
      runtimeLockId,
    });
    const currentStamp = getParakeetRuntimeDirStamp(runtimePath);
    if (!bypassCache && currentStamp) {
      const cached = verifiedParakeetProbeCache.get(cacheKey);
      if (cached && cached.stamp === currentStamp && cached.deviceAvailable === true && cached.device === expectedDevice) {
        return { device: cached.device, deviceAvailable: true };
      }
    }
    const executable = resolveParakeetPythonExecutable({
      pythonExe: pythonConfig.pythonExe, backendPath: pythonConfig.backendPath,
      runtimeDir: runtimePath,
      cacheRoot: parakeetInterpreterCacheRoot(app.getPath('userData'), path),
    });
    const args = getBackendModuleArgs('transcription.parakeet_bootstrap',
      buildParakeetBootstrapArgs({
        backendPath: pythonConfig.backendPath,
        runtimeDir: runtimePath,
        pthFile: resolveEmbeddedPythonPth(executable, fs),
        bundledSitePackages: resolveParakeetBundledSitePackages(adapterId),
        commandArgs: buildParakeetDeviceProbeArgs(expectedDevice),
      }));
    const stdout = await launchParakeetBootstrap({
      spawnParakeetPython: spawnParakeetPython
        ? (args, options) => spawnParakeetWithStoreCache(args, options, windowsSystemCudaDirs)
        : spawnParakeetPython,
      args,
      runtimeDir: runtimePath,
      cwd: pythonConfig.backendPath,
      registerProcess,
    });
    const parsed = parseDeviceProbeStdout(stdout);
    if (parsed && parsed.deviceAvailable === true && parsed.device === expectedDevice) {
      recordVerifiedParakeetProbe({
        runtimePath,
        expectedDevice,
        adapterId,
        windowsSystemCudaDirs,
        cudaFingerprint,
        runtimeLockId,
      });
    } else {
      verifiedParakeetProbeCache.delete(cacheKey);
    }
    return parsed;
  }

  async function acquireParakeetTempDir(prefix) {
    if (typeof fs?.promises?.mkdtemp !== 'function') {
      return { dir: null, release: async () => {} };
    }
    const info = getParakeetTempRootInfo();
    let rootDir = null;
    if (info.underUserData) {
      const jailed = await resolveJailedParakeetUserDataTempRoot({ create: true });
      if (jailed.status === 'unsafe') {
        throw createParakeetError(
          'Parakeet temporary directory path failed safety checks.',
          'PARAKEET_INVALID_OUTPUT',
        );
      }
      rootDir = jailed.status === 'ok' ? jailed.dir : (typeof os?.tmpdir === 'function' ? os.tmpdir() : null);
    } else if (info.rootDir) {
      rootDir = info.rootDir;
    }
    if (!rootDir) {
      return { dir: null, release: async () => {} };
    }

    let dir = await fs.promises.mkdtemp(path.join(rootDir, prefix));
    let tracked = dir;
    if (typeof fs?.promises?.realpath === 'function') {
      try {
        tracked = await fs.promises.realpath(dir);
      } catch (_error) {
        tracked = dir;
      }
    }
    activeParakeetTempDirs.add(tracked);
    return {
      dir,
      release: async () => {
        if (!dir) return;
        const dirToRemove = dir;
        const trackedDir = tracked;
        dir = null;
        tracked = null;
        try {
          await fs.promises.rm(dirToRemove, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch (_error) {
          // Best-effort; stale dir is also cleaned up on next startup.
        } finally {
          if (trackedDir) activeParakeetTempDirs.delete(trackedDir);
        }
      },
    };
  }

  async function acquireParakeetDecodeTempDir() {
    try {
      return await acquireParakeetTempDir('avanevis-parakeet-decode-');
    } catch (error) {
      if (error && error.code === 'PARAKEET_INVALID_OUTPUT') {
        throw error;
      }
      console.warn('Could not allocate Parakeet decode temp directory; continuing with fallback:', error?.message || error);
      return { dir: null, release: async () => {} };
    }
  }

  async function runParakeetProcess({ audioFile, candidatePath, request, runtimePath, modelPath,
    vadPath, speakerTurnsPath = null, preparedAudioPath = null, registerProcess, beforeSpawn }) {
    const spec = getAdapterSpec(request.adapterId);
    const expectedDevice = spec.device;
    const expectedComputeType = spec.executionPrecision || 'float32';
    const windowsSystemCudaDirs = await getParakeetSystemCudaDirs(expectedDevice);
    if (requiresStoreParakeetCuda(expectedDevice) && windowsSystemCudaDirs.length === 0) {
      throw createParakeetError(
        'NVIDIA CUDA 13 Toolkit and cuDNN 9 are required for Parakeet GPU acceleration in Microsoft Store builds.',
        'PARAKEET_GPU_UNAVAILABLE',
      );
    }
    beforeSpawn();
    const decodeTemp = await acquireParakeetDecodeTempDir();
    const executable = resolveParakeetPythonExecutable({
      pythonExe: pythonConfig.pythonExe, backendPath: pythonConfig.backendPath,
      runtimeDir: runtimePath,
      cacheRoot: parakeetInterpreterCacheRoot(app.getPath('userData'), path),
    });
    const commandArgs = [
      '--run-module', 'transcription.parakeet_transcriber', '--module-args',
      '--file', audioFile, '--output', candidatePath,
      '--model-dir', modelPath, '--adapter-id', request.adapterId,
      '--artifact-revision', request.artifactRevision,
      '--runtime-lock-id', request.runtimeLockId,
      '--model-id', request.modelId,
      '--ffmpeg', pythonConfig.ffmpegPath,
    ];
    if (vadPath) commandArgs.push('--vad-dir', vadPath);
    if (speakerTurnsPath) commandArgs.push('--speaker-turns-json', speakerTurnsPath);
    if (preparedAudioPath) commandArgs.push('--prepared-audio', preparedAudioPath);
    if (decodeTemp.dir) commandArgs.push('--decode-temp-dir', decodeTemp.dir);
    try {
      return await new Promise((resolve, reject) => {
        const child = spawnParakeetWithStoreCache(
          getBackendModuleArgs('transcription.parakeet_bootstrap',
            buildParakeetBootstrapArgs({
              backendPath: pythonConfig.backendPath,
              runtimeDir: runtimePath,
              pthFile: resolveEmbeddedPythonPth(executable, fs),
              bundledSitePackages: resolveParakeetBundledSitePackages(request.adapterId),
              commandArgs,
            })),
          { runtimeDir: runtimePath, cwd: pythonConfig.backendPath },
          windowsSystemCudaDirs,
        );
        if (typeof registerProcess === 'function') registerProcess(child);
        const output = collectPythonProcessOutput(child, { jsonResult: true });
        let settled = false;
        let spawnError = null;
        child.on('error', (error) => { spawnError = error; });
        child.on('close', async (code) => {
          if (settled) return;
          settled = true;
          try {
            output.assertStdoutWithinLimit();
            if (spawnError) throw spawnError;
            if (code !== 0) {
              invalidateParakeetProbeCache();
              throw buildParakeetProcessError(output.getStderr(), sanitizeTranscriptionError);
            }
            const result = JSON.parse(output.getStdout());
            const resultLanguage = String(result && result.language || '').trim().toLowerCase();
            const validLanguage = resultLanguage === 'auto'
              || resultLanguage === 'en'
              || PARAKEET_SUPPORTED_LANGUAGES.includes(resultLanguage);
            const validComputeType = result.computeType === expectedComputeType
              || (expectedComputeType === 'bfloat16' && result.computeType === 'float32');
            if (!result || result.engine !== 'parakeet' || result.device !== expectedDevice
                || !validComputeType || !validLanguage
                || result.modelId !== request.modelId
                || result.boundaryPolicy !== request.boundaryPolicy
                || result.adapterId !== request.adapterId
                || result.artifactRevision !== request.artifactRevision
                || result.runtimeLockId !== request.runtimeLockId
                || result.output_file !== candidatePath
                || !Array.isArray(result.segments) || !Number.isFinite(result.duration)
                || result.duration < 0 || typeof result.text !== 'string') {
              const error = new Error('Parakeet returned invalid or mismatched output.');
              error.code = 'PARAKEET_INVALID_OUTPUT';
              throw error;
            }
            let previousStart = -Infinity;
            for (const segment of result.segments) {
              if (!segment || !Number.isFinite(segment.start) || !Number.isFinite(segment.end)
                  || segment.start < 0 || segment.start < previousStart
                  || segment.end < segment.start
                  || segment.end > result.duration + .08 || typeof segment.text !== 'string') {
                const error = new Error('Parakeet returned invalid timestamps.');
                error.code = 'PARAKEET_INVALID_OUTPUT';
                throw error;
              }
              previousStart = segment.start;
            }
            const postCudaFingerprint = await buildCudaProbeFingerprint(expectedDevice, windowsSystemCudaDirs);
            recordVerifiedParakeetProbe({
              runtimePath,
              expectedDevice,
              adapterId: request.adapterId,
              windowsSystemCudaDirs,
              cudaFingerprint: postCudaFingerprint,
              runtimeLockId: request.runtimeLockId,
            });
            resolve(result);
          } catch (error) {
            reject(error);
          }
        });
      });
    } finally {
      await decodeTemp.release();
    }
  }

  function createParakeetError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  async function admitParakeetForAttempt(
    request,
    registerProcess,
    { signal = null, throwIfInterrupted = null, skipStandaloneProbe = false } = {},
  ) {
    const checkInterrupted = () => {
      if (typeof throwIfInterrupted === 'function') {
        throwIfInterrupted();
      } else if (signal && signal.aborted) {
        throw signal.reason || createParakeetError('Parakeet transcription was cancelled.', 'TRANSCRIPTION_CANCELLED');
      }
    };
    checkInterrupted();
    const spec = getAdapterSpec(request.adapterId);
    const userDataDir = app.getPath('userData');
    const status = await getParakeetStatusForJob({
      ...transcriptionTargetOptions(),
      userDataDir,
      adapterId: request.adapterId,
      distributionMode,
      resourcesPath,
      cancelSignal: signal,
    });
    checkInterrupted();
    const runtimePath = status.runtimeDir || resolveEffectiveRuntimeDir({
      userDataDir,
      adapterId: request.adapterId,
      lockDigest: request.runtimeLockId,
      distributionMode,
      resourcesPath,
    });
    if (status.status !== 'ready' || status.runtimeLockId !== request.runtimeLockId
        || status.artifactRevision !== request.artifactRevision) {
      invalidateParakeetStatusCache();
      throw createParakeetError(
        'The exact saved Parakeet runtime or model is unavailable.',
        status.code || 'PARAKEET_SELECTION_UNAVAILABLE',
      );
    }

    if (
      requiresStoreParakeetCuda(spec.device)
      && (await getParakeetSystemCudaDirs(spec.device)).length === 0
    ) {
      throw createParakeetError(
        'NVIDIA CUDA 13 Toolkit and cuDNN 9 are required for Parakeet GPU acceleration in Microsoft Store builds.',
        'PARAKEET_GPU_UNAVAILABLE',
      );
    }

    checkInterrupted();
    if (probeParakeetRuntime || !skipStandaloneProbe) {
      const probe = await (probeParakeetRuntime
        ? probeParakeetRuntime(runtimePath, { expectedDevice: spec.device, adapterId: request.adapterId, registerProcess })
        : probeParakeetAtRuntime(runtimePath, spec.device, registerProcess, {
          adapterId: request.adapterId,
          runtimeLockId: request.runtimeLockId,
        }));
      checkInterrupted();
      if (!probe || probe.deviceAvailable !== true || probe.device !== spec.device) {
        throw createParakeetError(
          spec.device === 'cpu'
            ? 'The Parakeet CPU runtime is unavailable for this attempt.'
            : 'The Parakeet GPU is unavailable for this attempt.',
          spec.device === 'cpu' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_GPU_UNAVAILABLE',
        );
      }
    }

    return {
      spec,
      status,
      runtimePath,
      modelPath: parakeetModelDir(userDataDir, request.artifactRevision, spec.executionPrecision),
      vadPath: spec.lock.vad ? parakeetVadDir(userDataDir, spec.lock.vad.revision) : null,
    };
  }

  function runParakeetDiarizationOnlyProcess({ audioFile, diarizationStatus, preparedAudioDir = null, registerProcess }) {
    const args = buildManagedDiarizationGuidedTranscriptionArgs({
      audioPath: audioFile,
      modelRef: diarizationStatus.modelRef,
      requiredDevice: diarizationStatus.requiredDevice,
      engine: diarizationStatus.engine,
      preparedAudioDir,
    });
    return runDiarizationOnlyProcess({
      spawnProcess: spawnTrackedPython,
      args,
      cwd: pythonConfig.backendPath,
      env: buildDiarizationChildEnv({
        engine: diarizationStatus.engine,
        requiredDevice: diarizationStatus.requiredDevice,
      }),
      registerProcess,
      summarizeError: summarizeDiarizationError,
      onProgressLine: (line) => {
        const progressEvent = parseAiBackendProgressLine(line, 'diarization');
        if (progressEvent) sendToRenderer('diarization-progress', progressEvent);
        else if (line.trim()) sendToRenderer('transcription-progress', `${redactSensitiveText(line)}\n`);
      },
    });
  }

  async function runParakeetMeetingJob({
    meetingId,
    request,
    epoch = getJobEpoch(meetingId),
    attemptToken = null,
  }) {
    const jobRequest = Object.freeze({ ...request });
    let candidatePath = null;
    let captionsCandidatePath = null;
    let completed = false;
    let guidedDiarizationStatus = null;
    let guidedDiarizationResult = null;
    let guidanceError = null;
    let updatedMeeting = null;
    try {
      const result = await enqueueAiComputeAction(async () => {
        throwIfJobBlocked(meetingId, epoch);
        setActiveQueueMeeting(transcriptionQueueState, meetingId);
        upsertQueueJob(transcriptionQueueState, {
          meetingId, status: QUEUE_JOB_STATUSES.active, phase: QUEUE_JOB_PHASES.waiting_resource,
        });
        publishTranscriptionQueueState();
        const meeting = await lookupMeetingById(meetingId);
        throwIfJobBlocked(meetingId, epoch);
        const stored = validateStoredRequest(meeting?.transcriptionRequest, transcriptionTargetOptions());
        const exactRequest = stored.ok
          && Object.keys(jobRequest).every((key) => stored.request[key] === jobRequest[key])
          && Object.keys(stored.request).every((key) => jobRequest[key] === stored.request[key]);
        if (!exactRequest) throw createParakeetError('Saved Parakeet selection is unavailable.', 'PARAKEET_SELECTION_UNAVAILABLE');
        const audioFile = assertSafeExistingRecordingAudioPath(meeting.audioPath);
        const parsed = path.parse(audioFile);
        candidatePath = path.join(parsed.dir, `${parsed.name}.transcript-${jobRequest.attemptId}.md`);
        if (!isSafeRecordingsMarkdownPath({ filePath: candidatePath, recordingsDir: getRecordingsDir() })) {
          throw createParakeetError('Invalid candidate transcript path.', 'PARAKEET_INVALID_OUTPUT');
        }

        try {
          guidedDiarizationStatus = await runWallClockComputeAction({
            timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
            label: 'Speaker Identification admission', meetingId,
            terminateProcess: terminateProcessBestEffort,
            action: (registerProcess) => (getGuidedDiarizationStatusForJob
              ? getGuidedDiarizationStatusForJob({ registerProcess })
              : resolveGuidedDiarizationStatus({ registerProcess })),
          });
          throwIfJobBlocked(meetingId, epoch);
          if (guidedDiarizationStatus && guidedDiarizationStatus.error) {
            guidanceError = new Error(guidedDiarizationStatus.error);
          }
        } catch (error) {
          throwIfJobBlocked(meetingId, epoch);
          guidanceError = error;
        }

        const canRunGuided = Boolean(guidedDiarizationStatus && !guidedDiarizationStatus.error);
        if (canRunGuided) {
          upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.identifying_speakers });
        } else {
          upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.transcribing });
        }
        publishTranscriptionQueueState();

        const childResult = await runWallClockComputeAction({
          timeoutMs: canRunGuided
            ? AI_COMPUTE_TIMEOUT_MS.guidedParakeetTranscription
            : AI_COMPUTE_TIMEOUT_MS.parakeetTranscription,
          label: canRunGuided ? 'Speaker-guided transcription' : 'Transcription',
          meetingId,
          terminateProcess: terminateProcessBestEffort,
          action: async (registerProcess, { signal } = {}) => {
            const throwIfInterrupted = () => {
              throwIfJobBlocked(meetingId, epoch);
              if (signal && signal.aborted) {
                throw signal.reason || new Error('Parakeet transcription deadline expired.');
              }
            };

            const runAttempt = async (speakerTurns = null, { preparedAudioPath = null, skipStandaloneProbe = false } = {}) => {
              throwIfInterrupted();
              let admitted;
              try {
                admitted = await admitParakeetForAttempt(jobRequest, registerProcess, {
                  signal,
                  throwIfInterrupted,
                  skipStandaloneProbe,
                });
              } catch (error) {
                error.parakeetStage = 'admission';
                throw error;
              }
              throwIfInterrupted();

              let turnsTemp = null;
              let speakerTurnsPath = null;
              try {
                if (speakerTurns) {
                  turnsTemp = await acquireParakeetTempDir('avanevis-parakeet-turns-');
                  if (!turnsTemp.dir) {
                    throw createParakeetError('Could not create speaker-guided turns directory.', 'PARAKEET_GUIDED_TEMP_FAILED');
                  }
                  speakerTurnsPath = path.join(turnsTemp.dir, 'speaker-turns.json');
                  await fs.promises.writeFile(speakerTurnsPath, `${JSON.stringify(speakerTurns)}\n`, 'utf8');
                }
                throwIfInterrupted();
                try {
                  const runProcess = runParakeetProcessForJob || runParakeetProcess;
                  const child = await runProcess({
                    audioFile,
                    candidatePath,
                    request: jobRequest,
                    runtimePath: admitted.runtimePath,
                    modelPath: admitted.modelPath,
                    vadPath: admitted.vadPath,
                    speakerTurnsPath,
                    ...(preparedAudioPath ? { preparedAudioPath } : {}),
                    registerProcess,
                    beforeSpawn: throwIfInterrupted,
                  });
                  const markdown = await fs.promises.readFile(candidatePath, 'utf8');
                  if (!markdown.trim() || !markdown.includes('## Transcript')) {
                    throw createParakeetError('Parakeet candidate transcript is invalid.', 'PARAKEET_INVALID_OUTPUT');
                  }
                  throwIfInterrupted();
                  return { ...child, transcriptContent: markdown };
                } catch (error) {
                  error.parakeetStage = error.parakeetStage || 'child';
                  throw error;
                }
              } finally {
                if (turnsTemp) {
                  await turnsTemp.release();
                }
              }
            };

            const canSkipDirectProbe = !runParakeetProcessForJob;
            if (!canRunGuided) return runAttempt(null, { skipStandaloneProbe: canSkipDirectProbe });

            // Reject invalid Parakeet content before starting even the speaker pass.
            // runAttempt re-admits afterward in case files changed during that pass.
            try {
              await admitParakeetForAttempt(jobRequest, registerProcess, {
                signal,
                throwIfInterrupted,
              });
            } catch (error) {
              error.parakeetStage = 'admission';
              throw error;
            }

            let guidedAudioTemp = null;
            let guidedAudioDir = null;
            let preparedAudioPath = null;
            try {
              if (!runParakeetDiarizationProcessForJob && typeof fs?.promises?.mkdtemp === 'function') {
                try {
                  guidedAudioTemp = await acquireParakeetTempDir('avanevis-parakeet-guided-audio-');
                  guidedAudioDir = guidedAudioTemp.dir;
                } catch (tempError) {
                  if (tempError && tempError.code === 'PARAKEET_INVALID_OUTPUT') {
                    throw tempError;
                  }
                  console.warn('Could not allocate guided audio cache directory; continuing without shared decode cache:', tempError?.message || tempError);
                  guidedAudioTemp = null;
                  guidedAudioDir = null;
                }
              }
              try {
                throwIfInterrupted();
                const diarization = await (runParakeetDiarizationProcessForJob
                  ? runParakeetDiarizationProcessForJob({
                    audioFile, diarizationStatus: guidedDiarizationStatus, registerProcess,
                  })
                  : runParakeetDiarizationOnlyProcess({
                    audioFile,
                    diarizationStatus: guidedDiarizationStatus,
                    preparedAudioDir: guidedAudioDir,
                    registerProcess,
                  }));
                throwIfInterrupted();
                preparedAudioPath = resolveValidatedPreparedAudioPath(
                  diarization && diarization.preparedAudioPath,
                  guidedAudioDir,
                );
                if (!diarization || diarization.hasUsableWindows !== true
                    || !Array.isArray(diarization.speakerSegments)) {
                  throw createParakeetError(
                    'Speaker Identification produced no usable transcription windows.',
                    'PARAKEET_GUIDED_NO_WINDOWS',
                  );
                }

                try {
                  const guidedResult = await runAttempt(diarization, {
                    preparedAudioPath,
                    skipStandaloneProbe: canSkipDirectProbe,
                  });
                  guidedDiarizationResult = guidedResult.diarization || null;
                  return guidedResult;
                } catch (error) {
                  if (signal?.aborted || error.parakeetStage === 'admission') throw error;
                  throwIfJobBlocked(meetingId, epoch);
                  guidanceError = error;
                }
              } catch (error) {
                if (signal?.aborted || error.parakeetStage === 'admission') throw error;
                throwIfJobBlocked(meetingId, epoch);
                guidanceError = error;
              }

              const safeReason = summarizeDiarizationError(guidanceError && guidanceError.message)
                || sanitizeTranscriptionError(guidanceError && guidanceError.message)
                || 'Speaker-guided transcription failed.';
              sendToRenderer(
                'transcription-progress',
                `Speaker-guided transcription failed; retrying with Parakeet on the full recording. ${safeReason}\n`,
              );
              upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.transcribing, percent: null });
              publishTranscriptionQueueState();
              return await runAttempt(null, {
                preparedAudioPath,
                skipStandaloneProbe: canSkipDirectProbe,
              });
            } finally {
              if (guidedAudioTemp) {
                await guidedAudioTemp.release();
              }
            }
          },
        });

        throwIfJobBlocked(meetingId, epoch);
        upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.persisting });
        publishTranscriptionQueueState();
        captionsCandidatePath = await writeAttemptCaptionsSidecar({
          audioFile,
          attemptId: jobRequest.attemptId,
          transcriptMarkdown: childResult.transcriptContent,
          transcriptPath: candidatePath,
          transcriptionResult: childResult,
        });
        const committed = await runWallClockComputeAction({
          timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
          label: 'Meeting status update', meetingId,
          terminateProcess: terminateProcessBestEffort,
          action: (registerProcess) => commitTranscriptionAttempt(meetingId, {
            attemptId: jobRequest.attemptId, candidatePath,
            ...(captionsCandidatePath ? { captionsCandidatePath } : {}),
            result: {
              ...jobRequest,
              language: childResult.detectedLanguage
                || (jobRequest.language && jobRequest.language !== 'auto' ? jobRequest.language : childResult.language)
                || 'auto',
              ...(childResult.detectedLanguage ? { detectedLanguage: childResult.detectedLanguage } : {}),
              ...(childResult.languageSource ? { languageSource: childResult.languageSource } : {}),
              device: childResult.device === 'metal' ? 'mps' : childResult.device,
              computeType: childResult.computeType,
            },
            cancelGeneration: getTranscriptionCancelGuardGeneration(transcriptionQueueState, meetingId),
            deleteGeneration: getTranscriptionDeleteGuardGeneration(transcriptionQueueState, meetingId),
          }, registerProcess),
        });
        completed = true;
        captionsCandidatePath = null;

        let diarizationError = null;
        if (guidedDiarizationResult) {
          try {
            throwIfJobBlocked(meetingId, epoch);
            const persisted = await persistGuidedDiarizationArtifacts(
              committed,
              guidedDiarizationStatus,
              guidedDiarizationResult,
            );
            updatedMeeting = persisted && persisted.meeting || committed;
          } catch (error) {
            if (error?.code === 'TRANSCRIPTION_DELETED') throw error;
            diarizationError = summarizeDiarizationError(error.message)
              || sanitizeTranscriptionError(error.message);
          }
        } else if (guidanceError) {
          diarizationError = summarizeDiarizationError(guidanceError.message)
            || sanitizeTranscriptionError(guidanceError.message);
          try {
            throwIfJobBlocked(meetingId, epoch);
            updatedMeeting = await persistDiarizationFailureArtifacts(
              meetingId,
              guidedDiarizationStatus,
              diarizationError,
            ) || committed;
          } catch (error) {
            if (error?.code === 'TRANSCRIPTION_DELETED') throw error;
            diarizationError = summarizeDiarizationError(error.message)
              || sanitizeTranscriptionError(error.message);
          }
        }
        // Sidecar persistence can outlive cancellation or deletion even though
        // the transcript commit succeeded. Recheck before publishing Ready.
        throwIfJobBlocked(meetingId, epoch);
        return {
          ...childResult,
          output_file: candidatePath,
          meeting: updatedMeeting || committed,
          diarization: guidedDiarizationResult,
          diarizationStatus: guidedDiarizationStatus,
          diarizationError,
        };
      });
      setActiveQueueMeeting(transcriptionQueueState, null);
      upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.ready,
        phase: QUEUE_JOB_PHASES.completed, speakerCount: result.meeting?.ai?.diarization?.speakerCount || 0 });
      publishTranscriptionQueueState();
      return result;
    } catch (error) {
      await cleanupAttemptCaptionsSidecar(captionsCandidatePath);
      if (!completed && candidatePath) {
        await fs.promises.rm(candidatePath, { force: true }).catch(() => {});
      }
      const deleted = error?.code === 'TRANSCRIPTION_DELETED'
        || isTranscriptionJobDeleted(transcriptionQueueState, meetingId);
      const currentAttemptToken = inFlightAttemptTokenByMeetingId.get(meetingId);
      const superseded = Boolean(attemptToken && currentAttemptToken && currentAttemptToken !== attemptToken);
      if (transcriptionQueueState.activeMeetingId === meetingId && !superseded) {
        setActiveQueueMeeting(transcriptionQueueState, null);
      }
      // A user cancel terminates the child through the shared wall-clock job, whose
      // rejection text is quit-oriented; record it as a cancel, like the Whisper job.
      const userCancelled = !completed && !isQuitCommitted()
        && !deleted
        && (error?.code === 'TRANSCRIPTION_CANCELLED'
          || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
          || getJobEpoch(meetingId) !== epoch);
      if (!completed && !isQuitCommitted() && !deleted
          && error?.code !== 'TRANSCRIPTION_QUIT_SKIPPED' && typeof failTranscriptionAttempt === 'function') {
        try { await failTranscriptionAttempt(meetingId, jobRequest.attemptId,
          userCancelled ? USER_CANCELLED_TRANSCRIPTION_ERROR
            : sanitizeTranscriptionError(error.code === 'PARAKEET_OUT_OF_MEMORY'
              ? error.message : error.code || error.message)); } catch (_) { /* Stale/deleted attempt. */ }
      }
      if (userCancelled) {
        if (!superseded) {
          clearTranscriptionJobCancelFlag(transcriptionQueueState, meetingId);
          upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.failed,
            phase: QUEUE_JOB_PHASES.cancelled });
          publishTranscriptionQueueState();
        }
        const cancelError = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
        cancelError.code = 'TRANSCRIPTION_CANCELLED';
        throw cancelError;
      }
      if (!superseded) {
        if (deleted) {
          removeQueueJob(transcriptionQueueState, meetingId, { clearCancelFlag: false });
        } else if (completed) {
          if (!isQuitCommitted()) {
            upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.ready,
              phase: QUEUE_JOB_PHASES.completed, speakerCount: updatedMeeting?.ai?.diarization?.speakerCount || 0 });
          } else {
            removeQueueJob(transcriptionQueueState, meetingId);
          }
        } else if (!isQuitCommitted()) {
          upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.failed,
            phase: QUEUE_JOB_PHASES.failed });
        } else {
          removeQueueJob(transcriptionQueueState, meetingId);
        }
        publishTranscriptionQueueState();
      }
      throw error;
    }
  }

  function createQwen3AsrError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function createQwen3AsrStoreDisabledError() {
    return createQwen3AsrError(QWEN3_ASR_STORE_DISABLED_REASON, STORE_RUNTIME_DOWNLOAD_DISABLED);
  }

  let lastDetectedCpuAvx2 = null;
  let lastDetectedHasCuda13 = null;

  async function resolveCpuAvx2Support() {
    let supported = false;
    try {
      if (typeof detectCpuAvx2SupportImplementation === 'function') {
        supported = Boolean(await Promise.resolve(detectCpuAvx2SupportImplementation({
          platform: process.platform,
          arch: process.arch,
        })));
      } else {
        supported = Boolean(await detectCpuAvx2SupportAsync({
          platform: process.platform,
          arch: process.arch,
        }));
      }
    } catch (_error) {
      supported = false;
    }
    lastDetectedCpuAvx2 = supported;
    return supported;
  }

  function hasInstalledQwen3AsrRuntimeSync(userDataDir, device, cpuSupportsAvx2 = false) {
    if (!userDataDir || typeof fs?.existsSync !== 'function') {
      return false;
    }
    try {
      const spec = resolveQwen3AsrRuntimeSpec({
        platform: process.platform,
        arch: process.arch,
        device,
        cpuSupportsAvx2,
      });
      if (!spec || !spec.ok || !spec.runtimeId) {
        return false;
      }
      const runtimeDir = getQwen3AsrRuntimeDir(userDataDir, spec.runtimeId);
      return fs.existsSync(path.join(runtimeDir, QWEN3_ASR_INSTALL_RECORD));
    } catch (_error) {
      return false;
    }
  }

  function detectCachedHasCuda13Sync() {
    if (typeof lastDetectedHasCuda13 === 'boolean') {
      return lastDetectedHasCuda13;
    }
    if (process.platform === 'darwin') {
      return false;
    }
    if (process.platform === 'linux' && typeof getCachedSummaryCudaStatus === 'function') {
      try {
        const linuxGpuStatus = getCachedSummaryCudaStatus({ allowStale: true }) || getCachedSummaryCudaStatus();
        if (linuxGpuStatus) {
          const resolved = resolveFeatureGpuRuntime({
            platform: 'linux',
            arch: process.arch,
            distributionMode,
            feature: 'summaries',
            linuxGpuStatus,
            existingManaged: false,
          });
          if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
            return true;
          }
        }
      } catch (_error) {
        // Ignore cache probe errors.
      }
    }
    if (typeof getCachedCudaStatus === 'function') {
      try {
        const cached = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
        if (cached && typeof cached === 'object') {
          if (cached.available === true && Number(cached.cudaMajor) >= 13) {
            return true;
          }
          if (cached.systemCuda) {
            const resolved = resolveFeatureGpuRuntime({
              platform: process.platform,
              arch: process.arch,
              distributionMode,
              feature: 'summaries',
              systemCuda: cached.systemCuda,
              existingManaged: false,
            });
            if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
              return true;
            }
          }
          if (cached.summaryCudaStatus) {
            const resolved = resolveFeatureGpuRuntime({
              platform: process.platform,
              arch: process.arch,
              distributionMode,
              feature: 'summaries',
              linuxGpuStatus: cached.summaryCudaStatus,
              existingManaged: false,
            });
            if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
              return true;
            }
          }
        }
      } catch (_error) {
        // Ignore cache probe errors.
      }
    }
    return null;
  }

  function resolveDefaultQwen3AsrDeviceSync({ hasCuda13 = null, cpuSupportsAvx2 = false } = {}) {
    if (process.platform === 'darwin' && process.arch === 'arm64') {
      return 'metal';
    }
    let userDataDir = null;
    try {
      userDataDir = typeof app?.getPath === 'function' ? app.getPath('userData') : null;
    } catch (_error) {
      userDataDir = null;
    }
    const cudaInstalled = hasInstalledQwen3AsrRuntimeSync(userDataDir, 'cuda', cpuSupportsAvx2);
    const cpuInstalled = hasInstalledQwen3AsrRuntimeSync(userDataDir, 'cpu', cpuSupportsAvx2)
      || hasInstalledQwen3AsrRuntimeSync(userDataDir, 'cpu', !cpuSupportsAvx2);
    const cudaAvailable = typeof hasCuda13 === 'boolean' ? hasCuda13 : detectCachedHasCuda13Sync();
    if (cudaAvailable === true) {
      return (cudaInstalled || !cpuInstalled) ? 'cuda' : 'cpu';
    }
    if (cudaAvailable === false) {
      return 'cpu';
    }
    return (cudaInstalled && !cpuInstalled) ? 'cuda' : 'cpu';
  }

  async function detectHasCuda13({ allowLiveProbe = false, cancelSignal = null } = {}) {
    const record = (value) => {
      const normalized = Boolean(value);
      lastDetectedHasCuda13 = normalized;
      return normalized;
    };
    if (typeof detectQwen3AsrCuda13 === 'function') {
      try {
        return record(await detectQwen3AsrCuda13({ allowLiveProbe, cancelSignal }));
      } catch (_error) {
        return record(false);
      }
    }
    if (process.platform === 'darwin') {
      return record(false);
    }
    if (process.platform === 'win32') {
      let systemCuda = null;
      let cached = null;
      if (typeof getCachedCudaStatus === 'function') {
        try {
          cached = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
          if (cached && cached.systemCuda) {
            systemCuda = cached.systemCuda;
          }
        } catch (_error) {
          cached = null;
        }
      }
      if (!systemCuda && typeof getSystemCudaStatus === 'function') {
        try {
          // Direct startup caches the system probe separately from check-cuda.
          systemCuda = await getSystemCudaStatus({ cachedOnly: !allowLiveProbe });
        } catch (_error) {
          systemCuda = null;
        }
      }
      if (systemCuda) {
        const resolved = resolveFeatureGpuRuntime({
          platform: 'win32',
          arch: process.arch,
          distributionMode,
          feature: 'summaries',
          systemCuda,
          existingManaged: false,
        });
        if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
          return record(true);
        }
      }
      return record(cached && cached.available === true && Number(cached.cudaMajor) >= 13);
    }
    if (process.platform === 'linux') {
      let linuxGpuStatus = null;
      if (allowLiveProbe && typeof resolveSummaryCudaStatus === 'function') {
        try {
          linuxGpuStatus = await resolveSummaryCudaStatus({ cancelSignal });
        } catch (_error) {
          linuxGpuStatus = null;
        }
      }
      let cached = null;
      if (!linuxGpuStatus && typeof getCachedSummaryCudaStatus === 'function') {
        try {
          linuxGpuStatus = getCachedSummaryCudaStatus({ allowStale: true }) || getCachedSummaryCudaStatus();
        } catch (_error) {
          linuxGpuStatus = null;
        }
      }
      if (!linuxGpuStatus && typeof getCachedCudaStatus === 'function') {
        try {
          cached = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
          if (cached && cached.summaryCudaStatus) {
            linuxGpuStatus = cached.summaryCudaStatus;
          }
        } catch (_error) {
          cached = null;
        }
      }
      if (linuxGpuStatus) {
        const resolved = resolveFeatureGpuRuntime({
          platform: 'linux',
          arch: process.arch,
          distributionMode,
          feature: 'summaries',
          linuxGpuStatus,
          existingManaged: false,
        });
        if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
          return record(true);
        }
      }
      return record(cached && cached.available === true && Number(cached.cudaMajor) >= 13);
    }
    return record(false);
  }

  function normalizeQwen3AsrModelsArray(rawModels, { storeDisabled = false } = {}) {
    const list = Array.isArray(rawModels)
      ? rawModels
      : (rawModels && typeof rawModels === 'object' ? Object.values(rawModels) : []);
    return list
      .filter((entry) => entry && typeof entry === 'object' && entry.id)
      .map((entry) => {
        const spec = getQwen3AsrModelSpec(entry.id);
        const modelStatus = storeDisabled ? 'unsupported' : (entry.status || 'not-installed');
        const ready = !storeDisabled && (entry.ready === true || modelStatus === 'ready');
        const needsRepair = !storeDisabled && (entry.needsRepair === true || modelStatus === 'repair-required');
        const fitRaw = entry.fit && typeof entry.fit === 'object' ? entry.fit : null;
        const fit = fitRaw
          ? {
            status: fitRaw.status || 'fits',
            recommendedModelId: fitRaw.recommendedModelId || QWEN3_ASR_DEFAULT_MODEL_ID,
            hardBlocked: Boolean(fitRaw.hardBlocked),
            reason: fitRaw.reason == null ? null : String(fitRaw.reason),
          }
          : {
            status: 'fits',
            recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
            hardBlocked: false,
            reason: null,
          };
        return {
          ...entry,
          id: entry.id,
          variant: entry.variant || (spec ? spec.variant : null),
          displayName: entry.displayName || (spec ? spec.displayName : entry.id),
          installed: Boolean(entry.installed),
          ready,
          needsRepair,
          status: modelStatus,
          downloadBytes: Number(entry.downloadBytes) || 0,
          modelBytes: Number(entry.modelBytes ?? entry.modelDownloadBytes) || 0,
          requiredFreeBytes: Number(entry.requiredFreeBytes) || 0,
          fit,
        };
      });
  }

  function formatQwen3AsrStatus(rawStatus, opts = {}) {
    const raw = rawStatus && typeof rawStatus === 'object' ? rawStatus : {};
    const storeDisabled = isStoreDistributionMode();
    const modelsArray = normalizeQwen3AsrModelsArray(raw.models, { storeDisabled });
    const installedModels = storeDisabled
      ? []
      : (Array.isArray(raw.installedModels)
        ? raw.installedModels
        : modelsArray.filter((entry) => entry.ready).map((entry) => entry.id));
    const runtime = raw.runtime && typeof raw.runtime === 'object' ? raw.runtime : null;
    const requestedModelId = opts && typeof opts.modelId === 'string' && opts.modelId.trim()
      ? opts.modelId.trim()
      : null;
    const recommendedModelId = raw.recommendedModelId || QWEN3_ASR_DEFAULT_MODEL_ID;
    let activeModelId = null;
    if (!storeDisabled) {
      if (requestedModelId && installedModels.includes(requestedModelId)) {
        activeModelId = requestedModelId;
      } else if (installedModels.includes(recommendedModelId)) {
        activeModelId = recommendedModelId;
      } else if (installedModels.length > 0) {
        activeModelId = installedModels[0];
      }
    }
    const status = storeDisabled ? 'unsupported' : (raw.status || 'not-installed');
    const ready = !storeDisabled && status === 'ready';
    const installed = ready || status === 'repair-required' || installedModels.length > 0
      || modelsArray.some((entry) => Boolean(entry && entry.installed))
      || Boolean(runtime && runtime.installed);
    return {
      ...raw,
      ok: raw.ok !== false,
      engine: ENGINE_QWEN3_ASR,
      status,
      installed,
      ready,
      supported: !storeDisabled && Boolean(raw.supported),
      ...(storeDisabled
        ? {
          code: STORE_RUNTIME_DOWNLOAD_DISABLED,
          reason: QWEN3_ASR_STORE_DISABLED_REASON,
          message: QWEN3_ASR_STORE_DISABLED_REASON,
        }
        : {}),
      recommendedModelId,
      activeModelId,
      device: runtime ? (runtime.device || null) : (raw.device || null),
      cpuSupportsAvx2: Boolean(raw.cpuSupportsAvx2),
      hasCuda13: Boolean(raw.hasCuda13),
      runtimeInstalled: runtime ? Boolean(runtime.installed) : Boolean(raw.runtimeInstalled),
      runtimeId: runtime ? (runtime.id || null) : (raw.runtimeId || null),
      runtimeDownloadBytes: runtime ? (Number(runtime.downloadBytes) || 0) : (Number(raw.runtimeDownloadBytes) || 0),
      ...(Object.prototype.hasOwnProperty.call(raw, 'storageBytes')
        ? { storageBytes: Number(raw.storageBytes) || 0 }
        : {}),
      models: modelsArray,
    };
  }

  async function getQwen3AsrEngineStatus(opts = {}) {
    const hasCuda13 = await detectHasCuda13({ allowLiveProbe: opts.refresh === true });
    const cpuSupportsAvx2 = await resolveCpuAvx2Support();
    const raw = await getQwen3AsrStatusImplementation({
      userDataDir: app.getPath('userData'),
      platform: process.platform,
      arch: process.arch,
      totalRamBytes: typeof os.totalmem === 'function' ? os.totalmem() : null,
      freeRamBytes: typeof os.freemem === 'function' ? os.freemem() : null,
      cpuSupportsAvx2,
      hasCuda13,
      device: opts.device || resolveDefaultQwen3AsrDeviceSync({ hasCuda13, cpuSupportsAvx2 }),
      modelId: opts.modelId || null,
      distributionMode,
      includeStorage: opts.includeStorage !== false,
      verifyChecksums: opts.verifyChecksums === true,
      fsModule: fs,
    });
    return formatQwen3AsrStatus(raw, opts);
  }

  function resolveQwen3AsrModelFilePath(modelDir, modelSpec) {
    if (!modelDir || !modelSpec || !Array.isArray(modelSpec.files) || modelSpec.files.length === 0) {
      throw createQwen3AsrError('Qwen3-ASR model specification is incomplete.', 'QWEN3_ASR_ARTIFACT_INVALID');
    }
    return path.join(modelDir, ...String(modelSpec.files[0].path).split('/'));
  }

  function runQwen3AsrBootstrapValidate({
    runtimeBin,
    modelPath,
    modelId,
    device,
    cancelSignal = null,
    registerProcess = null,
  }) {
    return new Promise((resolve, reject) => {
      if (cancelSignal && cancelSignal.aborted) {
        reject(createQwen3AsrError('Qwen3-ASR validation was cancelled.', 'AI_ADDON_SETUP_CANCELLED'));
        return;
      }
      const args = getBackendModuleArgs('transcription.qwen3_asr_bootstrap', [
        '--mode', 'validate',
        '--runtime-bin', runtimeBin,
        '--model-path', modelPath,
        '--model-id', modelId,
        '--device', device,
      ]);
      const child = spawnTrackedPython(args, {
        cwd: pythonConfig.backendPath,
        env: buildQwen3AsrChildEnv(),
      });
      if (typeof registerProcess === 'function') {
        registerProcess(child);
      }
      const output = collectPythonProcessOutput(child, { jsonResult: true });
      let settled = false;
      let spawnError = null;
      const onAbort = () => {
        try {
          terminateProcessBestEffort(child);
        } catch (_error) {
          // Best-effort termination on cancel.
        }
      };
      if (cancelSignal) {
        if (cancelSignal.aborted) {
          onAbort();
        } else {
          cancelSignal.addEventListener('abort', onAbort, { once: true });
        }
      }
      const cleanup = () => {
        if (cancelSignal) {
          cancelSignal.removeEventListener('abort', onAbort);
        }
      };
      child.on('error', (error) => {
        spawnError = error;
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          output.assertStdoutWithinLimit();
          if (cancelSignal && cancelSignal.aborted) {
            throw createQwen3AsrError('Qwen3-ASR validation was cancelled.', 'AI_ADDON_SETUP_CANCELLED');
          }
          if (spawnError) throw spawnError;
          if (code !== 0) {
            const detail = sanitizeTranscriptionError(output.getStderr().trim())
              || 'Qwen3-ASR runtime validation failed.';
            throw createQwen3AsrError(detail, 'QWEN3_ASR_RUNTIME_INVALID');
          }
          const parsed = JSON.parse(output.getStdout());
          if (!parsed || parsed.ok !== true || parsed.engine !== ENGINE_QWEN3_ASR) {
            throw createQwen3AsrError('Qwen3-ASR validation returned invalid output.', 'QWEN3_ASR_RUNTIME_INVALID');
          }
          resolve(parsed);
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  async function runQwen3AsrProcess({
    audioFile,
    candidatePath,
    captionsCandidatePath,
    title = '',
    request,
    runtimeBin,
    modelPath,
    device,
    meetingId,
    registerProcess,
    beforeSpawn,
  }) {
    if (typeof beforeSpawn === 'function') {
      beforeSpawn();
    }
    const userDataDir = app.getPath('userData');
    const jailedTempRoot = await resolveJailedQwen3AsrTempRoot(userDataDir, {
      create: true,
      fsModule: fs,
      pathModule: path,
    });
    if (jailedTempRoot.status !== 'ok' || !jailedTempRoot.dir) {
      throw createQwen3AsrError('Qwen3-ASR temp directory failed path safety check.', 'QWEN3_ASR_PATH_UNSAFE');
    }
    const safeAttemptId = String(request?.attemptId || crypto.randomUUID()).replace(/[^A-Za-z0-9._-]/g, '_');
    const jobTempDir = path.join(jailedTempRoot.dir, `avanevis-qwen3-asr-${safeAttemptId}`);
    await fs.promises.mkdir(jobTempDir, { recursive: true });
    const tempDirStat = await fs.promises.lstat(jobTempDir);
    if (!tempDirStat || tempDirStat.isSymbolicLink() || !tempDirStat.isDirectory()) {
      throw createQwen3AsrError('Qwen3-ASR job temp directory is unsafe.', 'QWEN3_ASR_PATH_UNSAFE');
    }
    activeQwen3AsrTempDirs.add(jobTempDir);

    const cliArgs = [
      '--mode', 'transcribe',
      '--runtime-bin', runtimeBin,
      '--model-path', modelPath,
      '--model-id', request.modelId,
      '--device', device,
      '--audio-path', audioFile,
      '--language', request.language || 'auto',
      '--temp-root', jobTempDir,
      '--output-markdown', candidatePath,
      '--output-captions', captionsCandidatePath,
    ];
    const sanitizedContext = sanitizeContextTerms(request.contextTerms);
    if (sanitizedContext) {
      cliArgs.push(`--context-terms=${sanitizedContext}`);
    }
    if (pythonConfig && pythonConfig.ffmpegPath) {
      cliArgs.push('--ffmpeg-path', pythonConfig.ffmpegPath);
    }
    if (title) {
      cliArgs.push(`--title=${String(title)}`);
    }
    const args = getBackendModuleArgs('transcription.qwen3_asr_bootstrap', cliArgs);
    try {
      return await new Promise((resolve, reject) => {
        if (typeof beforeSpawn === 'function') beforeSpawn();
        const child = spawnTrackedPython(args, {
          cwd: pythonConfig.backendPath,
          env: buildQwen3AsrChildEnv(),
        });
        if (typeof registerProcess === 'function') {
          registerProcess(child);
        }
        const output = collectPythonProcessOutput(child, { jsonResult: true });
        let stderrBuffer = '';
        if (child && child.stderr && typeof child.stderr.on === 'function') {
          child.stderr.on('data', (chunk) => {
            stderrBuffer += chunk.toString();
            const lines = stderrBuffer.split(/\r?\n/);
            stderrBuffer = lines.pop() || '';
            for (const line of lines) {
              const progressEvent = parseAiBackendProgressLine(line, 'transcription');
              if (progressEvent) {
                if (Number.isFinite(progressEvent.percent)) {
                  upsertQueueJob(transcriptionQueueState, {
                    meetingId,
                    phase: QUEUE_JOB_PHASES.transcribing,
                    percent: Math.max(0, Math.min(100, Math.round(progressEvent.percent))),
                  });
                  publishTranscriptionQueueState();
                }
                const msg = progressEvent.message || line;
                if (msg && msg.trim()) {
                  sendToRenderer('transcription-progress', `${redactSensitiveText(msg)}\n`);
                }
              }
            }
          });
        }
        let settled = false;
        let spawnError = null;
        child.on('error', (error) => {
          spawnError = error;
        });
        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          if (stderrBuffer.trim()) {
            const progressEvent = parseAiBackendProgressLine(stderrBuffer, 'transcription');
            if (progressEvent && progressEvent.message) {
              sendToRenderer('transcription-progress', `${redactSensitiveText(progressEvent.message)}\n`);
            }
          }
          try {
            output.assertStdoutWithinLimit();
            if (spawnError) throw spawnError;
            if (code !== 0) {
              const detail = sanitizeTranscriptionError(output.getStderr().trim())
                || 'Qwen3-ASR transcription failed.';
              throw createQwen3AsrError(detail, 'QWEN3_ASR_PROCESS_FAILED');
            }
            const result = JSON.parse(output.getStdout());
            if (!result || result.engine !== ENGINE_QWEN3_ASR
              || !Array.isArray(result.segments)
              || !Number.isFinite(result.duration) || result.duration < 0
              || typeof result.text !== 'string') {
              throw createQwen3AsrError('Qwen3-ASR returned invalid or mismatched output.', 'QWEN3_ASR_INVALID_OUTPUT');
            }
            resolve(result);
          } catch (error) {
            reject(error);
          }
        });
      });
    } finally {
      activeQwen3AsrTempDirs.delete(jobTempDir);
      await fs.promises.rm(jobTempDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      }).catch(() => {});
    }
  }

  async function runQwen3AsrMeetingJob({
    meetingId,
    request,
    epoch = getJobEpoch(meetingId),
    attemptToken = null,
  }) {
    const jobRequest = Object.freeze({ ...request });
    let candidatePath = null;
    let captionsCandidatePath = null;
    let completed = false;
    let commitDispatched = false;
    try {
      if (isStoreDistributionMode()) {
        throw createQwen3AsrStoreDisabledError();
      }
      const result = await enqueueAiComputeAction(async () => {
        throwIfJobBlocked(meetingId, epoch);
        setActiveQueueMeeting(transcriptionQueueState, meetingId);
        upsertQueueJob(transcriptionQueueState, {
          meetingId, status: QUEUE_JOB_STATUSES.active, phase: QUEUE_JOB_PHASES.waiting_resource,
        });
        publishTranscriptionQueueState();
        const meeting = await lookupMeetingById(meetingId);
        throwIfJobBlocked(meetingId, epoch);
        const stored = validateStoredRequest(meeting?.transcriptionRequest, await qwen3AsrTargetOptions());
        if (!stored.ok || !requestsHaveSameIdentity(stored.request, jobRequest)) {
          throw createQwen3AsrError('Saved Qwen3-ASR selection is unavailable.', 'QWEN3_ASR_SELECTION_UNAVAILABLE');
        }
        const audioFile = assertSafeExistingRecordingAudioPath(meeting.audioPath);
        const parsed = path.parse(audioFile);
        candidatePath = path.join(parsed.dir, `${parsed.name}.transcript-${jobRequest.attemptId}.md`);
        if (!isSafeRecordingsMarkdownPath({ filePath: candidatePath, recordingsDir: getRecordingsDir() })) {
          throw createQwen3AsrError('Invalid candidate transcript path.', 'QWEN3_ASR_INVALID_OUTPUT');
        }
        captionsCandidatePath = path.join(parsed.dir, `${parsed.name}.captions-${jobRequest.attemptId}.json`);
        if (!isSafeRecordingsJsonPath({ filePath: captionsCandidatePath, recordingsDir: getRecordingsDir() })) {
          throw createQwen3AsrError('Invalid candidate captions path.', 'QWEN3_ASR_INVALID_OUTPUT');
        }

        upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.transcribing });
        publishTranscriptionQueueState();

        const childResult = await runWallClockComputeAction({
          timeoutMs: AI_COMPUTE_TIMEOUT_MS.qwen3AsrTranscription || AI_COMPUTE_TIMEOUT_MS.parakeetTranscription,
          label: 'Transcription',
          meetingId,
          terminateProcess: terminateProcessBestEffort,
          action: async (registerProcess, { signal } = {}) => {
            const throwIfInterrupted = () => {
              throwIfJobBlocked(meetingId, epoch);
              if (signal && signal.aborted) {
                throw signal.reason || new Error('Qwen3-ASR transcription deadline expired.');
              }
            };
            throwIfInterrupted();
            const userDataDir = app.getPath('userData');
            const modelSpec = getQwen3AsrModelSpec(jobRequest.modelId);
            if (!modelSpec || modelSpec.revision !== jobRequest.artifactRevision) {
              throw createQwen3AsrError(
                'The exact saved Qwen3-ASR model revision is unavailable.',
                'QWEN3_ASR_SELECTION_UNAVAILABLE',
              );
            }
            const hasCuda13 = await detectHasCuda13({ allowLiveProbe: true, cancelSignal: signal });
            const cpuSupportsAvx2 = await resolveCpuAvx2Support();
            const runtimeAdmission = resolveQwen3AsrDeviceAdmission({
              requestedDevice: jobRequest.device || null,
              platform: process.platform,
              arch: process.arch,
              hasCuda13,
              cpuSupportsAvx2,
            });
            if (!runtimeAdmission.ok) {
              throw createQwen3AsrError(runtimeAdmission.message, runtimeAdmission.code);
            }
            if (jobRequest.runtimeId && runtimeAdmission.runtime.id !== jobRequest.runtimeId) {
              throw createQwen3AsrError(
                'The exact saved Qwen3-ASR runtime is unavailable.',
                'QWEN3_ASR_SELECTION_UNAVAILABLE',
              );
            }
            const modelDir = getQwen3AsrModelDir(userDataDir, modelSpec.id, modelSpec.revision);
            const runtimeDir = getQwen3AsrRuntimeDir(userDataDir, runtimeAdmission.runtime.id);
            await verifyQwen3AsrModelFilesImplementation(modelDir, modelSpec, {
              fsModule: fs,
              cancelSignal: signal,
              rootDir: userDataDir,
            });
            const runtimeVerified = await verifyQwen3AsrRuntimeFilesImplementation(
              runtimeDir,
              runtimeAdmission.runtime,
              { fsModule: fs, cancelSignal: signal, rootDir: userDataDir },
            );
            throwIfInterrupted();
            const modelPath = resolveQwen3AsrModelFilePath(modelDir, modelSpec);
            const runtimeBin = (runtimeVerified && runtimeVerified.executablePath)
              || getQwen3AsrRuntimeExecutablePath(userDataDir, runtimeAdmission.runtime);
            const runProcess = runQwen3AsrProcessForJob || runQwen3AsrProcess;
            const child = await runProcess({
              audioFile,
              candidatePath,
              captionsCandidatePath,
              title: meeting.title || '',
              request: jobRequest,
              runtimeBin,
              modelPath,
              device: runtimeAdmission.device,
              meetingId,
              registerProcess,
              beforeSpawn: throwIfInterrupted,
            });
            const markdown = await fs.promises.readFile(candidatePath, 'utf8');
            if (!markdown.trim() || !markdown.includes('## Transcript')) {
              throw createQwen3AsrError('Qwen3-ASR candidate transcript is invalid.', 'QWEN3_ASR_INVALID_OUTPUT');
            }
            throwIfInterrupted();
            return {
              ...child,
              device: child.device || runtimeAdmission.device,
              modelId: modelSpec.id,
              computeType: modelSpec.precision,
              transcriptContent: markdown,
            };
          },
        });

        throwIfJobBlocked(meetingId, epoch);
        upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.persisting });
        publishTranscriptionQueueState();

        const hasCaptionsOnDisk = captionsCandidatePath && typeof fs.existsSync === 'function'
          && fs.existsSync(captionsCandidatePath);
        if (!hasCaptionsOnDisk) {
          captionsCandidatePath = await writeAttemptCaptionsSidecar({
            audioFile,
            attemptId: jobRequest.attemptId,
            transcriptMarkdown: childResult.transcriptContent,
            transcriptPath: candidatePath,
            transcriptionResult: { ...childResult, engine: ENGINE_QWEN3_ASR },
          });
        }
        throwIfJobBlocked(meetingId, epoch);
        const normalizedDevice = childResult.device === 'metal' ? 'mps' : (childResult.device || jobRequest.device || 'cpu');
        const resolvedModelId = childResult.modelId || jobRequest.modelId;
        const committed = await runWallClockComputeAction({
          timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
          label: 'Meeting status update',
          meetingId,
          terminateProcess: terminateProcessBestEffort,
          action: (registerProcess) => {
            throwIfJobBlocked(meetingId, epoch);
            commitDispatched = true;
            return commitTranscriptionAttempt(meetingId, {
              attemptId: jobRequest.attemptId,
              candidatePath,
              ...(captionsCandidatePath ? { captionsCandidatePath } : {}),
              result: {
                ...jobRequest,
                engine: ENGINE_QWEN3_ASR,
                transcriptionEngine: ENGINE_QWEN3_ASR,
                modelId: resolvedModelId,
                transcriptionModelId: resolvedModelId,
                language: childResult.detectedLanguage
                  || (jobRequest.language && jobRequest.language !== 'auto' ? jobRequest.language : childResult.language)
                  || 'auto',
                ...(childResult.detectedLanguage ? { detectedLanguage: childResult.detectedLanguage } : {}),
                ...(childResult.languageSource ? { languageSource: childResult.languageSource } : {}),
                device: normalizedDevice,
                transcriptionDevice: normalizedDevice,
                computeType: childResult.computeType,
                transcriptionComputeType: childResult.computeType,
              },
              cancelGeneration: getTranscriptionCancelGuardGeneration(transcriptionQueueState, meetingId),
              deleteGeneration: getTranscriptionDeleteGuardGeneration(transcriptionQueueState, meetingId),
            }, registerProcess);
          },
        });
        completed = true;
        captionsCandidatePath = null;
        throwIfJobBlocked(meetingId, epoch);
        return {
          ...childResult,
          output_file: candidatePath,
          meeting: committed,
        };
      });
      setActiveQueueMeeting(transcriptionQueueState, null);
      upsertQueueJob(transcriptionQueueState, {
        meetingId,
        status: QUEUE_JOB_STATUSES.ready,
        phase: QUEUE_JOB_PHASES.completed,
        speakerCount: result.meeting?.ai?.diarization?.speakerCount || 0,
      });
      publishTranscriptionQueueState();
      return result;
    } catch (error) {
      // Python may have published this Markdown before its reply was lost.
      // Only a successful guarded failure proves a dispatched commit lost.
      let safeToRemove = !commitDispatched;
      const deleted = error?.code === 'TRANSCRIPTION_DELETED'
        || isTranscriptionJobDeleted(transcriptionQueueState, meetingId);
      const currentAttemptToken = inFlightAttemptTokenByMeetingId.get(meetingId);
      const superseded = Boolean(attemptToken && currentAttemptToken && currentAttemptToken !== attemptToken);
      if (transcriptionQueueState.activeMeetingId === meetingId && !superseded) {
        setActiveQueueMeeting(transcriptionQueueState, null);
      }
      const userCancelled = !completed && !isQuitCommitted()
        && !deleted
        && (error?.code === 'TRANSCRIPTION_CANCELLED'
          || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
          || getJobEpoch(meetingId) !== epoch);
      if (!completed && !isQuitCommitted() && !deleted
          && error?.code !== 'TRANSCRIPTION_QUIT_SKIPPED' && typeof failTranscriptionAttempt === 'function') {
        try {
          const failed = await failTranscriptionAttempt(
            meetingId,
            jobRequest.attemptId,
            userCancelled
              ? USER_CANCELLED_TRANSCRIPTION_ERROR
              : sanitizeTranscriptionError(error.code || error.message),
          );
          if (failed?.transcriptionStatus === 'failed') safeToRemove = true;
        } catch (_) {
          // Stale/deleted attempt.
        }
      }
      if (safeToRemove) {
        await cleanupAttemptCaptionsSidecar(captionsCandidatePath);
        if (candidatePath) await fs.promises.rm(candidatePath, { force: true }).catch(() => {});
      }
      if (userCancelled) {
        if (!superseded) {
          clearTranscriptionJobCancelFlag(transcriptionQueueState, meetingId);
          upsertQueueJob(transcriptionQueueState, {
            meetingId,
            status: QUEUE_JOB_STATUSES.failed,
            phase: QUEUE_JOB_PHASES.cancelled,
          });
          publishTranscriptionQueueState();
        }
        const cancelError = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
        cancelError.code = 'TRANSCRIPTION_CANCELLED';
        throw cancelError;
      }
      if (!superseded) {
        if (deleted) {
          removeQueueJob(transcriptionQueueState, meetingId, { clearCancelFlag: false });
        } else if (completed) {
          if (!isQuitCommitted()) {
            upsertQueueJob(transcriptionQueueState, {
              meetingId,
              status: QUEUE_JOB_STATUSES.ready,
              phase: QUEUE_JOB_PHASES.completed,
            });
          } else {
            removeQueueJob(transcriptionQueueState, meetingId);
          }
        } else if (!isQuitCommitted()) {
          upsertQueueJob(transcriptionQueueState, {
            meetingId,
            status: QUEUE_JOB_STATUSES.failed,
            phase: QUEUE_JOB_PHASES.failed,
          });
        } else {
          removeQueueJob(transcriptionQueueState, meetingId);
        }
        publishTranscriptionQueueState();
      }
      throw error;
    }
  }

  function transcriptionTargetOptions() {
    return {
      platform: process.platform,
      arch: process.arch,
      osRelease: typeof os.release === 'function' ? os.release() : '',
    };
  }

  async function qwen3AsrTargetOptions() {
    const base = transcriptionTargetOptions();
    const hasCuda13 = await detectHasCuda13({ allowLiveProbe: false });
    const cpuSupportsAvx2 = await resolveCpuAvx2Support();
    const defaultQwen3AsrDevice = resolveDefaultQwen3AsrDeviceSync({ hasCuda13, cpuSupportsAvx2 });
    return {
      ...base,
      cpuSupportsAvx2,
      hasCuda13,
      defaultQwen3AsrDevice,
    };
  }

  /**
   * Target options for NEW work (record, import, re-transcribe, resume of a
   * request that must be replaced). Adds the adapter to use when the request
   * names none: the GPU adapter only when its runtime is ready, else the base
   * adapter (H-1). Stored requests are validated with transcriptionTargetOptions.
   */
  function newWorkTargetOptions() {
    const base = transcriptionTargetOptions();
    let defaultParakeetAdapterId = null;
    try {
      defaultParakeetAdapterId = resolveDefaultParakeetAdapterId(parakeetTargetOptions());
    } catch (_error) {
      defaultParakeetAdapterId = null;
    }
    const cachedAvx2 = typeof lastDetectedCpuAvx2 === 'boolean'
      ? lastDetectedCpuAvx2
      : getCachedCpuAvx2Support();
    const defaultQwen3AsrDevice = resolveDefaultQwen3AsrDeviceSync({
      cpuSupportsAvx2: cachedAvx2,
    });
    return {
      ...base,
      ...(defaultParakeetAdapterId ? { defaultParakeetAdapterId } : {}),
      cpuSupportsAvx2: cachedAvx2,
      defaultQwen3AsrDevice,
    };
  }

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

    ipcMain.handle('diarize-transcript', async (event, options = {}) => {
      assertTrustedRendererSender(event);

      const { audioPath, segments, segmentsJsonPath, speakerCount } = options;

      if (!audioPath) {
        throw new Error('diarize-transcript requires an audioPath');
      }

      const passiveAiStatus = await checkAiAddonSetupStatus(getAiAddonRuntimeOptions());
      const passiveDiarizationStatus = passiveAiStatus && passiveAiStatus.features && passiveAiStatus.features.diarization;
      const passiveModelRef = passiveDiarizationStatus ? getDiarizationModelRef(passiveDiarizationStatus.modelId) : null;
      if (process.platform !== 'linux' && !canStartGuidedDiarization({
        status: passiveDiarizationStatus && passiveDiarizationStatus.status,
        setupComplete: passiveDiarizationStatus && passiveDiarizationStatus.setupComplete,
        engine: passiveDiarizationStatus && passiveDiarizationStatus.engine,
        modelRef: passiveModelRef,
      })) {
        throw new Error('Speaker Identification setup is not ready.');
      }
      const diarizeEngine = resolveSpawnDiarizationEngine(passiveDiarizationStatus.engine);
      throwIfPackagedSpeakrsCliMissing(diarizeEngine);
      const resolvedAudioPath = assertSafeExistingRecordingAudioPath(audioPath);

      let tempSegmentsPath = null;
      let resolvedSegmentsJsonPath = segmentsJsonPath;
      if (!resolvedSegmentsJsonPath) {
        if (!Array.isArray(segments)) {
          throw new Error('diarize-transcript requires transcript segments');
        }
        const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'avanevis-diarization-segments-'));
        tempSegmentsPath = path.join(tempDir, 'segments.json');
        await fs.promises.writeFile(tempSegmentsPath, JSON.stringify({ segments }, null, 2), 'utf8');
        resolvedSegmentsJsonPath = tempSegmentsPath;
      } else {
        resolvedSegmentsJsonPath = assertSafeExistingSegmentsPath(resolvedSegmentsJsonPath);
      }

      const resolvedOutputPath = buildDiarizationOutputPath({ audioPath: resolvedAudioPath });
      if (!isSafeRecordingsJsonPath({ filePath: resolvedOutputPath, recordingsDir: getRecordingsDir() })) {
        throw new Error('Speaker labels output must be a JSON file in the recordings directory.');
      }
      return enqueueAiComputeAction(async () => {
        try {
          return await runWallClockComputeAction({
            timeoutMs: AI_COMPUTE_TIMEOUT_MS.diarization,
            label: 'Speaker Identification',
            terminateProcess: terminateProcessBestEffort,
            action: async (registerProcess) => {
              const admitted = await requireDiarizationComputeAdmission(diarizeEngine, { registerProcess });
              return new Promise((resolve, reject) => {
              const python = spawnTrackedPython(buildManagedDiarizationArgs({
                audioPath: resolvedAudioPath,
                segmentsJsonPath: resolvedSegmentsJsonPath,
                outputPath: resolvedOutputPath,
                modelRef: admitted.catalogModelRef || admitted.diarizationStatus.modelId,
                speakerCount,
                requiredDevice: admitted.requiredDevice,
                engine: admitted.engine,
              }), {
                cwd: pythonConfig.backendPath,
                env: buildDiarizationChildEnv({ engine: admitted.engine, requiredDevice: admitted.requiredDevice }),
              });
              registerProcess(python);

              let output = '';
              let errorOutput = '';
              const stdoutOverflow = { overflowed: false };

              python.stdout.on('data', (data) => {
                output = appendSpawnJsonStdout(output, data, stdoutOverflow);
              });

              python.stderr.on('data', (data) => {
                const stderrChunk = data.toString();
                errorOutput = appendSpawnLogBuffer(errorOutput, stderrChunk);
                for (const line of stderrChunk.split(/\r?\n/)) {
                  const progressEvent = parseAiBackendProgressLine(line, 'diarization');
                  if (progressEvent) {
                    sendToRenderer('diarization-progress', progressEvent);
                  }
                }
              });

              python.on('close', (code) => {
                if (tempSegmentsPath) {
                  fs.promises.rm(path.dirname(tempSegmentsPath), { recursive: true, force: true }).catch(() => {});
                }

                if (stdoutOverflow.overflowed) {
                  reject(new Error('Speaker diarization output exceeded the maximum allowed size.'));
                  return;
                }

                if (code === 0) {
                  try {
                    resolve(JSON.parse(output));
                  } catch (error) {
                    reject(new Error(`Failed to parse diarization result: ${error.message}`));
                  }
                  return;
                }

                const reason = summarizeDiarizationError(errorOutput);
                reject(new Error(reason || 'Speaker diarization failed.'));
              });

              python.on('error', (error) => {
                if (tempSegmentsPath) {
                  fs.promises.rm(path.dirname(tempSegmentsPath), { recursive: true, force: true }).catch(() => {});
                }
                reject(error);
              });
              });
            },
          });
        } catch (error) {
          if (tempSegmentsPath) {
            await fs.promises.rm(path.dirname(tempSegmentsPath), { recursive: true, force: true }).catch(() => {});
          }
          throw error;
        }
      });
    });

    ipcMain.handle('finalize-recording-transcription', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      return finalizeRecordingTranscription(options || {});
    });

    ipcMain.handle('cancel-pending-transcription', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const meetingId = String((options && options.meetingId) || '').trim();
      if (!meetingId) {
        throw new Error('cancel-pending-transcription requires a meetingId');
      }

      return enqueueMeetingControl(meetingId, async () => {
        let job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
        let hasInflight = inFlightJobsByMeetingId.has(meetingId);
        let cancelGeneration = getTranscriptionCancelGuardGeneration(
          transcriptionQueueState,
          meetingId,
        );

        if (!job && !hasInflight) {
          // Reserve cancellation BEFORE lookup so concurrent Resume/Retry cannot
          // admit cleanly during the await, then write completed over failed.
          cancelGeneration = markTranscriptionJobCancelled(transcriptionQueueState, meetingId);
          bumpJobEpoch(meetingId);
          try {
            const meeting = await lookupMeetingById(meetingId);
            hasInflight = inFlightJobsByMeetingId.has(meetingId);
            job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
            if (!hasInflight && !job) {
              if (meeting && String(meeting.transcriptionStatus || '') === 'pending') {
                const updatedMeeting = await updateMeetingTranscriptionStatus(meetingId, {
                  status: 'failed',
                  transcriptionError: USER_CANCELLED_TRANSCRIPTION_ERROR,
                });
                if (inFlightJobsByMeetingId.has(meetingId)) {
                  const racedActive = shouldTerminateComputeJobsForMeeting({
                    activeMeetingId: transcriptionQueueState.activeMeetingId,
                    targetMeetingId: meetingId,
                  });
                  if (racedActive) {
                    await terminateActiveTranscriptionComputeJobs(meetingId);
                    await awaitInFlightJobSettlement(meetingId);
                    clearTranscriptionJobCancelFlag(
                      transcriptionQueueState,
                      meetingId,
                      cancelGeneration,
                    );
                  }
                  // Queued race: keep generation-owned cancel until the closure settles.
                  return {
                    success: true,
                    cancelled: true,
                    meeting: updatedMeeting,
                    durableOnly: true,
                    deferredSettlement: !racedActive,
                    generation: cancelGeneration,
                  };
                }
                clearTranscriptionJobCancelFlag(
                  transcriptionQueueState,
                  meetingId,
                  cancelGeneration,
                );
                return {
                  success: true,
                  cancelled: true,
                  meeting: updatedMeeting,
                  durableOnly: true,
                  generation: cancelGeneration,
                };
              }
              clearTranscriptionJobCancelFlag(
                transcriptionQueueState,
                meetingId,
                cancelGeneration,
              );
              return {
                success: false,
                cancelled: false,
                code: 'NO_SUCH_JOB',
                message: 'No queued transcription job exists for that meeting.',
              };
            }
            // Fall through — concurrent admission raced the durable-only path.
          } catch (_lookupError) {
            hasInflight = inFlightJobsByMeetingId.has(meetingId);
            job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
            if (!hasInflight && !job) {
              clearTranscriptionJobCancelFlag(
                transcriptionQueueState,
                meetingId,
                cancelGeneration,
              );
              return {
                success: false,
                cancelled: false,
                code: 'NO_SUCH_JOB',
                message: 'No queued transcription job exists for that meeting.',
              };
            }
          }
        }

        job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
        hasInflight = inFlightJobsByMeetingId.has(meetingId);
        const isActiveTarget = shouldTerminateComputeJobsForMeeting({
          activeMeetingId: transcriptionQueueState.activeMeetingId,
          targetMeetingId: meetingId,
        });

        // Capture before markTranscriptionJobCancelled flips queued → cancelled.
        // Also treat already-cancelled rows (durable-path fallthrough) as queued-cancel.
        const wasNonActiveQueued = Boolean(
          job
          && !isActiveTarget
          && (job.status === QUEUE_JOB_STATUSES.queued
            || job.status === QUEUE_JOB_STATUSES.cancelled)
        );

        if (!isTranscriptionJobCancelled(transcriptionQueueState, meetingId)) {
          cancelGeneration = markTranscriptionJobCancelled(transcriptionQueueState, meetingId);
          bumpJobEpoch(meetingId);
        } else if (cancelGeneration == null) {
          cancelGeneration = getTranscriptionCancelGuardGeneration(
            transcriptionQueueState,
            meetingId,
          );
        }

        job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
        hasInflight = inFlightJobsByMeetingId.has(meetingId);

        // Queued (not yet active): persist durable failed so quit/relaunch cannot
        // resurface this meeting as resumable pending.
        if (wasNonActiveQueued) {
          const updatedMeeting = await updateMeetingTranscriptionStatus(meetingId, {
            status: 'failed',
            transcriptionError: USER_CANCELLED_TRANSCRIPTION_ERROR,
          });
          upsertQueueJob(transcriptionQueueState, {
            meetingId,
            status: QUEUE_JOB_STATUSES.failed,
            phase: QUEUE_JOB_PHASES.cancelled,
          });
          // Drop the in-flight map entry and cancel flag so Retry can re-admit
          // immediately. The parked FIFO closure's .finally is identity-guarded
          // (`=== promise`) and the bumped epoch self-cancels when it reaches head.
          inFlightJobsByMeetingId.delete(meetingId);
          clearTranscriptionJobCancelFlag(
            transcriptionQueueState,
            meetingId,
            cancelGeneration,
          );
          publishTranscriptionQueueState();
          // Do not await settlement — cancel/epoch guards stop later writes.
          return {
            success: true,
            cancelled: true,
            meeting: updatedMeeting,
            deferredSettlement: false,
            generation: cancelGeneration,
          };
        }

        // Active for this meeting only: terminate its wall-clock child, then await settle.
        if (isActiveTarget) {
          await terminateActiveTranscriptionComputeJobs(meetingId);
          publishTranscriptionQueueState();
          await awaitInFlightJobSettlement(meetingId);
          return {
            success: true,
            cancelled: true,
            active: true,
            generation: cancelGeneration,
          };
        }

        publishTranscriptionQueueState();
        return {
          success: true,
          cancelled: true,
          active: false,
          deferredSettlement: hasInflight,
          generation: cancelGeneration,
        };
      });
    });

    ipcMain.handle('resume-pending-transcriptions', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      return resumePendingTranscriptions(options || {});
    });

    ipcMain.handle('get-transcription-queue-state', async (event) => {
      assertTrustedRendererSender(event);
      return getTranscriptionQueueStatePayload();
    });

    ipcMain.handle('retry-transcription', async (event, options = {}) => {
      assertTrustedRendererSender(event);

      const meetingId = String(options.meetingId || '').trim();
      if (!meetingId) {
        throw new Error('retry-transcription requires a meetingId');
      }

      const admission = await enqueueMeetingControl(meetingId, async () => {
        if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
          const error = new Error('Meeting was deleted before transcription finished.');
          error.code = 'TRANSCRIPTION_DELETED';
          throw error;
        }
        if (inFlightJobsByMeetingId.has(meetingId)) {
          const error = new Error('A transcription job is already in progress for this meeting.');
          error.code = 'TRANSCRIPTION_ALREADY_IN_FLIGHT';
          throw error;
        }

        const meeting = await lookupMeetingById(meetingId);
        if (!meeting || !meeting.audioPath || !meeting.transcriptPath) {
          throw new Error('Meeting is missing audio or transcript path.');
        }
        if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
          const error = new Error('Meeting was deleted before transcription finished.');
          error.code = 'TRANSCRIPTION_DELETED';
          throw error;
        }
        if (inFlightJobsByMeetingId.has(meetingId)) {
          const error = new Error('A transcription job is already in progress for this meeting.');
          error.code = 'TRANSCRIPTION_ALREADY_IN_FLIGHT';
          throw error;
        }

        const explicitSelection = choiceSelection(options.transcriptionSelection);
        let nextRequest;
        if (explicitSelection) {
          const isExplicitQwen3 = String(explicitSelection.engine || '').trim().toLowerCase() === ENGINE_QWEN3_ASR;
          const targetOpts = isExplicitQwen3 ? await qwen3AsrTargetOptions() : newWorkTargetOptions();
          const resolved = resolveTranscriptionRequest(explicitSelection, targetOpts);
          if (!resolved.ok) {
            const error = new Error(resolved.message);
            error.code = resolved.code;
            throw error;
          }
          nextRequest = { ...resolved.request };
        } else {
          // Reuse an exact current Parakeet or Qwen3-ASR request when still valid. If a saved
          // Parakeet revision/lock was superseded (e.g. v2 -> v3 or future CUDA lock
          // refresh), refresh it against the same adapter when available without
          // silently substituting CPU for an explicit GPU recording. A recording
          // last transcribed by Whisper (or with no saved request) moves to Parakeet v3.
          const savedEngine = meeting.transcriptionRequest
            ? String(meeting.transcriptionRequest.engine || '').trim().toLowerCase()
            : '';
          if (savedEngine === ENGINE_QWEN3_ASR) {
            const qwenTargetOpts = await qwen3AsrTargetOptions();
            const stored = validateStoredRequest(meeting.transcriptionRequest, qwenTargetOpts);
            if (stored.ok) {
              nextRequest = { ...stored.request };
            } else {
              const savedLang = (meeting.transcriptionRequest && meeting.transcriptionRequest.language)
                || meeting.language || '';
              const savedModelId = meeting.transcriptionRequest && meeting.transcriptionRequest.modelId;
              const savedDevice = meeting.transcriptionRequest && meeting.transcriptionRequest.device;
              const savedContextTerms = meeting.transcriptionRequest && meeting.transcriptionRequest.contextTerms;
              const refreshed = resolveTranscriptionRequest(
                {
                  engine: ENGINE_QWEN3_ASR,
                  language: savedLang,
                  ...(savedModelId ? { modelId: savedModelId } : {}),
                  ...(savedDevice ? { device: savedDevice } : {}),
                  ...(savedContextTerms ? { contextTerms: savedContextTerms } : {}),
                },
                qwenTargetOpts,
              );
              if (!refreshed.ok) {
                const error = new Error(refreshed.message);
                error.code = refreshed.code;
                throw error;
              }
              nextRequest = { ...refreshed.request };
            }
          } else if (savedEngine === 'parakeet') {
            const stored = validateStoredRequest(meeting.transcriptionRequest, transcriptionTargetOptions());
            if (stored.ok) {
              nextRequest = { ...stored.request };
            } else {
              const savedLang = (meeting.transcriptionRequest && meeting.transcriptionRequest.language)
                || meeting.language || '';
              const savedAdapterId = meeting.transcriptionRequest && meeting.transcriptionRequest.adapterId;
              const refreshed = resolveTranscriptionRequest(
                {
                  engine: 'parakeet',
                  language: savedLang,
                  ...(savedAdapterId ? { adapterId: savedAdapterId } : {}),
                },
                newWorkTargetOptions(),
              );
              if (!refreshed.ok) {
                const error = new Error(refreshed.message);
                error.code = refreshed.code;
                throw error;
              }
              nextRequest = { ...refreshed.request };
            }
          } else {
            nextRequest = {
              ...resolveReplacementParakeetRequest(
                (meeting.transcriptionRequest && meeting.transcriptionRequest.language) || meeting.language || '',
              ),
            };
          }
        }
        nextRequest.attemptId = crypto.randomUUID();
        nextRequest = snapshotTranscriptionRequest(nextRequest);
        await stageTranscriptionRequestForAttempt(meetingId, nextRequest);

        if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
          const error = new Error('Meeting was deleted before transcription finished.');
          error.code = 'TRANSCRIPTION_DELETED';
          throw error;
        }
        if (isTranscriptionJobCancelled(transcriptionQueueState, meetingId)) {
          const error = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
          error.code = 'TRANSCRIPTION_CANCELLED';
          throw error;
        }
        if (inFlightJobsByMeetingId.has(meetingId)) {
          const error = new Error('A transcription job is already in progress for this meeting.');
          error.code = 'TRANSCRIPTION_ALREADY_IN_FLIGHT';
          throw error;
        }

        assertSafeExistingRecordingAudioPath(meeting.audioPath);
        assertSafeExistingTranscriptPath(meeting.transcriptPath);
        const jobPromise = admitMeetingTranscriptionJob({
          meetingId,
          language: nextRequest.language,
          modelSize: nextRequest.modelId,
          request: nextRequest,
          title: meeting.title || '',
          durationSeconds: resolveMeetingDurationSeconds(meeting),
          jobLabel: 'Transcription retry',
        });
        return { jobPromise };
      });
      return admission.jobPromise;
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
