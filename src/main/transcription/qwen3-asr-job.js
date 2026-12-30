'use strict';

// The Qwen3-ASR meeting job: bootstrap validation, child process and admission.

const {
  isSafeRecordingsJsonPath,
  isSafeRecordingsMarkdownPath,
  parseAiBackendProgressLine,
  redactSensitiveText,
  AI_COMPUTE_TIMEOUT_MS,
  USER_CANCELLED_TRANSCRIPTION_ERROR,
  QUEUE_JOB_STATUSES,
  QUEUE_JOB_PHASES,
  resolveMeetingDurationSeconds,
  upsertQueueJob,
  removeQueueJob,
  setActiveQueueMeeting,
  isTranscriptionJobCancelled,
  clearTranscriptionJobCancelFlag,
  isTranscriptionJobDeleted,
  getTranscriptionCancelGuardGeneration,
  getTranscriptionDeleteGuardGeneration,
} = require('../../main-process-helpers');
const { resolveTranscriptionTimeoutMs } = require('../../main-process/compute-timeout-helpers');
const { isTranscriptWithoutSpeech } = require('../../main-process/transcript-speech');
const crypto = require('crypto');
const { validateStoredRequest } = require('../transcription-engine-resolver');
const {
  ENGINE_QWEN3_ASR,
  getQwen3AsrModelSpec,
  sanitizeContextTerms,
} = require('../qwen3-asr-catalog');
const {
  buildQwen3AsrChildEnv,
  getQwen3AsrModelDir,
  getQwen3AsrRuntimeDir,
  getQwen3AsrRuntimeExecutablePath,
  needsQwen3AsrRepairAfterUpdate,
  resolveQwen3AsrDeviceAdmission,
} = require('../qwen3-asr-runtime');
const { resolveJailedQwen3AsrTempRoot } = require('./qwen3-asr-temp');
const { removeAttemptFiles } = require('./attempt-files');
const { TRANSCRIPT_CHANGED } = require('./transcript-replacement');

// The Python job puts this code first when CrispASR did not use the graphics card it was asked to use.
const GPU_NOT_USED_RE = /^ERROR: QWEN3_ASR_GPU_UNAVAILABLE\b/m;
const GPU_NOT_USED_MESSAGE = 'Qwen3-ASR could not use the graphics card (GPU) and does not switch to the processor on its own. Restart the computer, then try again.';

