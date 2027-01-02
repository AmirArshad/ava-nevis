'use strict';

// The transcription queue: admission, job epochs, delete guards and meeting status updates.

const {
  AI_COMPUTE_TIMEOUT_MS,
  USER_CANCELLED_TRANSCRIPTION_ERROR,
  QUEUE_JOB_STATUSES,
  QUEUE_JOB_PHASES,
  createTranscriptionQueueState,
  upsertQueueJob,
  removeQueueJob,
  isTranscriptionJobCancelled,
  clearTranscriptionJobCancelFlag,
  countBusyTranscriptionJobs,
  buildTranscriptionQueueStatePayload,
  markTranscriptionJobDeleted,
  isTranscriptionJobDeleted,
  clearTranscriptionJobDeleteTombstone,
  getTranscriptionDeleteGuardGeneration,
  shouldTerminateComputeJobsForMeeting,
} = require('../../main-process-helpers');
const { ENGINE_QWEN3_ASR } = require('../qwen3-asr-catalog');
const { ENGINE_TINYASR } = require('../tinyasr-catalog');

function createQueueJobs(context) {
  const {
    pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput, sendToRenderer,
    getRecordingsDir, terminateProcessBestEffort, sanitizeTranscriptionError, updateMeetingAiMetadata,
    isQuitCommitted, getActiveWallClockJobs, runWallClockComputeAction, runParakeetMeetingJob,
    runQwen3AsrMeetingJob, runTinyAsrMeetingJob, createRetiredWhisperError, snapshotTranscriptionRequest,
    reportWork = () => {}, waitForLibraryCommands = async () => {}, resumePendingTranscriptions = async () => {},
    isWindowVisible = () => true,
  } = context;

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

  const transcriptionQueueState = createTranscriptionQueueState();
  // meetingId → in-flight job promise (admission lock; reject duplicate retry/resume).
  const inFlightJobsByMeetingId = new Map();
  const inFlightAttemptTokenByMeetingId = new Map();
  // Bumped on cancel/delete so mid-preflight awaits observe abortion without a child yet.
  const jobEpochByMeetingId = new Map();

  const PROGRESS_THROTTLE_MS = 100;
  const progressThrottleByMeetingId = new Map();
  const TERMINAL_QUEUE_STATUSES = new Set([
    QUEUE_JOB_STATUSES.ready,
    QUEUE_JOB_STATUSES.failed,
    QUEUE_JOB_STATUSES.cancelled,
  ]);

  function nextQueueSeq() {
    const next = (Number(transcriptionQueueState.stateSeq) || 0) + 1;
    transcriptionQueueState.stateSeq = next;
    return next;
  }

  function isJobAcceptingProgress(meetingId, attemptId = null) {
    if (
      isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
      || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
    ) {
      return null;
    }
    const existing = transcriptionQueueState.jobsByMeetingId.get(meetingId);
    if (!existing || TERMINAL_QUEUE_STATUSES.has(existing.status)) {
      return null;
    }
    if (attemptId && existing.attemptId && String(attemptId) !== String(existing.attemptId)) {
      return null;
    }
    return existing;
  }

  function clearPendingProgress(meetingId, { deleteEntry = false } = {}) {
    const entry = progressThrottleByMeetingId.get(meetingId);
    if (entry) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.pending = null;
      if (deleteEntry) {
        progressThrottleByMeetingId.delete(meetingId);
      }
    }
  }

  function flushPendingProgressBeforeStatePublish() {
    for (const [meetingId, entry] of [...progressThrottleByMeetingId.entries()]) {
      const pending = entry.pending;
      clearPendingProgress(meetingId);
      const job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
      const isGoneOrTerminal = !job
        || TERMINAL_QUEUE_STATUSES.has(job.status)
        || isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
        || isTranscriptionJobCancelled(transcriptionQueueState, meetingId);
      if (
        pending
        && job
        && !isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
        && !isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
        && (!pending.attemptId || !job.attemptId || String(pending.attemptId) === String(job.attemptId))
        && (job.phase !== pending.phase || job.percent == null)
        && isWindowVisible()
      ) {
        entry.lastSentAt = Date.now();
        sendToRenderer('transcription-queue-progress', {
          ...pending,
          seq: nextQueueSeq(),
        });
      }
      if (isGoneOrTerminal) {
        progressThrottleByMeetingId.delete(meetingId);
      }
    }
  }

  function publishTranscriptionQueueState() {
    flushPendingProgressBeforeStatePublish();
    // String literal keeps Phase 0 push-channel source scans honest.
    sendToRenderer(
      'transcription-queue-state',
      buildTranscriptionQueueStatePayload(transcriptionQueueState),
    );
  }

  /**
   * Update numeric job percent without resending the whole queue on every stderr line.
   * Phase transitions still broadcast the full queue immediately; unchanged rounded
   * percentages are deduplicated; numeric ticks are throttled (~100 ms), gated on
   * window visibility, and share the monotonic queue sequence number.
   */
  function publishTranscriptionJobProgress({ meetingId, phase, percent, attemptId = null }) {
    const id = String(meetingId || '').trim();
    if (!id || !Number.isFinite(percent)) {
      return;
    }
    const existing = isJobAcceptingProgress(id, attemptId);
    if (!existing) {
      const liveJob = transcriptionQueueState.jobsByMeetingId.get(id);
      const isGoneOrTerminal = !liveJob
        || TERMINAL_QUEUE_STATUSES.has(liveJob.status)
        || isTranscriptionJobDeleted(transcriptionQueueState, id)
        || isTranscriptionJobCancelled(transcriptionQueueState, id);
      if (isGoneOrTerminal) {
        clearPendingProgress(id, { deleteEntry: true });
      }
      return;
    }
    const roundedPercent = Math.max(0, Math.min(100, Math.round(percent)));
    const nextPhase = phase || existing.phase || QUEUE_JOB_PHASES.transcribing;
    const phaseChanged = existing.phase !== nextPhase;
    const percentChanged = existing.percent !== roundedPercent;

    if (!phaseChanged && !percentChanged) {
      return;
    }

    upsertQueueJob(transcriptionQueueState, {
      meetingId: id,
      phase: nextPhase,
      percent: roundedPercent,
    });

    if (phaseChanged) {
      publishTranscriptionQueueState();
      return;
    }

    if (!isWindowVisible()) {
      clearPendingProgress(id);
      return;
    }

    const now = Date.now();
    let entry = progressThrottleByMeetingId.get(id);
    if (!entry) {
      entry = { lastSentAt: 0, timer: null, pending: null };
      progressThrottleByMeetingId.set(id, entry);
    }
    const elapsed = now - entry.lastSentAt;
    const effectiveAttemptId = attemptId || existing.attemptId || null;
    const tickBase = {
      meetingId: id,
      phase: nextPhase,
      percent: roundedPercent,
      ...(effectiveAttemptId ? { attemptId: String(effectiveAttemptId) } : {}),
    };

    if (elapsed >= PROGRESS_THROTTLE_MS || roundedPercent === 100) {
      clearPendingProgress(id);
      entry.lastSentAt = now;
      sendToRenderer('transcription-queue-progress', {
        ...tickBase,
        seq: nextQueueSeq(),
      });
      return;
    }

    entry.pending = tickBase;
    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        const current = progressThrottleByMeetingId.get(id);
        if (!current) return;
        const nextTick = current.pending;
        current.timer = null;
        current.pending = null;
        if (!nextTick || !isWindowVisible()) return;
        if (!isJobAcceptingProgress(id, nextTick.attemptId)) {
          progressThrottleByMeetingId.delete(id);
          return;
        }
        current.lastSentAt = Date.now();
        sendToRenderer('transcription-queue-progress', {
          ...nextTick,
          seq: nextQueueSeq(),
        });
      }, PROGRESS_THROTTLE_MS - elapsed);
      entry.timer.unref?.();
    }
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

      transcriptionQueueState.waitingForUser.delete(id);
      clearPendingProgress(id, { deleteEntry: true });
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
          void enqueueMeetingControl(id, async () => finishClear()).then((cleared) => {
            // A recording that was restored meanwhile was passed over, because its old job was still in the queue.
            if (cleared) return resumePendingTranscriptions({ reason: 'post-delete' });
            return undefined;
          }).catch((error) => console.warn('Auto-resume (post-delete) failed:', error?.message || error));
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
    const runners = new Map([
      ['parakeet', runParakeetMeetingJob], [ENGINE_QWEN3_ASR, runQwen3AsrMeetingJob], [ENGINE_TINYASR, runTinyAsrMeetingJob],
    ]);
    const runMeetingJob = request ? runners.get(request.engine) : null;
    if (!runMeetingJob) {
      // Whisper was removed in H-3; only requests for an engine that runs here can be queued.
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

    transcriptionQueueState.waitingForUser.delete(meetingId);
    upsertQueueJob(transcriptionQueueState, {
      meetingId,
      status: QUEUE_JOB_STATUSES.queued,
      phase: QUEUE_JOB_PHASES.queued,
      title: jobOptions.title || '',
      durationSeconds: Number(jobOptions.durationSeconds) || 0,
      percent: null,
      attemptId: request.attemptId ? String(request.attemptId) : null,
    });
    publishTranscriptionQueueState();

    const epoch = getJobEpoch(meetingId);
    const attemptToken = {};
    inFlightAttemptTokenByMeetingId.set(meetingId, attemptToken);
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
          reportEndedJob(meetingId);
        }
      });
    inFlightJobsByMeetingId.set(meetingId, promise);
    return promise;
  }

  /** Says that a job ended by itself. One that was cancelled, deleted or stopped by Quit has another row, or none. */
  function reportEndedJob(meetingId) {
    const { status, phase } = transcriptionQueueState.jobsByMeetingId.get(meetingId) || {};
    if (status === QUEUE_JOB_STATUSES.ready) reportWork('transcript', { id: meetingId });
    else if (status === QUEUE_JOB_STATUSES.failed && phase === QUEUE_JOB_PHASES.failed) {
      reportWork('transcript', { id: meetingId, failed: true });
    }
  }

  function getMeetingDetails(meetingId, { withReplacement = false } = {}, registerProcess = null) {
    const recordingsDir = getRecordingsDir();
    return new Promise((resolve, reject) => {
      let python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
        '--recordings-dir', recordingsDir,
        'get',
        ...(withReplacement ? ['--with-replacement'] : []),
        '--', meetingId,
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
   * One bounded run of meeting_manager. While a delete or a restore copies between two disks it would fail on
   * the lock of the library, so it waits, before its time limit begins.
   */
  async function runMeetingManagerAction({ label, meetingId, action }) {
    await waitForLibraryCommands();
    return runWallClockComputeAction({
      timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
      label,
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action,
    });
  }

  /**
   * Bounded meeting lookup. Every meeting_manager child spawned inside the
   * compute-queue slot must be wall-clocked so a hung child cannot wedge the
   * queue (AGENTS.md compute-queue invariant). `withReplacement` adds what a new transcript would remove.
   */
  function lookupMeetingById(meetingId, options = {}) {
    return runMeetingManagerAction({
      label: 'Meeting lookup',
      meetingId,
      action: (registerProcess) => getMeetingDetails(meetingId, options, registerProcess),
    });
  }

  async function updateMeetingTranscriptionStatus(meetingId, {
    status,
    language,
    model,
    duration,
    transcriptionDevice,
    transcriptionComputeType,
    transcriptionError,
    clearError = false,
  } = {}) {
    const recordingsDir = getRecordingsDir();
    const args = [
      '--recordings-dir', recordingsDir,
      'update-transcription',
      '--status', status,
    ];
    if (language) {
      args.push(`--language=${language}`);
    }
    if (model) {
      args.push(`--model=${model}`);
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
      args.push(`--error=${sanitizeTranscriptionError(transcriptionError)}`);
    }
    args.push('--', meetingId);

    await waitForLibraryCommands();
    return new Promise((resolve, reject) => {
      const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', args), {
        cwd: pythonConfig.backendPath,
      });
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
   * Bounded AI-metadata write for use inside the compute-queue slot.
   * Same invariant as lookupMeetingById.
   */
  function updateMeetingAiMetadataBounded(meetingId, updates) {
    if (typeof updateMeetingAiMetadata !== 'function') {
      return Promise.resolve(null);
    }
    return runMeetingManagerAction({
      label: 'Meeting AI metadata update',
      meetingId,
      action: (registerProcess) => updateMeetingAiMetadata(meetingId, updates, registerProcess),
    });
  }

  return {
    enqueueMeetingControl, transcriptionQueueState, inFlightJobsByMeetingId, inFlightAttemptTokenByMeetingId,
    publishTranscriptionQueueState, publishTranscriptionJobProgress, getBusyTranscriptionJobCount, getTranscriptionQueueStatePayload,
    syncMeetingTitleToQueue, getJobEpoch, bumpJobEpoch, throwIfJobBlocked,
    terminateActiveTranscriptionComputeJobs, awaitInFlightJobSettlement, cancelJobForDelete,
    clearMeetingDeleteGuard, admitMeetingTranscriptionJob, lookupMeetingById,
    updateMeetingTranscriptionStatus, updateMeetingAiMetadataBounded, runMeetingManagerAction,
  };
}

module.exports = { createQueueJobs };