function createQwen3AsrJob(context) {
  const {
    app, path, fs, pythonConfig, spawnTrackedPython, getBackendModuleArgs, enqueueAiComputeAction,
    collectPythonProcessOutput, sendToRenderer, getRecordingsDir, assertSafeExistingRecordingAudioPath,
    terminateProcessBestEffort, sanitizeTranscriptionError, commitTranscriptionAttempt,
    failTranscriptionAttempt, isQuitCommitted, runWallClockComputeAction,
    verifyQwen3AsrModelFilesImplementation, verifyQwen3AsrRuntimeFilesImplementation,
    runQwen3AsrProcessForJob, isStoreDistributionMode, activeQwen3AsrTempDirs, transcriptionQueueState,
    inFlightAttemptTokenByMeetingId, publishTranscriptionQueueState, getJobEpoch, throwIfJobBlocked,
    lookupMeetingById, runMeetingManagerAction, writeAttemptCaptionsSidecar, cleanupAttemptCaptionsSidecar, createQwen3AsrError,
    createQwen3AsrStoreDisabledError, resolveCpuAvx2Support, detectHasCuda13, qwen3AsrTargetOptions,
    requestsHaveSameIdentity,
  } = context;

  /** The error of a job that ended with another code than 0. */
  function describeFailedChild(stderr, fallbackMessage, fallbackCode) {
    return GPU_NOT_USED_RE.test(stderr)
      ? createQwen3AsrError(GPU_NOT_USED_MESSAGE, 'QWEN3_ASR_GPU_UNAVAILABLE')
      : createQwen3AsrError(sanitizeTranscriptionError(stderr.trim()) || fallbackMessage, fallbackCode);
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
        modelJob: true,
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
            throw describeFailedChild(
              output.getStderr(), 'Qwen3-ASR runtime validation failed.', 'QWEN3_ASR_RUNTIME_INVALID');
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
    recordedAt = '',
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
    if (recordedAt) {
      cliArgs.push(`--recorded-at=${recordedAt}`);
    }
    const args = getBackendModuleArgs('transcription.qwen3_asr_bootstrap', cliArgs);
    try {
      return await new Promise((resolve, reject) => {
        if (typeof beforeSpawn === 'function') beforeSpawn();
        const child = spawnTrackedPython(args, {
          cwd: pythonConfig.backendPath,
          env: buildQwen3AsrChildEnv(),
          modelJob: true,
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
              throw describeFailedChild(
                output.getStderr(), 'Qwen3-ASR transcription failed.', 'QWEN3_ASR_PROCESS_FAILED');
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

  function prepareQwen3AsrCandidates({ meeting, stored, jobRequest, qwen3AsrJobState }) {
    if (!stored.ok || !requestsHaveSameIdentity(stored.request, jobRequest)) {
      throw createQwen3AsrError('Saved Qwen3-ASR selection is unavailable.', 'QWEN3_ASR_SELECTION_UNAVAILABLE');
    }
    const audioFile = assertSafeExistingRecordingAudioPath(meeting.audioPath);
    const parsed = path.parse(audioFile);
    const candidatePath = path.join(parsed.dir, `${parsed.name}.transcript-${jobRequest.attemptId}.md`);
    // A resume that read the library too early can start a saved attempt again. Its file is the transcript now.
    if (path.basename(String(meeting.transcriptPath || '')) === path.basename(candidatePath)) {
      throw createQwen3AsrError('This transcript is already saved.', 'STALE_TRANSCRIPTION_ATTEMPT');
    }
    qwen3AsrJobState.candidatePath = candidatePath;
    if (!isSafeRecordingsMarkdownPath({ filePath: qwen3AsrJobState.candidatePath, recordingsDir: getRecordingsDir() })) {
      throw createQwen3AsrError('Invalid candidate transcript path.', 'QWEN3_ASR_INVALID_OUTPUT');
    }
    qwen3AsrJobState.captionsCandidatePath = path.join(parsed.dir, `${parsed.name}.captions-${jobRequest.attemptId}.json`);
    if (!isSafeRecordingsJsonPath({ filePath: qwen3AsrJobState.captionsCandidatePath, recordingsDir: getRecordingsDir() })) {
      throw createQwen3AsrError('Invalid candidate captions path.', 'QWEN3_ASR_INVALID_OUTPUT');
    }
    return audioFile;
  }

  async function runQwen3AsrCompute(
    { meetingId, epoch, jobRequest, meeting, audioFile, qwen3AsrJobState },
    registerProcess,
    { signal } = {},
  ) {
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
    if (needsQwen3AsrRepairAfterUpdate(userDataDir, runtimeAdmission.runtime.id, fs)) {
      throw createQwen3AsrError('Qwen3-ASR needs Repair after the app update.', 'QWEN3_ASR_REPAIR_NEEDED');
    }
    await verifyQwen3AsrModelFilesImplementation(modelDir, modelSpec, {
      fsModule: fs,
      cancelSignal: signal,
      rootDir: userDataDir,
      reuseVerifiedHashes: true,
    });
    const runtimeVerified = await verifyQwen3AsrRuntimeFilesImplementation(
      runtimeDir,
      runtimeAdmission.runtime,
      { fsModule: fs, cancelSignal: signal, rootDir: userDataDir, reuseVerifiedHashes: true },
    );
    throwIfInterrupted();
    const modelPath = resolveQwen3AsrModelFilePath(modelDir, modelSpec);
    const runtimeBin = (runtimeVerified && runtimeVerified.executablePath)
      || getQwen3AsrRuntimeExecutablePath(userDataDir, runtimeAdmission.runtime);
    const runProcess = runQwen3AsrProcessForJob || runQwen3AsrProcess;
    const child = await runProcess({
      audioFile,
      candidatePath: qwen3AsrJobState.candidatePath,
      captionsCandidatePath: qwen3AsrJobState.captionsCandidatePath,
      title: meeting.title || '',
      recordedAt: typeof meeting.date === 'string' ? meeting.date : '',
      request: jobRequest,
      runtimeBin,
      modelPath,
      device: runtimeAdmission.device,
      meetingId,
      registerProcess,
      beforeSpawn: throwIfInterrupted,
    });
    const markdown = await fs.promises.readFile(qwen3AsrJobState.candidatePath, 'utf8');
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
  }

  async function commitQwen3AsrAttempt({ meetingId, epoch, jobRequest, audioFile, childResult, qwen3AsrJobState }) {
    upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.persisting });
    publishTranscriptionQueueState();

    const hasCaptionsOnDisk = qwen3AsrJobState.captionsCandidatePath && typeof fs.existsSync === 'function'
      && fs.existsSync(qwen3AsrJobState.captionsCandidatePath);
    if (!hasCaptionsOnDisk) {
      qwen3AsrJobState.captionsCandidatePath = await writeAttemptCaptionsSidecar({
        audioFile,
        attemptId: jobRequest.attemptId,
        transcriptMarkdown: childResult.transcriptContent,
        transcriptPath: qwen3AsrJobState.candidatePath,
        transcriptionResult: { ...childResult, engine: ENGINE_QWEN3_ASR },
      });
    }
    throwIfJobBlocked(meetingId, epoch);
    const normalizedDevice = childResult.device === 'metal' ? 'mps' : (childResult.device || jobRequest.device || 'cpu');
    const resolvedModelId = childResult.modelId || jobRequest.modelId;
    const committed = await runMeetingManagerAction({
      label: 'Meeting status update',
      meetingId,
      action: (registerProcess) => {
        throwIfJobBlocked(meetingId, epoch);
        qwen3AsrJobState.commitDispatched = true;
        return commitTranscriptionAttempt(meetingId, {
          attemptId: jobRequest.attemptId,
          candidatePath: qwen3AsrJobState.candidatePath,
          ...(qwen3AsrJobState.captionsCandidatePath ? { captionsCandidatePath: qwen3AsrJobState.captionsCandidatePath } : {}),
          ...(qwen3AsrJobState.replacementStamp ? { replacementStamp: qwen3AsrJobState.replacementStamp } : {}),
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
    qwen3AsrJobState.completed = true;
    qwen3AsrJobState.captionsCandidatePath = null;
    return committed;
  }

  async function runQueuedQwen3AsrJob({ meetingId, jobRequest, epoch, qwen3AsrJobState }) {
    throwIfJobBlocked(meetingId, epoch);
    setActiveQueueMeeting(transcriptionQueueState, meetingId);
    upsertQueueJob(transcriptionQueueState, {
      meetingId, status: QUEUE_JOB_STATUSES.active, phase: QUEUE_JOB_PHASES.waiting_resource,
    });
    publishTranscriptionQueueState();
    const meeting = await lookupMeetingById(meetingId);
    throwIfJobBlocked(meetingId, epoch);
    const stored = validateStoredRequest(meeting?.transcriptionRequest, await qwen3AsrTargetOptions());
    const audioFile = prepareQwen3AsrCandidates({ meeting, stored, jobRequest, qwen3AsrJobState });

    upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.transcribing });
    publishTranscriptionQueueState();

    const childResult = await runWallClockComputeAction({
      timeoutMs: resolveTranscriptionTimeoutMs(
        AI_COMPUTE_TIMEOUT_MS.parakeetTranscription, resolveMeetingDurationSeconds(meeting)),
      label: 'Transcription',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: (registerProcess, options) => runQwen3AsrCompute(
        { meetingId, epoch, jobRequest, meeting, audioFile, qwen3AsrJobState },
        registerProcess,
        options,
      ),
    });

    throwIfJobBlocked(meetingId, epoch);
    const committed = await commitQwen3AsrAttempt({ meetingId, epoch, jobRequest, audioFile, childResult, qwen3AsrJobState });
    throwIfJobBlocked(meetingId, epoch);
    return {
      ...childResult,
      output_file: qwen3AsrJobState.candidatePath,
      meeting: committed,
    };
  }

  /** Save why a job failed, clean up after it and update its row. Returns the error to throw. */
  async function settleFailedQwen3AsrJob({ error, meetingId, jobRequest, epoch, attemptToken, qwen3AsrJobState }) {
    // Python may have published this Markdown before its reply was lost.
    // Only a successful guarded failure proves a dispatched commit lost.
    let safeToRemove = !qwen3AsrJobState.commitDispatched;
    const deleted = error?.code === 'TRANSCRIPTION_DELETED'
      || isTranscriptionJobDeleted(transcriptionQueueState, meetingId);
    const currentAttemptToken = inFlightAttemptTokenByMeetingId.get(meetingId);
    const superseded = Boolean(attemptToken && currentAttemptToken && currentAttemptToken !== attemptToken);
    if (transcriptionQueueState.activeMeetingId === meetingId && !superseded) {
      setActiveQueueMeeting(transcriptionQueueState, null);
    }
    const userCancelled = !qwen3AsrJobState.completed && !isQuitCommitted()
      && !deleted
      && (error?.code === 'TRANSCRIPTION_CANCELLED'
        || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
        || getJobEpoch(meetingId) !== epoch);
    // Deleting the recording removes only the files it refers to, so a commit that did not
    // happen must be proved for a deleted recording too, or its transcript would stay on disk.
    if (!qwen3AsrJobState.completed && !isQuitCommitted() && (!deleted || qwen3AsrJobState.commitDispatched)
        && error?.code !== 'TRANSCRIPTION_QUIT_SKIPPED' && typeof failTranscriptionAttempt === 'function') {
      try {
        const failed = await failTranscriptionAttempt(
          meetingId,
          jobRequest.attemptId,
          userCancelled || deleted
            ? USER_CANCELLED_TRANSCRIPTION_ERROR
            : sanitizeTranscriptionError(error.code === TRANSCRIPT_CHANGED ? error.message : error.code || error.message),
        );
        if (failed?.transcriptionStatus === 'failed') safeToRemove = true;
      } catch (_) {
        // Stale/deleted attempt.
      }
    }
    if (safeToRemove) {
      await removeAttemptFiles({ fs, cleanupAttemptCaptionsSidecar, candidatePath: qwen3AsrJobState.candidatePath,
        captionsCandidatePath: qwen3AsrJobState.captionsCandidatePath, commitDispatched: qwen3AsrJobState.commitDispatched });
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
      return cancelError;
    }
    if (!superseded) {
      if (deleted) {
        removeQueueJob(transcriptionQueueState, meetingId, { clearCancelFlag: false });
      } else if (qwen3AsrJobState.completed) {
        if (!isQuitCommitted()) {
          upsertQueueJob(transcriptionQueueState, {
            meetingId,
            status: QUEUE_JOB_STATUSES.ready,
            phase: QUEUE_JOB_PHASES.completed,
            noSpeech: false,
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
    return error;
  }

  async function runQwen3AsrMeetingJob({
    meetingId,
    request,
    epoch = getJobEpoch(meetingId),
    attemptToken = null,
    replacementStamp = null,
  }) {
    const jobRequest = Object.freeze({ ...request });
    const qwen3AsrJobState = {
      replacementStamp,
      candidatePath: null,
      captionsCandidatePath: null,
      completed: false,
      commitDispatched: false,
    };
    try {
      if (isStoreDistributionMode()) {
        throw createQwen3AsrStoreDisabledError();
      }
      const result = await enqueueAiComputeAction(() => (
        runQueuedQwen3AsrJob({ meetingId, jobRequest, epoch, qwen3AsrJobState })
      ));
      setActiveQueueMeeting(transcriptionQueueState, null);
      upsertQueueJob(transcriptionQueueState, {
        meetingId,
        status: QUEUE_JOB_STATUSES.ready,
        phase: QUEUE_JOB_PHASES.completed,
        speakerCount: result.meeting?.ai?.diarization?.speakerCount || 0,
        noSpeech: isTranscriptWithoutSpeech(result.transcriptContent),
      });
      publishTranscriptionQueueState();
      return result;
    } catch (error) {
      throw await settleFailedQwen3AsrJob({ error, meetingId, jobRequest, epoch, attemptToken, qwen3AsrJobState });
    }
  }

  return {
    resolveQwen3AsrModelFilePath, runQwen3AsrBootstrapValidate, runQwen3AsrMeetingJob,
  };
}

module.exports = { createQwen3AsrJob };
